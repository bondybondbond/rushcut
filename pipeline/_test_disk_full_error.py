"""#293: is_disk_full_error() decides when a failure is shown as the plain disk-full message.

Run: wsl -d Ubuntu-24.04 -u root -- python3 /mnt/c/apps/rushcut/pipeline/_test_disk_full_error.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from pipeline.run import is_disk_full_error  # noqa: E402
from pipeline.utils import FFmpegError  # noqa: E402

GB = 1024 ** 3
roomy = lambda p: 50 * GB
nearly_full = lambda p: 1024


def check(name, got, want):
    assert got == want, f"{name}: got {got}, want {want}"
    print(f"ok  {name}")


check("ffmpeg text says so", is_disk_full_error(
    FFmpegError("FFmpeg failed (exit 228):\nSTDERR: Error writing trailer: No space left on device", 228, ""),
    "/x", roomy), True)
check("OSError errno 28", is_disk_full_error(OSError(28, "No space left on device"), "/x", roomy), True)
check("empty stderr, drive nearly full", is_disk_full_error(
    FFmpegError("FFmpeg failed (exit 228):\nSTDERR: ", 228, ""), "/x", nearly_full), True)
check("other failure, plenty of room (unchanged)", is_disk_full_error(
    FFmpegError("FFmpeg failed (exit 234):\nSTDERR: Invalid argument", 234, "Invalid argument"), "/x", roomy), False)
check("free space unreadable -> not disk full", is_disk_full_error(
    RuntimeError("boom"), "/x", lambda p: (_ for _ in ()).throw(OSError("nope"))), False)
print("ALL PASS")
