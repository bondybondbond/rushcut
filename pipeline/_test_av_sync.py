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

#295 -- every flash within SYNC_MS (5 ms) of its click, also across crossfade and dip-to-black
cuts and segmented batch boundaries: 3/6/20/45 clips, a 7.9 s trim (not whole frames), clips
kept whole (no in/out; one with sound 20 ms longer than its picture), a short clip (shortened
fades), a text card, and 25 / 59.94 fps films. --neg295 <dir holding the pre-#295 pipeline/ and
fonts/> is its negative control: that pipeline must exceed 5 ms, and its render-cache entry
must not be reused by this one.

Run from WSL (needs an NTFS work dir):
  python3 pipeline/_test_av_sync.py --work-dir /mnt/c/.../scratch/av [--res draft|1080p|4k]
                                    [--only a,b] [--old DIR] [--neg295 DIR]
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
FLASH_S = (2.5, 4.0, 5.5)  # flash instants in each 8 s source (frames 75/120/165 at 29.97)
SYNC_MS = 5.0  # #295: the furthest any flash may be from its click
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
    # --- #295 ---
    "mono_dip": ("mono", 3, {"transition": "dip_to_black"}, None),
    "mono_79": ("mono", 3, {}, None),
    "mono_whole": ("mono", 3, {}, None),
    "mono_short": ("mono", 3, {}, None),
    "seg_dip": ("seg", 6, {"transition": "dip_to_black"}, None),
    "seg_79": ("seg", 6, {}, None),
    "seg_whole": ("seg", 6, {}, None),
    "seg_mix": ("seg", 10, {**OPEN, **CLOSE, "cards": [{"text": "Card", "color": "#000000", "position": 5}]}, None),
    "seg20": ("seg", 20, {}, None),
    "seg45": ("seg", 45, {}, None),
    "mono_25": ("mono", 3, {}, None),
    "seg_25": ("seg", 20, {}, None),
    "mono_5994": ("mono", 3, {}, None),
    "seg_5994": ("seg", 20, {}, None),
    "mono_card": ("mono", 3, {**OPEN, **CLOSE, "cards": [{"text": "Card", "color": "#000000", "position": 1}]}, None),
    "seg20_dip": ("seg", 20, {"transition": "dip_to_black", **OPEN, **CLOSE}, None),
    "mono_mkv": ("mono", 3, {}, None),
    # --- #344: straight cuts in films of more than 4 elements are batched too ---
    "hseg_off": ("seg", 6, HARD, None),
    "hseg_open": ("seg", 6, {**HARD, **OPEN}, "hseg_off"),
    "hseg_close": ("seg", 6, {**HARD, **CLOSE}, "hseg_off"),
    "hseg_openclose": ("seg", 6, {**HARD, **OPEN, **CLOSE}, "hseg_off"),
    "hseg_one": ("seg", 5, {**HARD, **OPEN, **CLOSE}, None),  # the last batch is one clip
    "hseg_79": ("seg", 9, HARD, None),
    "hseg_mix": ("seg", 10, {**HARD, **OPEN, **CLOSE,
                 "cards": [{"text": "Card", "color": "#000000", "position": 5}]}, None),
    "hseg45": ("seg", 45, HARD, None),
}
# What differs from "n copies of the 8 s 29.97 fps clap clip, trimmed 0-8000 ms".
# out_ms: trim end of every clip; whole: clip positions sent without in/out; short: positions
# trimmed to 4 s (2000-6000); fps: source and film rate; ext: source container (an .mkv states no
# per-stream duration, so it must be converted before it is measured); long_sound_s: sound length of
# the long source used by clips kept whole.
VARIANTS = {
    "mono_79": {"out_ms": 7900},
    "seg_79": {"out_ms": 7900},
    "mono_whole": {"whole": (0, 1, 2)},
    "seg_whole": {"whole": (0, 1, 2, 3, 4, 5)},
    "mono_short": {"short": (1,)},
    "seg_mix": {"whole": (1, 6), "short": (3,)},
    "hseg_79": {"out_ms": 7900},
    "hseg_mix": {"whole": (1, 6), "short": (3,)},
    "mono_25": {"fps": (25, 1)},
    "seg_25": {"fps": (25, 1)},
    "mono_5994": {"fps": (60000, 1001)},
    "seg_5994": {"fps": (60000, 1001)},
    "mono_mkv": {"whole": (0, 1, 2), "ext": "mkv", "long_sound_s": 8.3},
}
NEGATIVE = ["mono_open", "seg_open"]
NEGATIVE_295 = ["mono_off", "mono_whole", "seg20"]


def win(p: Path) -> str:
    s = str(p)
    return f"{s[5].upper()}:{s[6:]}" if s.startswith("/mnt/") else s


def make_clip(path: Path, w: int, h: int, fps: "tuple[int, int]" = (FPS_N, FPS_D),
              sound_s: float = 8.0) -> None:
    n, d = fps
    frames = [round(t * n / d) for t in FLASH_S]
    en = "+".join(f"eq(n\\,{f})" for f in frames)
    ts = [f * d / n for f in frames]
    aexpr = "+".join(f"between(t\\,{t:.6f}\\,{t + 0.010:.6f})" for t in ts)
    cmd = ["ffmpeg", "-y", "-v", "error",
           "-f", "lavfi", "-i", f"color=c=0x808080:s={w}x{h}:r={n}/{d}:d=8,"
                                f"drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='{en}'",
           "-f", "lavfi", "-i", f"aevalsrc='({aexpr})*0.9*sin(2*PI*1000*t)':s=48000:c=stereo:d={sound_s}",
           "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"]
    # PCM in .mkv: AAC priming there would shift the SOURCE's own sound by 12 ms
    cmd += ["-c:a", "pcm_s16le"] if path.suffix == ".mkv" else ["-c:a", "aac", "-b:a", "192k"]
    if sound_s <= 8.0:
        cmd.append("-shortest")
    subprocess.run(cmd + [str(path)], check=True)


def stream(out: Path, sel: str) -> "tuple[float, float]":
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", sel, "-show_entries",
                        "stream=start_time,duration", "-of", "json", str(out)], capture_output=True, text=True)
    s = json.loads(r.stdout)["streams"][0]
    return float(s.get("start_time") or 0), float(s.get("duration") or 0)


def flashes(out: Path, v0: float, frame_s: float) -> "tuple[list[float], int]":
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(out), "-vf", "scale=8:8,format=gray",
                          "-f", "rawvideo", "-"], capture_output=True).stdout
    n = len(raw) // 64
    luma = [sum(raw[i * 64:(i + 1) * 64]) / 64 for i in range(n)]
    return [v0 + i * frame_s for i in range(n)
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
    v = VARIANTS.get(name, {})
    fps = v.get("fps", (FPS_N, FPS_D))
    rate = f"{fps[0]}-{fps[1]}"
    ext = v.get("ext", "mp4")
    src = work / f"clap_{w}_{rate}.{ext}"
    if not src.exists():
        make_clip(src, w, h, fps)
    # a camera file kept whole can carry a few ms more sound than picture
    long_s = v.get("long_sound_s", 8.028)
    long_src = work / f"claplong_{w}_{rate}_{long_s}.{ext}"
    if v.get("whole") and not long_src.exists():
        make_clip(long_src, w, h, fps, sound_s=long_s)
    clips = []
    for i in range(n_clips):
        whole = i in v.get("whole", ())
        short = i in v.get("short", ())
        source = long_src if whole and i % 2 == 0 else src
        in_ms, out_ms = (None, None) if whole else (2000, 6000) if short else (0, v.get("out_ms", 8000))
        clips.append({"id": f"c{i}", "filename": source.name, "local_path": win(source), "duration_ms": 8000,
                      "in_ms": in_ms, "out_ms": out_ms, "include": 1, "clip_volume": 1.0, "zoom_mode": "none",
                      "width": w, "height": h, "has_audio": True})
    st = {"transition": "crossfade", "opening_transition": "none", "closing_transition": "none",
          "cards": [], **settings, "output_resolution": "4k" if res == "4k" else "1080p", "music_mood": "none"}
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


def measure(out: Path, name: str = "") -> dict:
    fps = VARIANTS.get(name, {}).get("fps", (FPS_N, FPS_D))
    v0, vd = stream(out, "v:0")
    a0, ad = stream(out, "a:0")
    fl, frames = flashes(out, v0, fps[1] / fps[0])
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
            m = measure(out, name)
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
        # a shortened fade covers some of its clip's flashes: at least the middle one must show
        shorts = len(VARIANTS.get(name, {}).get("short", ()))
        if shorts:
            if not want - 2 * shorts <= m["flashes"] <= want:
                problems.append(f"found {m['flashes']} flashes, expected {want - 2 * shorts}..{want}")
        elif m["flashes"] != want or m["clicks"] != want:
            problems.append(f"found {m['flashes']} flashes / {m['clicks']} clicks, expected {want}")
        if abs(m["v0"]) > 0.002 or abs(m["a0"]) > 0.002:
            problems.append(f"stream start video={m['v0']:.4f}s audio={m['a0']:.4f}s, expected 0")
        # Sound must never end more than a frame before the picture. In final mode the loudness
        # pass (after Step 5, both routes) pads the sound to its next 0.1 s block: a silent tail
        # after the fade to black, measured identical on the pre-#291 pipeline, so allowed there.
        tail_ms = (m["ad"] - m["vd"]) * 1000
        if tail_ms < -FRAME_MS or tail_ms > (FRAME_MS if res == "draft" else TAIL_MS):
            problems.append(f"picture {m['vd']:.3f}s vs sound {m['ad']:.3f}s (sound tail {tail_ms:.0f} ms)")
        bad = [o for o in m["offs"] if abs(o) > SYNC_MS]
        if bad or not m["offs"]:
            problems.append(f"flash-to-click beyond {SYNC_MS:.0f} ms: {bad or 'nothing measured'}")
        if base and results.get(base):
            b = results[base]
            moved = [round(o - p, 1) for o, p in zip(m["offs"], b["offs"])]
            if len(m["offs"]) != len(b["offs"]) or any(abs(x) > SAME_MS for x in moved):
                problems.append(f"fade moved the sound against the picture by {moved} ms vs {base}")
            deltas[(route, tuple(sorted(st.items())))] = m["frames"] - b["frames"]
        worst = max((abs(o) for o in m["offs"]), default=float("nan"))
        print(f"{name}: {'ok ' if not problems else 'FAIL'} route={route} clips={n} frames={m['frames']} "
              f"video={m['vd']:.3f}s audio={m['ad']:.3f}s flashes={m['flashes']} worst_ms={worst:.1f} "
              f"offsets_ms={m['offs']}", flush=True)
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


def negative_295(old_root: Path, work: Path, res: str) -> "list[str]":
    """The pre-#295 pipeline must exceed SYNC_MS on every case here; this pipeline, rendering
    the same film straight afterwards, must not reuse its render-cache entry."""
    failed = []
    for name in NEGATIVE_295:
        route, n, st, _ = CASES[name]
        code, out, log, dir_old = render(old_root, work, name, n, st, res, "neg295")
        old = measure(out, name) if code == 0 and out.exists() else None
        worst = max((abs(o) for o in old["offs"]), default=0.0) if old else 0.0
        caught = worst > SYNC_MS
        print(f"negative control {name} (pre-#295): worst {worst:.1f} ms -> "
              f"{'fails as expected' if caught else 'DID NOT FAIL'}", flush=True)
        if not caught:
            failed.append(f"negative295 {name}")
        if res != "draft":  # draft never reads or writes the cache
            code2, _, log2, dir_new = render(ROOT, work, name, n, st, res, "after295")
            reused = "[cache] HIT" in log2
            print(f"cache after old render, {name}: {'REUSED the old entry' if reused else 'not reused'}")
            if code2 or reused or "[cache] MISS" not in log2:
                failed.append(f"cache295 {name}")
            drop_cache(log2)
            shutil.rmtree(dir_new, ignore_errors=True)
        drop_cache(log)
        shutil.rmtree(dir_old, ignore_errors=True)
    return failed


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--res", choices=list(SIZES), default="draft")
    ap.add_argument("--only", default="")
    ap.add_argument("--old", default="", help="parent dir holding a previous pipeline/ (and fonts/)")
    ap.add_argument("--neg295", default="", help="parent dir holding the pre-#295 pipeline/ (and fonts/)")
    a = ap.parse_args()
    version = subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True).stdout.split("\n")[0]
    print(f"res={a.res} {version}", flush=True)
    work = Path(a.work_dir)
    work.mkdir(parents=True, exist_ok=True)
    names = [x for x in a.only.split(",") if x] or list(CASES)
    # a case is judged against its own route's no-fade film, so always render the baselines
    names = [x for x in names if x != "none"]
    names = list(dict.fromkeys([CASES[x][3] for x in names if CASES[x][3]] + names))
    if a.only == "none":
        names = []
    results = run_matrix(ROOT, work, a.res, "new", names)
    failed = judge(results, a.res)
    if a.res != "draft" and names:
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
    if a.neg295:
        failed += negative_295(Path(a.neg295), work, a.res)
    shutil.rmtree(work, ignore_errors=True)
    print("PASS" if not failed else f"FAIL: {failed}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
