#!/usr/bin/env python3
"""#291 -- sound-to-picture sync in REAL renders through pipeline/run.py (clap test).

Each synthetic clip is grey with a one-frame white flash and a 10 ms 1 kHz click at the SAME
instant (frames 75/120/165: inside every clip's solo region). The film is decoded; every flash is
paired with the nearest click; offset = click - flash in ms (positive = sound late).

Both render routes: the single graph (3 clips) and the segmented route (6 clips), each with no
fades, opening only, closing only, opening + closing; plus hard cuts with and without an opening.
A case fails on: a render error, the wrong route (segmented expected but not taken, or a
fallback), any flash more than 2 ms from the same route's no-fade film, any flash more than one
frame from its click, a stream not starting at 0, picture and sound ending more than one frame
apart, or the two routes adding a different number of frames for the same fades.

At 1080p/4k it also renders one film twice and requires the second render to reuse the render
cache and still be in sync. --old <dir holding a previous pipeline/ and fonts/> is the negative
control: that pipeline must FAIL the opening-fade cases (before #291: +100 ms).

Run from WSL (needs an NTFS work dir):
  python3 pipeline/_test_av_sync.py --work-dir /mnt/c/.../scratch/av [--res draft|1080p|4k] [--old DIR]
"""
import argparse
import array
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FPS_N, FPS_D = 30000, 1001
FRAME_MS = 1000 * FPS_D / FPS_N
FLASH_FRAMES = (75, 120, 165)
SIZES = {"draft": (640, 360), "1080p": (1920, 1080), "4k": (3840, 2160)}
SAME_MS = 2.0  # a fade must not move any sound against its picture by more than this
TAIL_MS = 110.0  # final mode: loudness pass pads the sound to its next 0.1 s block (pre-existing)

OPEN = {"opening_transition": "crossfade"}
CLOSE = {"closing_transition": "dip_to_black"}
HARD = {"transition": "none"}
# name -> (route, clips, settings, baseline case it must match)
CASES = {
    "mono_off": ("mono", 3, {}, None),
    "mono_open": ("mono", 3, OPEN, "mono_off"),
    "mono_close": ("mono", 3, CLOSE, "mono_off"),
    "mono_openclose": ("mono", 3, {**OPEN, **CLOSE}, "mono_off"),
    "hard_off": ("mono", 3, HARD, None),
    "hard_open": ("mono", 3, {**HARD, **OPEN}, "hard_off"),
    "seg_off": ("seg", 6, {}, None),
    "seg_open": ("seg", 6, OPEN, "seg_off"),
    "seg_close": ("seg", 6, CLOSE, "seg_off"),
    "seg_openclose": ("seg", 6, {**OPEN, **CLOSE}, "seg_off"),
}
NEGATIVE = ["mono_open", "seg_open"]


def win(p: Path) -> str:
    s = str(p)
    return f"{s[5].upper()}:{s[6:]}" if s.startswith("/mnt/") else s


def make_clip(path: Path, w: int, h: int) -> None:
    en = "+".join(f"eq(n\\,{f})" for f in FLASH_FRAMES)
    ts = [f * FPS_D / FPS_N for f in FLASH_FRAMES]
    aexpr = "+".join(f"between(t\\,{t:.6f}\\,{t + 0.010:.6f})" for t in ts)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error",
         "-f", "lavfi", "-i", f"color=c=0x808080:s={w}x{h}:r={FPS_N}/{FPS_D}:d=8,"
                              f"drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='{en}'",
         "-f", "lavfi", "-i", f"aevalsrc='({aexpr})*0.9*sin(2*PI*1000*t)':s=48000:c=stereo:d=8",
         "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
         "-c:a", "aac", "-b:a", "192k", "-shortest", str(path)], check=True)


def stream(out: Path, sel: str) -> "tuple[float, float]":
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", sel, "-show_entries",
                        "stream=start_time,duration", "-of", "json", str(out)], capture_output=True, text=True)
    s = json.loads(r.stdout)["streams"][0]
    return float(s.get("start_time") or 0), float(s.get("duration") or 0)


def flashes(out: Path, v0: float) -> "tuple[list[float], int]":
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(out), "-vf", "scale=8:8,format=gray",
                          "-f", "rawvideo", "-"], capture_output=True).stdout
    n = len(raw) // 64
    luma = [sum(raw[i * 64:(i + 1) * 64]) / 64 for i in range(n)]
    return [v0 + i * FPS_D / FPS_N for i in range(n)
            if luma[i] > 200 and (i == 0 or luma[i - 1] < 190)], n


def clicks(out: Path, a0: float) -> "list[float]":
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(out), "-map", "0:a:0", "-ac", "1", "-ar", "48000",
                          "-f", "s16le", "-"], capture_output=True).stdout
    s = array.array("h")
    s.frombytes(raw[: len(raw) // 2 * 2])
    on, quiet = [], 48000
    for i, v in enumerate(s):
        if abs(v) > 4000:
            if quiet >= 9600:  # 0.2 s of quiet before a click onset
                on.append(a0 + i / 48000)
            quiet = 0
        else:
            quiet += 1
    return on


def render(root: Path, work: Path, name: str, n_clips: int, settings: dict, res: str, tag: str):
    w, h = SIZES[res]
    src = work / f"clap_{w}.mp4"
    if not src.exists():
        make_clip(src, w, h)
    clips = [{"id": f"c{i}", "filename": src.name, "local_path": win(src), "duration_ms": 8000,
              "in_ms": 0, "out_ms": 8000, "include": 1, "clip_volume": 1.0, "zoom_mode": "none",
              "width": w, "height": h, "has_audio": True} for i in range(n_clips)]
    st = {"transition": "crossfade", "opening_transition": "none", "closing_transition": "none",
          **settings, "output_resolution": "4k" if res == "4k" else "1080p", "music_mood": "none", "cards": []}
    run_dir = work / f"run_{tag}_{name}"
    shutil.rmtree(run_dir, ignore_errors=True)
    run_dir.mkdir(parents=True)
    out = run_dir / "out.mp4"
    job = f"rc291-{tag}-{name}-{res}"
    mp = run_dir / "manifest.json"
    mp.write_text(json.dumps({"job_id": job, "mode": "draft" if res == "draft" else "final",
                              "clips": clips, "settings": st, "output_path": win(out)}))
    r = subprocess.run([sys.executable, str(root / "pipeline" / "run.py"), "--job-id", job,
                        "--manifest-path", str(mp)], capture_output=True, text=True)
    lf = run_dir / f"pipeline-{job}.log"
    log = r.stdout + r.stderr + (lf.read_text() if lf.exists() else "")
    return r.returncode, out, log, run_dir


def drop_cache(log: str) -> None:
    """Remove exactly the render-cache entry this run wrote (same pattern as _test_short_clips)."""
    for sig in re.findall(r"\[cache\] MISS ([0-9a-f]+)", log):
        if f"[cache] wrote {sig}.mp4" in log:
            Path(f"/tmp/rushcut-render-cache/{sig}.mp4").unlink(missing_ok=True)


def measure(out: Path) -> dict:
    v0, vd = stream(out, "v:0")
    a0, ad = stream(out, "a:0")
    fl, frames = flashes(out, v0)
    cl = clicks(out, a0)
    offs = [round((min(cl, key=lambda c: abs(c - f)) - f) * 1000, 1) for f in fl] if cl else []
    return {"v0": v0, "a0": a0, "vd": vd, "ad": ad, "frames": frames, "flashes": len(fl),
            "clicks": len(cl), "offs": offs}


def check_route(name: str, route: str, log: str) -> "list[str]":
    seg_done = "[U1g] segmented render complete (" in log
    fell_back = "[U1g][fallback]" in log or "falling back to monolithic" in log.lower()
    if route == "seg" and (not seg_done or fell_back):
        return ["expected the segmented route with no fallback"]
    if route == "mono" and "[U1g] segmented render:" in log:
        return ["expected the single graph, took the segmented route"]
    return []


def run_matrix(root: Path, work: Path, res: str, tag: str, names: "list[str]") -> dict:
    results = {}
    for name in names:
        route, n, st, _ = CASES[name]
        code, out, log, run_dir = render(root, work, name, n, st, res, tag)
        drop_cache(log)
        if code != 0 or not out.exists():
            print(f"[{tag}] {name}: RENDER FAILED\n{log[-2500:]}")
            results[name] = None
        else:
            m = measure(out)
            m["route_problems"] = check_route(name, route, log)
            m["cache_hit"] = "[cache] HIT" in log
            results[name] = m
        shutil.rmtree(run_dir, ignore_errors=True)
    return results


def judge(results: dict, res: str) -> "list[str]":
    failed = []
    deltas = {}
    for name, m in results.items():
        route, n, st, base = CASES[name]
        problems = []
        if m is None:
            failed.append(name)
            continue
        problems += m["route_problems"]
        if m["cache_hit"]:
            problems.append("render cache hit: nothing was rendered")
        want = 3 * n
        if m["flashes"] != want or m["clicks"] != want:
            problems.append(f"found {m['flashes']} flashes / {m['clicks']} clicks, expected {want}")
        if abs(m["v0"]) > 0.002 or abs(m["a0"]) > 0.002:
            problems.append(f"stream start video={m['v0']:.4f}s audio={m['a0']:.4f}s, expected 0")
        # Sound must never end more than a frame before the picture. In final mode the loudness
        # pass (after Step 5, both routes) pads the sound to its next 0.1 s block: a silent tail
        # after the fade to black, measured identical on the pre-#291 pipeline, so allowed there.
        tail_ms = (m["ad"] - m["vd"]) * 1000
        if tail_ms < -FRAME_MS or tail_ms > (FRAME_MS if res == "draft" else TAIL_MS):
            problems.append(f"picture {m['vd']:.3f}s vs sound {m['ad']:.3f}s (sound tail {tail_ms:.0f} ms)")
        bad = [o for o in m["offs"] if abs(o) > FRAME_MS]
        if bad:
            problems.append(f"flash-to-click beyond one frame ({FRAME_MS:.1f} ms): {bad}")
        if base and results.get(base):
            b = results[base]
            moved = [round(o - p, 1) for o, p in zip(m["offs"], b["offs"])]
            if len(m["offs"]) != len(b["offs"]) or any(abs(x) > SAME_MS for x in moved):
                problems.append(f"fade moved the sound against the picture by {moved} ms vs {base}")
            deltas[(route, tuple(sorted(st.items())))] = m["frames"] - b["frames"]
        print(f"{name}: {'ok ' if not problems else 'FAIL'} route={route} frames={m['frames']} "
              f"video={m['vd']:.3f}s audio={m['ad']:.3f}s offsets_ms={m['offs']}")
        for p in problems:
            print("    PROBLEM", p)
        if problems:
            failed.append(name)
    # the two routes must add the same number of frames for the same fades
    for (route, key), d in deltas.items():
        if route != "mono" or dict(key).get("transition") == "none":
            continue
        seg = deltas.get(("seg", key))
        if seg is not None and abs(seg - d) > 1:
            print(f"route mismatch for {dict(key)}: single graph +{d} frames, segmented +{seg}")
            failed.append(f"route-length {dict(key)}")
    return failed


def cache_reuse(work: Path, res: str, baseline: "dict | None") -> "list[str]":
    """The new cache entry is written once and REUSED, and the reused film is in sync
    (within SAME_MS of the single graph's no-fade film, like every other case)."""
    route, n, st, _ = CASES["mono_open"]
    code1, out1, log1, dir1 = render(ROOT, work, "mono_open", n, st, res, "cacheA")
    code2, out2, log2, dir2 = render(ROOT, work, "mono_open", n, st, res, "cacheB")
    problems = []
    if code1 or code2 or not out2.exists():
        problems.append("render failed")
    elif "[cache] MISS" not in log1 or "[cache] wrote" not in log1:
        problems.append("first render did not write a fresh cache entry")
    elif "[cache] HIT" not in log2:
        problems.append("second render did not reuse the cache")
    else:
        m = measure(out2)
        ref = (baseline or {}).get("offs", [])
        moved = [round(o - p, 1) for o, p in zip(m["offs"], ref)]
        if m["flashes"] != 3 * n or len(moved) != 3 * n or any(abs(x) > SAME_MS for x in moved):
            problems.append(f"cached film out of sync: {m['offs']} (moved {moved} vs mono_off)")
        print(f"cache reuse: first MISS+write, second HIT, offsets_ms={m['offs']}")
    drop_cache(log1)
    for d in (dir1, dir2):
        shutil.rmtree(d, ignore_errors=True)
    for p in problems:
        print("    PROBLEM cache", p)
    return ["cache reuse"] if problems else []


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--res", choices=list(SIZES), default="draft")
    ap.add_argument("--only", default="")
    ap.add_argument("--old", default="", help="parent dir holding a previous pipeline/ (and fonts/)")
    a = ap.parse_args()
    work = Path(a.work_dir)
    work.mkdir(parents=True, exist_ok=True)
    names = [x for x in a.only.split(",") if x] or list(CASES)
    # a case is judged against its own route's no-fade film, so always render the baselines
    names = list(dict.fromkeys([CASES[x][3] for x in names if CASES[x][3]] + names))
    results = run_matrix(ROOT, work, a.res, "new", names)
    failed = judge(results, a.res)
    if a.res != "draft":
        failed += cache_reuse(work, a.res, results.get("mono_off"))
    if a.old:
        old = run_matrix(Path(a.old), work, a.res, "old", NEGATIVE)
        for name in NEGATIVE:
            m, base = old.get(name), results.get(CASES[name][3])
            if m is None or base is None:
                print(f"negative control {name}: could not render")
                failed.append(f"negative {name}")
                continue
            moved = [round(o - p, 1) for o, p in zip(m["offs"], base["offs"])]
            caught = any(abs(x) > SAME_MS for x in moved)
            print(f"negative control {name} (previous pipeline): moved {moved} ms -> "
                  f"{'fails as expected' if caught else 'DID NOT FAIL'}")
            if not caught:
                failed.append(f"negative {name}")
    shutil.rmtree(work, ignore_errors=True)
    print("PASS" if not failed else f"FAIL: {failed}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
