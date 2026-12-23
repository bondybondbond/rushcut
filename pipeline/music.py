"""
pipeline/music.py -- Mix a background music track under the rendered video.

- No-op if track_name is None or the track file doesn't exist.
- Trims silence only where it touches the start or end of the file (#356): a pause
  inside a track never shortens it. Loop joins also skip quiet (not silent) edges;
  the first copy's opening and the last copy's ending are kept.
- Loops the trimmed track using pairwise-chained acrossfade to fill video duration.
- Fades music out over final 3 seconds.
- Mixes at lower volume so original audio remains prominent.
"""

import logging
import math
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import NamedTuple

from .loudnorm import loudnorm_filter
from .utils import FFMPEG, ffmpeg_run, get_duration

log = logging.getLogger(__name__)

FADE_OUT_S  = 3.0   # Seconds to fade music out at end
CROSSFADE_S = 2.0   # Overlap between adjacent music tile copies

SILENCE_DB  = -60.0  # Below this is silence: removed from the film's first opening / last ending
QUIET_DB    = -35.0  # Below this is quiet: also skipped where one loop copy joins the next
MIN_QUIET_S = 0.3
EDGE_TOL_S  = 0.1    # A quiet stretch within this of the start/end of the file touches it
MIN_MUSIC_S = 10.0
COUNT_HZ    = 8000   # Mono rate of the decoded samples counted to get the true length


class MusicRegion(NamedTuple):
    """Seconds into the track. `end` is None when it runs to the end of the file."""
    start: float             # opening of the first (or only) copy
    loop_start: float        # opening of every later copy
    loop_end: float          # ending of every copy that another one follows
    end: "float | None"      # ending of the last (or only) copy
    total: float             # decoded length


def _quiet_stretches(path: Path, noise_db: float) -> "tuple[list[tuple[float, float]], float]":
    """Return ([(silence_start, silence_end)], decoded_length). Raises on a failed measurement.

    The length is counted from the decoded samples: an MP3 header can misstate it, and
    ffmpeg's progress time= stops short of the end. silencedetect closes a stretch still
    open at end of file, at the last decoded sample.
    """
    result = subprocess.run(
        [FFMPEG, "-i", str(path), "-map", "0:a:0", "-vn",
         "-af", f"silencedetect=noise={noise_db}dB:d={MIN_QUIET_S}",
         "-ac", "1", "-ar", str(COUNT_HZ), "-f", "s16le", "-"],
        capture_output=True,
    )
    if result.returncode != 0 or not result.stdout:
        raise RuntimeError(f"silence measurement failed (exit {result.returncode})")
    total = len(result.stdout) / (2 * COUNT_HZ)

    stderr = result.stderr.decode("utf-8", errors="replace")
    num    = r"(-?[0-9.]+(?:e[-+]?[0-9]+)?)"  # ffmpeg prints tiny times as 2.3e-05
    starts = [float(x) for x in re.findall(r"silence_start: " + num, stderr)]
    ends   = [float(x) for x in re.findall(r"silence_end: " + num,   stderr)]
    ends  += [total] * (len(starts) - len(ends))
    return list(zip(starts, ends)), total


def _edges(stretches: "list[tuple[float, float]]", total: float) -> "tuple[float, float | None]":
    """(end of the quiet stretch touching the start, start of the one touching the end)."""
    lead = stretches[0][1] if stretches and stretches[0][0] <= EDGE_TOL_S else 0.0
    tail = stretches[-1][0] if stretches and stretches[-1][1] >= total - EDGE_TOL_S else None
    return lead, tail


def _get_music_region(path: Path) -> MusicRegion:
    """Which part of the track to use. Falls back to the whole track."""
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:  # two decodes, side by side
            (silent, total), (quiet, _) = pool.map(lambda db: _quiet_stretches(path, db),
                                                   (SILENCE_DB, QUIET_DB))
    except (OSError, RuntimeError) as e:
        log.warning("[music] %s -- using full track", e)
        total = get_duration(path)
        return MusicRegion(0.0, 0.0, total, None, total)

    start, end = _edges(silent, total)
    stop = total if end is None else end
    if stop - start < MIN_MUSIC_S:
        log.warning("[music] active region too short (%.2fs) -- using full track", stop - start)
        start, end, stop = 0.0, None, total

    # Joins: the same edge test at the louder threshold, so a loop does not sag into a fade.
    lead, tail = _edges(quiet, total)
    loop_start = max(start, lead) if lead < total * 0.3 else start
    loop_end = min(stop, tail) if tail is not None and tail > total * 0.6 else stop
    if loop_end - loop_start < MIN_MUSIC_S:
        loop_start, loop_end = start, stop

    log.info("[music] region: %.2fs -- %.2fs, loop join %.2fs -> %.2fs (of %.2fs total)",
             start, stop, loop_end, loop_start, total)
    return MusicRegion(start, loop_start, loop_end, end, total)


def _compute_copies(video_dur: float, region: MusicRegion, crossfade_s: float) -> int:
    """Smallest number of copies that covers video_dur.

    One copy plays start..end. N >= 2 copies chained via acrossfade(d=cf) produce
    (loop_end - start) + (N-2)*(loop_end - loop_start) + (end - loop_start) - (N-1)*cf.
    """
    stop = region.total if region.end is None else region.end
    if video_dur <= stop - region.start:
        return 1
    two = (region.loop_end - region.start) + (stop - region.loop_start) - crossfade_s
    step = region.loop_end - region.loop_start - crossfade_s
    if step <= 0:
        return 1
    return 2 + max(0, math.ceil((video_dur - two) / step))


def _build_filter(
    n_copies: int,
    region: MusicRegion,
    crossfade_s: float,
    video_dur: float,
    music_volume: float,
    movie_vol: float = 1.0,
    fade_out_s: float = FADE_OUT_S,
    apply_loudnorm: bool = False,
) -> str:
    """Build filter_complex for n_copies inputs (FFmpeg indices 1..n_copies).

    Each copy is pre-trimmed before crossfading: the first opens at region.start,
    the last closes at region.end, and the joins between use the loop points.

    When apply_loudnorm is set, single-pass loudnorm is fused onto the mixed
    audio so the separate two-pass loudnorm step can be skipped.
    """
    eff_fade = fade_out_s if fade_out_s > 0 else 0.0
    fade_start = max(0.0, video_dur - eff_fade) if eff_fade > 0 else video_dur

    def pre(i: int) -> str:
        start = region.start if i == 1 else region.loop_start
        end = region.end if i == n_copies else region.loop_end
        # No end = play to the end of the file, whatever length it claims to be.
        to = "" if end is None else f":end={end:.4f}"
        return f"atrim=start={start:.4f}{to},asetpts=PTS-STARTPTS"

    # Final trim + volume + optional fade + mix tail (applied after all acrossfade ops).
    # Movie audio is ducked by movie_vol so prominent music actually dominates.
    fade_filter = f",afade=t=out:st={fade_start:.4f}:d={eff_fade:.4f}" if eff_fade > 0 else ""
    # duration=longest -> output length driven by the longest input. With [movaudio] first
    # (full film length), this equals the film; explicit (not "first") so loop-OFF short music
    # never truncates the film and it survives any future amix input reordering.
    amix = "[movaudio][mus]amix=inputs=2:duration=longest:dropout_transition=3"
    amix_tail = (
        f"{amix}[amixed];[amixed]{loudnorm_filter()}[aout]"
        if apply_loudnorm
        else f"{amix}[aout]"
    )
    tail = (
        f"atrim=0:{video_dur:.4f},asetpts=PTS-STARTPTS,"
        f"volume={music_volume:.4f}{fade_filter}[mus];"
        f"[0:a]volume={movie_vol:.4f}[movaudio];"
        + amix_tail
    )

    if n_copies == 1:
        return f"[1:a]{pre(1)},{tail}"

    # Pre-trim all copies into named labels [t1]..[tN]
    parts = []
    for i in range(1, n_copies + 1):
        parts.append(f"[{i}:a]{pre(i)}[t{i}]")

    # Pairwise chained acrossfade: [t1][t2]acrossfade=d=X[ac1]; [ac1][t3]acrossfade=d=X[ac2]; ...
    prev = "[t1]"
    for i in range(2, n_copies + 1):
        out = "[mus_raw]" if i == n_copies else f"[ac{i - 1}]"
        parts.append(f"{prev}[t{i}]acrossfade=d={crossfade_s:.2f}{out}")
        prev = out

    return ";".join(parts) + ";[mus_raw]" + tail


def mix_music(
    video_path: Path,
    video_duration_s: float,
    track_name: str | None,
    music_dir: Path,
    out_path: Path,
    music_volume: float = 0.4,
    movie_vol: float = 1.0,
    custom_track_path: "Path | None" = None,
    fade_out_s: float = FADE_OUT_S,
    loop: bool = True,
    apply_loudnorm: bool = False,
) -> Path:
    """
    Mix a background music track into video_path.

    Args:
        video_path:        Input video (with existing audio).
        video_duration_s:  Total video duration in seconds.
        track_name:        Filename of bundled track in music_dir (e.g. "cinematic.mp3").
                           None -> use custom_track_path or skip.
        music_dir:         Directory containing bundled music tracks.
        out_path:          Output path for mixed video.
        music_volume:      Float 0.0-1.0 mix level for the music track.
        custom_track_path: Full WSL path to a user-supplied audio file. Takes priority over
                           track_name when set.

    Returns:
        out_path if music was mixed, video_path if skipped.
    """
    if custom_track_path:
        track_path = custom_track_path
        log.info("[B2] custom track: %s", track_path)
    elif track_name:
        track_path = music_dir / track_name
    else:
        log.info("[music] No track specified -- skipping")
        return video_path

    if not track_path.exists():
        log.warning("[music] Track not found: %s -- skipping", track_path)
        return video_path

    region = _get_music_region(track_path)
    crossfade_s = min(CROSSFADE_S, (region.loop_end - region.loop_start) * 0.4)
    # U6: loop ON tiles the track to cover the film; loop OFF plays it once (single copy),
    # leaving the rest of the film without music (amix duration=longest keeps film length).
    n_copies    = _compute_copies(video_duration_s, region, crossfade_s) if loop else 1

    log.info(
        "[music] Mixing %s (video=%.2fs, copies=%d, xfade=%.2fs, vol=%.4f, loop=%s)",
        track_name, video_duration_s, n_copies, crossfade_s, music_volume, loop,
    )

    fc = _build_filter(n_copies, region, crossfade_s, video_duration_s, music_volume, movie_vol, fade_out_s, apply_loudnorm)
    log.info("[music] filter_complex: %s", fc)

    cmd = [FFMPEG, "-y", "-i", str(video_path)]
    for _ in range(n_copies):
        cmd.extend(["-i", str(track_path)])
    cmd.extend([
        "-filter_complex", fc,
        "-map", "0:v",
        "-map", "[aout]",
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "128k",
        "-ar", "48000",
        str(out_path),
    ])

    ffmpeg_run(cmd)
    return out_path
