#!/usr/bin/env python3
"""#356 -- which part of a music track the export uses. Needs ffmpeg (run in WSL).

  python3 pipeline/_test_music_region.py

1. Generated tracks: pauses, quiet endings, true silence at each edge, a last note after silence,
   short / all-silent tracks, MP3 without a Xing header, MP3 with cover art, unreadable file.
2. Copy counts either side of every boundary.
3. Real mixes (1, 2, 3+ copies; loop on and off): the closing sound is in the output file.
Exit 0 = pass, 1 = fail.
"""
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from pipeline import music as music_mod  # noqa: E402
from pipeline.music import (  # noqa: E402
    CROSSFADE_S, MusicRegion, _compute_copies, _get_music_region, mix_music,
)
from pipeline.utils import FFMPEG  # noqa: E402

LOUD, QUIET, OFF = 0.3, 0.003, 0.0  # about -10 dB, -50 dB (quiet, not silent), silence
failures: "list[str]" = []


def check(name: str, ok: bool, detail: object = "") -> None:
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")
    if not ok:
        failures.append(name)


def near(a: float, b: float, tol: float = 0.1) -> bool:
    return abs(a - b) <= tol


def ffmpeg(*args: str) -> str:
    r = subprocess.run([FFMPEG, "-hide_banner", "-y", *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr[-800:])
    return r.stderr


def track(path: Path, parts: "list[tuple[float, float]]", *extra: str) -> Path:
    """parts = [(seconds, amplitude), ...] played one after another."""
    expr, t = "0", 0.0
    for secs, amp in parts:
        expr += f"+{amp}*gte(t,{t})*lt(t,{t + secs})"
        t += secs
    ffmpeg("-f", "lavfi", "-i", f"aevalsrc='({expr})*sin(2*PI*440*t)':s=44100:d={t}", *extra, str(path))
    return path


def stop_of(r: MusicRegion) -> float:
    return r.total if r.end is None else r.end


def level(path: Path, ss: float, secs: float) -> float:
    out = ffmpeg("-ss", f"{ss}", "-t", f"{secs}", "-i", str(path), "-vn", "-af", "volumedetect", "-f", "null", "-")
    m = re.search(r"mean_volume: (-?[0-9.]+|-inf)", out)
    return float(m.group(1)) if m else float("-inf")


def region_cases(tmp: Path) -> None:
    def region(name: str, parts, start: float, stop: float, loop_start: float, loop_end: float, *extra: str,
               suffix: str = "wav") -> None:
        r = _get_music_region(track(tmp / f"{name}.{suffix}", parts, *extra))
        got = (r.start, stop_of(r), r.loop_start, r.loop_end)
        check(name, all(near(a, b) for a, b in zip(got, (start, stop, loop_start, loop_end))),
              "start/stop/loop_start/loop_end=" + "/".join(f"{v:.2f}" for v in got))

    region("late_pause", [(30, LOUD), (0.6, OFF), (14.4, LOUD)], 0, 45, 0, 45)
    region("early_pause", [(5, LOUD), (0.6, OFF), (40, LOUD)], 0, 45.6, 0, 45.6)
    region("quiet_ending", [(40, LOUD), (5, QUIET)], 0, 45, 0, 40)
    region("quiet_opening", [(5, QUIET), (40, LOUD)], 0, 45, 5, 45)
    region("silent_ending", [(40, LOUD), (5, OFF)], 0, 40, 0, 40)
    region("silent_opening", [(3, OFF), (40, LOUD)], 3, 43, 3, 43)
    region("quiet_then_silent", [(40, LOUD), (5, QUIET), (4, OFF)], 0, 45, 0, 40)
    region("note_after_silence", [(40, LOUD), (3, OFF), (0.5, LOUD)], 0, 43.5, 0, 43.5)
    region("abrupt_ending", [(45, LOUD)], 0, 45, 0, 45)
    region("under_10s", [(2, OFF), (5, LOUD), (2, OFF)], 0, 9, 0, 9)
    region("all_silent", [(20, OFF)], 0, 20, 0, 20)
    region("mp3_quiet_ending", [(40, LOUD), (5, QUIET)], 0, 45, 0, 40, suffix="mp3")
    region("mp3_vbr_no_xing", [(40, LOUD), (5, QUIET)], 0, 45, 0, 40,
           "-c:a", "libmp3lame", "-q:a", "4", "-write_xing", "0", suffix="mp3")

    plain = track(tmp / "plain.mp3", [(30, LOUD), (0.6, OFF), (14.4, LOUD)])
    art = tmp / "art.mp3"
    ffmpeg("-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-frames:v", "1", str(tmp / "art.png"))
    ffmpeg("-i", str(plain), "-i", str(tmp / "art.png"), "-map", "0:a", "-map", "1:v",
           "-c", "copy", "-id3v2_version", "3", "-disposition:v", "attached_pic", str(art))
    r = _get_music_region(art)
    check("mp3_cover_art", near(r.start, 0) and near(stop_of(r), 45), f"{r.start:.2f}..{stop_of(r):.2f}")


def copy_cases() -> None:
    cf = CROSSFADE_S
    for label, r in [
        ("trimmed_joins", MusicRegion(0.0, 5.0, 35.0, None, 45.0)),
        ("whole_track", MusicRegion(0.0, 0.0, 45.0, None, 45.0)),
        ("silent_edges", MusicRegion(3.0, 3.0, 43.0, 43.0, 48.0)),
    ]:
        def covered(n: int) -> float:
            if n == 1:
                return stop_of(r) - r.start
            return ((r.loop_end - r.start) + (n - 2) * (r.loop_end - r.loop_start)
                    + (stop_of(r) - r.loop_start) - (n - 1) * cf)

        bad = []
        for n in range(1, 6):
            for video in (covered(n) - 0.01, covered(n) + 0.01):
                got = _compute_copies(video, r, cf)
                if covered(got) < video or (got > 1 and covered(got - 1) >= video):
                    bad.append((round(video, 2), got))
        check(f"copies_{label}", not bad, bad)


def mix_cases(tmp: Path) -> None:
    # 20 s loud, 0.6 s pause, 4.4 s loud, 5 s quiet ending: 30 s, loop join at 25 s.
    music = track(tmp / "song.wav", [(20, LOUD), (0.6, OFF), (4.4, LOUD), (5, QUIET)])

    def mix(video_s: float, loop: bool) -> Path:
        video = tmp / f"v{video_s}.mp4"
        ffmpeg("-f", "lavfi", "-i", f"color=c=black:s=64x64:r=25:d={video_s}",
               "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", f"{video_s}",
               "-c:v", "libx264", "-c:a", "aac", str(video))
        return mix_music(video, video_s, music.name, tmp, tmp / f"out_{video_s}_{int(loop)}.mp4",
                         music_volume=1.0, fade_out_s=0.0, loop=loop)

    def quiet_ending(out: Path, a: float, b: float) -> "tuple[bool, str]":
        v = level(out, a, b - a)  # the -50 dB tail: present, and not another loud copy
        return -75 < v < -40, f"{a}-{b}s: {v} dB"

    out = mix(40, False)
    check("loop_off_quiet_ending_exported", *quiet_ending(out, 26, 29.5))
    check("loop_off_nothing_after_track", level(out, 31, 8) < -70, level(out, 31, 8))
    out = mix(29.9, True)  # fits one full play: one copy, the ending is heard
    check("loop_on_one_copy_keeps_ending", *quiet_ending(out, 26, 29.4))
    # two copies = 25 + 30 - 2 = 53 s: join at 23-25 s, final copy's quiet ending at 48-53 s.
    out = mix(53, True)
    check("loop_on_2_copies_join_is_loud", level(out, 23, 2) > -25, level(out, 23, 2))
    check("loop_on_2_copies_after_join_is_loud", level(out, 25, 3) > -25, level(out, 25, 3))
    check("loop_on_2_copies_final_ending_exported", *quiet_ending(out, 49, 52.5))
    out = mix(76, True)    # three copies = 25 + 25 + 30 - 4 = 76 s
    check("loop_on_3_copies_final_ending_exported", *quiet_ending(out, 72, 75.5))
    check("loop_on_3_copies_second_join_is_loud", level(out, 46, 2) > -25, level(out, 46, 2))


def fallback_cases(tmp: Path) -> None:
    good = track(tmp / "good.wav", [(3, OFF), (40, LOUD)])
    real = music_mod._quiet_stretches

    def boom(*_a):
        raise RuntimeError("forced")

    music_mod._quiet_stretches = boom
    try:
        r = _get_music_region(good)
    finally:
        music_mod._quiet_stretches = real
    check("failed_measurement_uses_whole_track", r.start == 0 and r.end is None and near(r.total, 43), r)

    # ffmpeg writes a silence starting a few samples in as e.g. 2.26757e-05.
    r = _get_music_region(track(tmp / "tiny.wav", [(0.00003, LOUD), (3, OFF), (40, LOUD)]))
    check("exponent_time_is_read", near(r.start, 3), f"start={r.start}")


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="rc356-") as d:
        tmp = Path(d)
        region_cases(tmp)
        copy_cases()
        fallback_cases(tmp)
        mix_cases(tmp)
        broken = tmp / "broken.mp3"
        broken.write_bytes(b"not audio")
        try:
            _get_music_region(broken)
            check("unreadable_file_raises_as_before", False, "no error")
        except Exception as e:  # noqa: BLE001 -- the old code raised from get_duration too
            check("unreadable_file_raises_as_before", True, type(e).__name__)
    print(f"\n{'OK' if not failures else 'FAILED: ' + ', '.join(failures)}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
