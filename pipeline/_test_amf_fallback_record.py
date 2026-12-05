#!/usr/bin/env python3
"""#282 -- AMF fallback is counted and a native ffmpeg crash is named in the log. No real encode.

    python3 pipeline/_test_amf_fallback_record.py

A substituted runner stands in for ffmpeg (no switch in product code). Checks:
  (a) AMF call dies with exit 5 and no error text -> fallback runs, count 1, flag set, one
      "native crash" line naming the code, batch and transitions
  (b) AMF call fails with an `Error ...` tail -> fallback runs, count 1, NO crash line
  (c) nothing fails -> count 0, flag unset, no fallback run
  (d) not AMF -> the error propagates, nothing counted
  (e) the count is carried by render.AMF_FALLBACK_BATCHES, and run.py writes it with amf_fallback
      into the timing record (source check; the full path is the real-export check, AC4)
"""
import logging
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from pipeline import render  # noqa: E402
from pipeline.utils import FFmpegError, looks_like_native_crash  # noqa: E402

failed: list = []


def check(name: str, cond: bool, detail: object = "") -> None:
    print(f"  {'ok  ' if cond else 'FAIL'}- {name}" + ("" if cond or detail == "" else f" :: {detail}"))
    if not cond:
        failed.append(name)


class Capture(logging.Handler):
    def __init__(self):
        super().__init__(logging.WARNING)
        self.lines: list = []

    def emit(self, record):
        self.lines.append(record.getMessage())


cap = Capture()
render.log.addHandler(cap)
render.log.setLevel(logging.WARNING)

BANNER = (
    "ffmpeg version 8.0.1-full_build\n  configuration: --enable-error-resilience\n"
    "Input #0, lavfi, from 'testsrc2':\nStream mapping:\n  Stream #0:0 -> #0:0 (h264_amf)\n"
    "frame=  12 fps=0.0 q=-1.0 size=N/A\n"
)
LABEL = "batch 2 transitions=['fade', 'wipeleft', 'squeezev']"


def run_case(primary_exc, is_amf=True):
    """Returns (result_or_exc, fallback_ran, flag, count, log_lines)."""
    ran = []
    cap.lines.clear()

    def fake_progress(cmd, on_tick=None, total=None):
        if primary_exc is not None:
            raise primary_exc

    def fake_run(cmd):
        ran.append(cmd)

    saved = (render.ffmpeg_run_progress, render.ffmpeg_run)
    render.ffmpeg_run_progress, render.ffmpeg_run = fake_progress, fake_run
    flag, count = [False], [0]
    try:
        try:
            res = render._amf_run_with_fallback(
                ["amf"], lambda: ["x264"], is_amf=is_amf, fallback_flag=flag,
                fallback_count=count, label=LABEL,
            )
        except RuntimeError as e:
            res = e
    finally:
        render.ffmpeg_run_progress, render.ffmpeg_run = saved
    return res, bool(ran), flag[0], count[0], list(cap.lines)


print("(a) native crash: exit 5, banner/progress only")
crash = FFmpegError("FFmpeg failed (exit 5)", 5, BANNER)
check("looks_like_native_crash true", looks_like_native_crash(crash))
res, ran, flag, count, lines = run_case(crash)
crash_lines = [l for l in lines if "native crash" in l]
check("fell back (returns True)", res is True)
check("fallback command ran", ran)
check("flag set, count 1", flag and count == 1, (flag, count))
check("one crash line", len(crash_lines) == 1, lines)
check("crash line has exit code", crash_lines and "exited 5" in crash_lines[0], crash_lines)
check("crash line has batch and transitions", crash_lines and LABEL in crash_lines[0], crash_lines)
check("ordinary AMF FALLBACK line still logged", any("AMF FALLBACK" in l for l in lines))

print("(b) ordinary error: exit 1 with an Error line")
_tail = BANNER + "[vost#0:0] Error opening output: Permission denied\n"
err = FFmpegError(f"FFmpeg failed (exit 1):\nSTDERR: {_tail}", 1, _tail)
check("looks_like_native_crash false", not looks_like_native_crash(err))
res, ran, flag, count, lines = run_case(err)
check("fell back, count 1", res is True and ran and flag and count == 1, (res, ran, flag, count))
check("no crash line", not any("native crash" in l for l in lines), lines)
check("error text still in the fallback line", any("Permission denied" in l for l in lines))

print("(c) no failure")
res, ran, flag, count, lines = run_case(None)
check("returns False, no fallback, flag 0, count 0", res is False and not ran and not flag and count == 0, (res, ran, flag, count))
check("nothing logged", not lines, lines)

print("(d) not AMF: error propagates")
res, ran, flag, count, lines = run_case(crash, is_amf=False)
check("raised, no fallback, count 0", isinstance(res, FFmpegError) and not ran and not flag and count == 0, (res, ran, flag, count))

print("(f) the REAL raise sites in utils (no hand-built exception)")
import os  # noqa: E402
import tempfile  # noqa: E402
from pipeline import utils  # noqa: E402

_work = tempfile.mkdtemp(prefix="rc282_")
os.environ["RUSHCUT_LOG_DIR"] = _work


def _fake_ffmpeg(name: str, body: str) -> list:
    """A stand-in program that ignores its arguments (ffmpeg_run_progress inserts some)."""
    path = os.path.join(_work, name)
    with open(path, "w", newline="\n") as f:
        f.write("#!/bin/sh\n" + body + "\n")
    os.chmod(path, 0o755)
    return [path]


CRASH_CMD = _fake_ffmpeg("crash.sh", "exit 5")
ERROR_CMD = _fake_ffmpeg("error.sh", "echo 'Error opening output: Permission denied' >&2\nexit 1")
for label, fn in (
    ("ffmpeg_run", lambda c: utils.ffmpeg_run(c)),
    ("ffmpeg_run_progress", lambda c: utils.ffmpeg_run_progress(c, on_tick=lambda f: None, total_duration_s=10.0)),
):
    # a stand-in program: exit 5 with nothing on stderr == a native crash
    try:
        fn(CRASH_CMD)
        raised = None
    except RuntimeError as e:
        raised = e
    check(f"{label}: raises FFmpegError with returncode 5", isinstance(raised, FFmpegError) and raised.returncode == 5, raised)
    check(f"{label}: silent exit 5 looks like a native crash", raised is not None and looks_like_native_crash(raised))
    try:
        fn(ERROR_CMD)
        raised = None
    except RuntimeError as e:
        raised = e
    check(f"{label}: ordinary error is FFmpegError, not a crash",
          isinstance(raised, FFmpegError) and raised.returncode == 1 and not looks_like_native_crash(raised), raised)
    check(f"{label}: message still carries the stderr text", raised is not None and "Permission denied" in str(raised))

print("(g) crash-detection edge cases")
check("unreadable stderr log is not called a crash",
      not looks_like_native_crash(FFmpegError("x", 5, "(could not read stderr log)")))
# A 4000-char tail whose FIRST line is the cut-off end of the banner's configuration line
# (contains "error"), followed by progress-only lines: still a crash, because the partial
# first line is dropped. The same text as a whole line in a short tail is an error line.
_frag = "error-resilience --enable-libx264\n"  # as a cut-off line it still matches "error"
cut_full = (_frag + "frame=  1 fps=0\n" * 300)[:4000]
check("cut tail is 4000 chars and starts with the fragment", len(cut_full) == 4000 and cut_full.startswith(_frag), len(cut_full))
check("partial first line with 'error' does not hide a crash", looks_like_native_crash(FFmpegError("x", 5, cut_full)))
check("the same line in a short tail does count as an error line",
      not looks_like_native_crash(FFmpegError("x", 5, _frag + "frame=  1 fps=0\n")))
check("exit 0 is never a crash", not looks_like_native_crash(FFmpegError("x", 0, "")))
check("killed by a signal (-9) is not called a native crash", not looks_like_native_crash(FFmpegError("x", -9, BANNER)))
import shutil  # noqa: E402

shutil.rmtree(_work, ignore_errors=True)  # this test's own scratch (stand-in programs, stderr log)

print("(e) plumbing to the timing record")
check("FFmpegError is a RuntimeError", issubclass(FFmpegError, RuntimeError))
check("AMF_FALLBACK_BATCHES is a list read as [0]", isinstance(render.AMF_FALLBACK_BATCHES, list))
src = (ROOT / "pipeline" / "run.py").read_text(encoding="utf-8")
check("run.py imports the counter", re.search(r"import[^\n]*AMF_FALLBACK_BATCHES", src) is not None)
check("run.py records amf_fallback", '"amf_fallback":' in src and '_a.get("amf_fallback"' in src)
check("run.py records amf_fallback_batches", re.search(r'"amf_fallback_batches":\s*int\(AMF_FALLBACK_BATCHES\[0\]\)', src) is not None)
rsrc = (ROOT / "pipeline" / "render.py").read_text(encoding="utf-8")
check("closure shares the module counter", "amf_fallback_batches = AMF_FALLBACK_BATCHES" in rsrc)
check("no new ANALYSIS key", "amf_fallback_batches=" not in rsrc)

print("(h) run.py main() writes the record, with a NON-ZERO fallback (fake run_pipeline, real main)")
import json  # noqa: E402
import tempfile as _tf  # noqa: E402
from pipeline import run as run_mod  # noqa: E402

_wd = Path(_tf.mkdtemp(prefix="rc282h_"))


def _main_record(fallback_batches: int) -> dict:
    """Run the real run.main() once; only run_pipeline is replaced. Returns the timing row."""
    job_id = f"rc282h{fallback_batches}"
    mf = _wd / f"{job_id}.json"
    out = _wd / f"{job_id}-out.mp4"
    mf.write_text(json.dumps({"job_id": job_id, "clips": [], "settings": {}, "output_path": str(out)}))
    (_wd / "render-timing-log.jsonl").unlink(missing_ok=True)

    def fake_run_pipeline(job, clips, clip_paths, on_progress=None, on_stage=None, on_analysis=None):
        # what the real run_pipeline does at its start, then at its end
        render.AMF_FALLBACK_BATCHES[0] = 0
        render.AMF_FALLBACK_BATCHES[0] += fallback_batches
        on_analysis(f"clips_used=1,clips_total=1,encoder=h264_amf,amf_fallback={1 if fallback_batches else 0}")
        res = _wd / f"{job_id}-tmp.mp4"
        res.write_bytes(b"x")
        return res

    saved_rp, saved_argv = render.run_pipeline, sys.argv
    render.run_pipeline = fake_run_pipeline
    sys.argv = ["run.py", "--job-id", job_id, "--manifest-path", str(mf)]
    run_mod._analysis_buf.clear()  # one process per job in production; the test reuses this one
    try:
        run_mod.main()
    except SystemExit as e:
        check(f"main() exited cleanly ({fallback_batches})", e.code in (0, None), e.code)
    finally:
        render.run_pipeline, sys.argv = saved_rp, saved_argv
    rows = (_wd / "render-timing-log.jsonl").read_text().splitlines()
    return json.loads(rows[-1])


_r1 = _main_record(1)
check("fallback run: amf_fallback == 1", _r1.get("amf_fallback") == 1, _r1)
check("fallback run: amf_fallback_batches == 1", _r1.get("amf_fallback_batches") == 1, _r1)
_r0 = _main_record(0)  # a clean run straight after a fallback one
check("clean run after it: amf_fallback == 0 and batches == 0",
      _r0.get("amf_fallback") == 0 and _r0.get("amf_fallback_batches") == 0, _r0)
check("run_pipeline resets the counter at its start (before any encode)",
      re.search(r"AMF_FALLBACK_BATCHES\[0\]\s*=\s*0", rsrc) is not None)
shutil.rmtree(_wd, ignore_errors=True)

if failed:
    print(f"\nFAILED {len(failed)}: {failed}")
    sys.exit(1)
print("\nPASS")
