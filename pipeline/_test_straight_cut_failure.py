#!/usr/bin/env python3
"""#344 -- what a straight-cut film does when one of its batches fails. Small real draft renders.

  python3 pipeline/_test_straight_cut_failure.py --work-dir /mnt/c/.../scratch/fail

(a) a batch fails for good -> a plain error, and the one-graph route (which ran out of memory) never starts
(b) the hardware encoder fails on batch 2 of 3 -> the WHOLE film is made with the software encoder:
    joining two encoders gives green frames (#64); (d) and (e) repeat it on the first batch (opening
    fade) and the last batch (closing fade)
(c) the same failure as (a) in a film with transitions still uses the one-graph route, as before
The failures are injected around the real ffmpeg runner; there is no switch in product code.
"""
import argparse
import contextlib
import io
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "pipeline"))

from pipeline import render, run  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--work-dir", required=True)
work = Path(ap.parse_args().work_dir)
work.mkdir(parents=True, exist_ok=True)
failed: list = []
real = {k: getattr(render, k) for k in (
    "ffmpeg_run", "ffmpeg_run_progress", "video_encoder_args", "to_win_path", "build_filter_complex")}


def check(name: str, cond: bool, detail: object = "") -> None:
    print(f"  {'ok  ' if cond else 'FAIL'}- {name}" + ("" if cond else f" :: {detail}"), flush=True)
    if not cond:
        failed.append(name)


src = work / "src.mp4"
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30000/1001:d=3",
                "-f", "lavfi", "-i", "sine=d=3", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac",
                "-ar", "48000", str(src)], check=True)


def case(name: str, transition: str, fail_call: int, hardware: bool):
    """Runs a 10-clip draft film; call number `fail_call` of the batch encoder fails."""
    segs: dict = {}
    state = {"calls": 0, "one_graph": 0}

    def note(cmd):
        if "u1g_seg_" in str(cmd[-1]):
            segs[Path(str(cmd[-1])).name] = "hardware" if "baseline" in cmd else "software"

    def progress(cmd, *a, **k):
        state["calls"] += 1
        if state["calls"] == fail_call:
            raise RuntimeError("injected batch failure")
        note(cmd)
        return real["ffmpeg_run_progress"](cmd, *a, **k)

    def plain(cmd, *a, **k):
        note(cmd)
        return real["ffmpeg_run"](cmd, *a, **k)

    def encoder(*a, **k):
        argv, codec, _ = real["video_encoder_args"](*a, **{**k, "force_libx264": True})
        if hardware and not k.get("force_libx264"):
            return argv, ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline"], True
        return argv, codec, False

    def one_graph(*a, **k):
        state["one_graph"] += 1
        return real["build_filter_complex"](*a, **k)

    render.ffmpeg_run_progress, render.ffmpeg_run = progress, plain
    render.video_encoder_args, render.build_filter_complex = encoder, one_graph
    render.to_win_path = str
    render.AMF_FALLBACK_BATCHES[0] = 0
    d = work / name
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir()
    clip = {"filename": "src.mp4", "local_path": str(src), "duration_ms": 3000, "in_ms": 0, "out_ms": 3000,
            "include": 1, "clip_volume": 1.0, "zoom_mode": "none", "width": 640, "height": 360, "has_audio": True}
    (d / "m.json").write_text(json.dumps({
        "job_id": f"rc344-{name}", "mode": "draft", "clips": [{**clip, "id": f"c{i}"} for i in range(10)],
        "output_path": str(d / "out.mp4"), "timing_log_path": str(d / "t.jsonl"),
        "settings": {"transition": transition, "opening_transition": "dip_to_black",
                     "closing_transition": "dip_to_black", "cards": [], "music_mood": "none"}}))
    sys.argv = ["run.py", "--job-id", f"rc344-{name}", "--manifest-path", str(d / "m.json")]
    buf, code = io.StringIO(), 0
    with contextlib.redirect_stdout(buf):
        try:
            run.main()
        except SystemExit as e:
            code = e.code or 0
    return code, buf.getvalue(), segs, state, d / "out.mp4"


code, out, segs, st, film = case("a", "none", 2, False)
check("(a) a failed batch ends the export with the plain error",
      code == 1 and "ERROR:Export failed while joining the clips. Please try again." in out, out[-300:])
check("(a) the one-graph route never starts", st["one_graph"] == 0, st)

for tag, fail_call, where in (("b", 2, "batch 2 of 3"), ("d", 1, "the first batch (opening fade)"),
                               ("e", 3, "the last batch (closing fade)")):
    code, out, segs, st, film = case(tag, "none", fail_call, True)
    check(f"({tag}) hardware encoder fails on {where}: the film finishes", code == 0 and film.exists(), out[-300:])
    check(f"({tag}) all 3 batches end up on the software encoder",
          len(segs) == 3 and set(segs.values()) == {"software"}, segs)
    check(f"({tag}) the one-graph route never starts", st["one_graph"] == 0, st)
    if film.exists():
        n = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries",
                            "stream=nb_read_frames", "-of", "csv=p=0", str(film)], capture_output=True, text=True)
        check(f"({tag}) 900 planned frames plus the closing fade's 3", n.stdout.strip().strip(",") == "903",
              n.stdout)

code, out, segs, st, film = case("c", "crossfade", 2, False)
check("(c) a film with transitions still falls back as before", code == 0 and st["one_graph"] == 1, (code, st))

shutil.rmtree(work, ignore_errors=True)
print("PASS" if not failed else f"FAIL: {failed}")
sys.exit(0 if not failed else 1)
