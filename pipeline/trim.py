"""
pipeline/trim.py — Trim a normalised clip to [start_s, end_s].

Re-encodes for frame-accurate trim (relies on FFmpeg's default accurate_seek
during transcode; stream copy was removed — see #96, it silently included
extra pre-in-point footage on non-keyframe-aligned trims). Uses -t (duration)
not -to (end position) to avoid timestamp-base ambiguity with input-side seek
+ transcode. Fallback if frame accuracy ever regresses: move -ss after -i
(output/accurate seek) — slower but guaranteed exact.
"""

import logging
import math
from dataclasses import dataclass
from pathlib import Path

from .utils import FFMPEG, ffmpeg_run, ffprobe_json, get_duration, has_audio

log = logging.getLogger(__name__)

# Seconds searched backwards for the keyframe before the in-point. Proxies have one every
# ~1 s, normalised clips every ~8.3 s; a miss falls back to searching from the file start.
_KF_LOOKBACK_S = 12.0


@dataclass
class Window:
    """#232 window route: how the render reads a stream-copied window file.

    The file starts at the keyframe BEFORE the in-point, so every consumer must read it with
    input -ss seek_s -t (see window_input_args) and take the clip length from dur_s, never
    from a probe of the file.
    """
    seek_s: float
    dur_s: float
    frames: int


def window_input_args(path: str, window: "Window | None") -> list:
    """ffmpeg input arguments for one render input. The ONLY place a window is turned into
    arguments; without a window this is exactly ["-i", path] (today's route)."""
    if window is None:
        return ["-i", path]
    # -t is floored to the microsecond: rounding up could admit one extra frame when the
    # in-point sits exactly on a frame.
    t = math.floor(window.dur_s * 1e6 + 1e-3) / 1e6
    return ["-ss", f"{window.seek_s:.6f}", "-t", f"{t:.6f}", "-i", path]


def _video_packets(path: Path, interval: "str | None" = None) -> "list[tuple[float, bool]]":
    """(pts seconds, is_keyframe) of the video packets, optionally limited to an interval."""
    args = ["-select_streams", "v:0", "-show_entries", "packet=pts_time,flags"]
    if interval:
        args += ["-read_intervals", interval]
    data = ffprobe_json(args + [str(path)])
    return [
        (float(p["pts_time"]), "K" in p.get("flags", ""))
        for p in data.get("packets", [])
        if p.get("pts_time") not in (None, "N/A")
    ]


def _keyframe_before(path: Path, t: float) -> float:
    for start in (max(0.0, t - _KF_LOOKBACK_S), 0.0):
        keys = [
            pts for pts, is_key in _video_packets(path, f"{start:.3f}%{t + 0.05:.3f}")
            if is_key and pts <= t + 1e-6
        ]
        if keys:
            return max(keys)
    raise RuntimeError(f"[trim-window] no keyframe at or before {t:.4f}s in {path.name}")


def _video_end(path: Path) -> float:
    """Time the VIDEO stream ends (audio may run longer, which get_duration() would include)."""
    data = ffprobe_json(["-select_streams", "v:0", "-show_entries", "stream=start_time,duration", str(path)])
    stream = (data.get("streams") or [{}])[0]
    if stream.get("duration") in (None, "N/A"):
        return get_duration(path)
    return float(stream.get("start_time") or 0.0) + float(stream["duration"])


def trim_window(clip_path: Path, start_s: float, end_s: float, out_path: Path, fps: float,
                threads: "int | None" = None) -> Window:
    """
    #232 window route (debug switch only): copy the video from the keyframe before start_s
    without re-encoding, re-encode only the audio over the same range, and return how to read
    the exact cut. The clip is ceil(duration x fps) frames from the first frame at or after
    start_s (fewer only where the source ends first). Raises instead of ever returning a
    window that cannot give that cut.
    """
    # Same 4-decimal rounding as trim(), so both routes pick the same first frame.
    start = float(f"{start_s:.4f}")
    duration_s = float(f"{end_s - start_s:.4f}")
    wanted = math.ceil(duration_s * fps - 1e-6)
    if wanted < 1:
        raise RuntimeError(f"[trim-window] empty trim {start_s:.4f}-{end_s:.4f}s of {clip_path.name}")

    keyframe = _keyframe_before(clip_path, start)
    offset = start - keyframe
    length = offset + wanted / fps + 0.1
    with_audio = has_audio(clip_path)

    cmd = [FFMPEG, "-y"]
    if threads is not None:
        cmd += ["-threads", str(threads)]
    # +0.001: a rounded-down keyframe time would otherwise seek to the keyframe before it.
    cmd += ["-ss", f"{keyframe + 0.001:.6f}", "-i", str(clip_path)]
    if not with_audio:
        # Silence is added here so the render never has to re-copy a window file.
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
    cmd += [
        "-t", f"{length:.4f}",
        "-map", "0:v:0", "-map", "0:a:0" if with_audio else "1:a:0",
        "-c:v", "copy",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        "-avoid_negative_ts", "make_zero",
        str(out_path),
    ]
    ffmpeg_run(cmd)

    packets = _video_packets(out_path)
    if not packets or not packets[0][1]:
        raise RuntimeError(f"[trim-window] {out_path.name} does not start on a keyframe")
    # In the window the keyframe sits at the first video pts; the cut is the first frame at
    # or after the in-point.
    cut_pts = packets[0][0] + offset
    kept = sorted(pts for pts, _ in packets if pts >= cut_pts - 1e-5)
    frames = min(wanted, len(kept))
    if frames < 1 or (
        frames < wanted and start + wanted / fps <= _video_end(clip_path) - 1.0 / fps
    ):
        raise RuntimeError(
            f"[trim-window] {clip_path.name}: window holds {len(kept)} of {wanted} frames "
            f"from {start:.4f}s"
        )
    # Seek to that frame itself (1 us early, so rounding can never skip it): picture and sound
    # then start at the same source instant. Input -ss counts from the FILE's start time (the
    # earliest stream), non-zero for B-frame sources, so that is subtracted.
    start_time = ffprobe_json(["-show_entries", "format=start_time", str(out_path)])
    file_start = float(start_time["format"].get("start_time") or 0.0)
    seek = max(0.0, math.floor((kept[0] - file_start) * 1e6 - 1) / 1e6)

    log.info(
        "[trim-window] %s -> start=%.4fs keyframe=%.6fs seek=%.6fs frames=%d/%d",
        clip_path.name, start, keyframe, seek, frames, wanted,
    )
    return Window(seek_s=seek, dur_s=frames / fps, frames=frames)


def trim(clip_path: Path, start_s: float, end_s: float, out_path: Path, threads: int | None = None) -> Path:
    """
    Trim clip_path to [start_s, end_s], frame-accurate (re-encode, not stream copy).
    threads: optional -threads cap (used when running multiple trims in parallel,
    e.g. render.py Step 2, to prevent CPU oversubscription — see normalise.py).
    Returns out_path.
    """
    log.info("[trim] %s -> %.2fs–%.2fs", clip_path.name, start_s, end_s)
    duration_s = end_s - start_s

    cmd = [FFMPEG, "-y"]
    if threads is not None:
        cmd += ["-threads", str(threads)]
    cmd += [
        "-ss", f"{start_s:.4f}",
        "-t", f"{duration_s:.4f}",
        "-i", str(clip_path),
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "23",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "128k",
        "-ar", "48000",
        str(out_path),
    ]
    ffmpeg_run(cmd)

    return out_path
