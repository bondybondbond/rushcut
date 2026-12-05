#!/usr/bin/env python3
"""#289 -- the render timing row goes to manifest["timing_log_path"], never a temp dir. No render.

    python3 pipeline/_test_timing_log_path.py

Checks (scratch dir under /mnt/c, removed at the end; override with RC_TEST_SCRATCH):
  (a) field set -> row lands at that path, missing parent dirs are created
  (b) field absent -> row lands beside the manifest AND a warning is logged
  (c) unwritable path (parent is a regular file) -> warning, no exception, no row
  (d) the row is one complete line ending in a newline
  (e) two concurrent writer processes append N rows each to one file on /mnt/c: count and
      parse every row. Lost or torn rows are REPORTED with the rate, not fixed with locking.
"""
import json
import logging
import multiprocessing
import os
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from pipeline import run  # noqa: E402

def _default_scratch() -> str:
    """The concurrency case must run on /mnt/c (drvfs), so default to the Windows %TEMP%
    resolved through WSL interop. Override with RC_TEST_SCRATCH (a /mnt/c path)."""
    env = os.environ.get("RC_TEST_SCRATCH")
    if env:
        return env
    import subprocess
    r = subprocess.run(["cmd.exe", "/c", "echo %TEMP%"], capture_output=True, text=True, cwd="/")
    lines = (r.stdout or "").strip().splitlines()
    win = lines[-1].strip() if r.returncode == 0 and lines else ""
    if not win or "%" in win:
        sys.exit("set RC_TEST_SCRATCH to a /mnt/c scratch folder (could not resolve Windows %TEMP%)")
    return run.win_to_wsl(win)


SCRATCH = Path(_default_scratch()) / f"timing289_{os.getpid()}_{int(time.time())}"
N_ROWS = 300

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
logging.getLogger().addHandler(cap)


def rec(tag: str, i: int = 0) -> dict:
    # padded so a row is a few hundred bytes, like the real record
    return {"ts": "2026-12-05T00:00:00Z", "instance": tag, "i": i, "t_total_s": 1.5, "pad": "x" * 400}


def writer(path: str, tag: str, n: int) -> None:
    mp = Path(path).parent / "m.json"
    for i in range(n):
        run._write_timing_row({"timing_log_path": path}, mp, rec(tag, i))


def main() -> int:
    SCRATCH.mkdir(parents=True, exist_ok=False)
    try:
        # (a) + (d)
        target = SCRATCH / "newdir" / "deeper" / "render-timing-log.jsonl"
        cap.lines.clear()
        manifest_path = SCRATCH / "job.json"
        got = run._safe_write_timing_row({"timing_log_path": str(target)}, manifest_path, rec("a"))
        check("(a) row lands at timing_log_path", target.exists() and got == target, got)
        check("(a) parent dirs created", target.parent.is_dir())
        check("(a) no fallback warning when the field is set", not any("missing" in l for l in cap.lines), cap.lines)
        raw = target.read_bytes()
        check("(d) one complete line ending in newline", raw.endswith(b"\n") and raw.count(b"\n") == 1, raw[-20:])
        check("(d) row parses", json.loads(raw.decode())["instance"] == "a")

        # (b)
        cap.lines.clear()
        got = run._safe_write_timing_row({}, manifest_path, rec("b"))
        beside = SCRATCH / "render-timing-log.jsonl"
        check("(b) absent field -> beside the manifest", beside.exists() and got == beside, got)
        check("(b) visible fallback warning", any("timing_log_path missing" in l for l in cap.lines), cap.lines)

        # (c) parent of the target is a regular file -> mkdir/open cannot work
        blocker = SCRATCH / "blocker"
        blocker.write_text("not a dir")
        cap.lines.clear()
        try:
            got = run._safe_write_timing_row({"timing_log_path": str(blocker / "sub" / "log.jsonl")}, manifest_path, rec("c"))
            raised = False
        except Exception as e:  # noqa: BLE001
            got, raised = None, True
            print("   raised:", e)
        check("(c) no exception", not raised)
        check("(c) warning logged", any("timing log write failed" in l for l in cap.lines), cap.lines)
        check("(c) nothing written", got is None and not (blocker / "sub").exists())

        # (e) two concurrent writer processes, one file, on /mnt/c
        shared = SCRATCH / "concurrent" / "render-timing-log.jsonl"
        shared.parent.mkdir()
        ps = [multiprocessing.Process(target=writer, args=(str(shared), t, N_ROWS)) for t in ("P1", "P2")]
        for p in ps:
            p.start()
        for p in ps:
            p.join()
        check("(e) both writers exited 0", all(p.exitcode == 0 for p in ps), [p.exitcode for p in ps])
        expected = 2 * N_ROWS
        good = torn = 0
        seen = set()
        for line in shared.read_bytes().split(b"\n"):
            if not line:
                continue
            try:
                d = json.loads(line.decode())
                seen.add((d["instance"], d["i"]))
                good += 1
            except Exception:  # noqa: BLE001
                torn += 1
        lost = expected - len(seen)
        print(f"   concurrency: expected={expected} parsed={good} unique={len(seen)} torn={torn} lost={lost} "
              f"loss_rate={100.0 * lost / expected:.2f}%")
        check("(e) every expected row present and parseable (REPORT only if this fails; no locking added)",
              lost == 0 and torn == 0, f"lost={lost} torn={torn}")
    finally:
        shutil.rmtree(SCRATCH, ignore_errors=True)
    print("FAILED: " + ", ".join(failed) if failed else "ALL OK")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
