#!/usr/bin/env python3
"""#282 -- every xfade transition the app can emit must run on the Windows ffmpeg.exe at 4K.

The 4K encode runs on the Windows ffmpeg.exe (h264_amf). Gyan 8.0.1 crashes (0xC0000005,
exit 5 through WSL, no stderr) on xfade=squeezev, which cost two AMF batches on 2026-11-22.
Run from WSL:

  python3 pipeline/_test_win_ffmpeg_transitions.py [--win-ffmpeg /mnt/c/.../ffmpeg.exe]

Names come from transitions.py (the shuffle pool, the transition map values, and the
"fade" default that open/close and unknown names use), never a hand-kept copy. Each runs
on two synthetic 3840x2160 testsrc2 inputs, output to the null muxer. The format is inside
the lavfi source string and the graph has no ';' (bash splits on it).

Exit 0 = all app transitions ran. Exit 1 = one failed. Exit 3 = SKIP, ffmpeg.exe could not
start (never reported as a pass). The squeezev control is informational and never fails.
"""
import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from pipeline.transitions import _SHUFFLE_POOL, _TRANSITION_MAP  # noqa: E402

def _find_default_exe() -> str:
    """The WinGet (Gyan) install, found by pattern so no user name is written in the repo."""
    hits = sorted(Path("/mnt/c/Users").glob(
        "*/AppData/Local/Microsoft/WinGet/Packages/Gyan.FFmpeg_*/ffmpeg-*/bin/ffmpeg.exe"))
    return str(hits[-1]) if hits else ""


DEFAULT_EXE = _find_default_exe()
SRC = "testsrc2=size=3840x2160:rate=30000/1001:duration=2,format=yuv420p"
CONTROL = "squeezev"  # removed from the app under #286; known to crash this build


def run_xfade(exe: str, name: str) -> int:
    cmd = [
        exe, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", SRC, "-f", "lavfi", "-i", SRC,
        "-filter_complex", f"[0:v][1:v]xfade=transition={name}:duration=1.15115:offset=0.8",
        "-f", "null", "-",
    ]
    return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=300).returncode


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--win-ffmpeg", default=DEFAULT_EXE)
    exe = ap.parse_args().win_ffmpeg

    names = sorted(set(_SHUFFLE_POOL) | set(_TRANSITION_MAP.values()) | {"fade"})
    print(f"app transitions ({len(names)}): {names}")
    if CONTROL in names:
        print(f"FAIL {CONTROL} is back in the app's transition set")
        return 1
    if not exe or not Path(exe).exists():
        print(f"SKIP ffmpeg.exe not found: {exe}")
        return 3

    failed = []
    for n in names:
        try:
            rc = run_xfade(exe, n)
        except subprocess.TimeoutExpired:
            print(f"  FAIL- xfade={n} hung (timeout)")  # started, then hung: a failure, not a SKIP
            failed.append((n, "timeout"))
            continue
        except OSError as e:
            print(f"SKIP cannot run ffmpeg.exe: {e}")
            return 3
        if rc == 127:
            print("SKIP ffmpeg.exe could not start (exit 127)")
            return 3
        print(f"  {'ok  ' if rc == 0 else 'FAIL'}- xfade={n} exit={rc}")
        if rc != 0:
            failed.append((n, rc))

    try:
        rc = run_xfade(exe, CONTROL)
    except subprocess.TimeoutExpired:
        rc = -1  # informational only: a hang is reported, never a failure
    print(f"CONTROL {CONTROL} exit={rc} " + ("(crash reproduced)" if rc != 0 else "no longer crashes on this build"))

    if failed:
        print(f"\nFAILED: {failed}")
        return 1
    print("\nPASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
