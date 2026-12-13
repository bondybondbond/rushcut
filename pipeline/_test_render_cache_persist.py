#!/usr/bin/env python3
"""#309 -- the persistent render cache: signature, storage bounds, failure = miss. No render.

    wsl -d Ubuntu-24.04 -u root -- python3 /mnt/c/apps/rushcut/pipeline/_test_render_cache_persist.py

Runs the real render_cache code (limits passed as parameters) in a throwaway dir under /tmp
(or under the folder given as the first argument, e.g. a /mnt/c path to exercise drvfs),
using one tiny real MP4 made with ffmpeg. Removes everything it made.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from pipeline import render_cache as rc  # noqa: E402

failed = []


def check(name, cond, detail=""):
    print(f"  {'ok  ' if cond else 'FAIL'}- {name}" + ("" if cond or detail == "" else f" :: {detail}"))
    if not cond:
        failed.append(name)


work = Path(tempfile.mkdtemp(prefix="rc309-", dir=sys.argv[1] if len(sys.argv) > 1 else None))
try:
    # ---- a tiny real MP4 (is_valid runs ffprobe) --------------------------------------
    clip = work / "clean.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x36:rate=10",
                    "-t", "1", "-pix_fmt", "yuv420p", str(clip)], check=True)
    SIZE = clip.stat().st_size

    # ---- c. signature --------------------------------------------------------------
    print("c. signature")
    src = work / "DJI_0001.MP4"
    src.write_bytes(b"x" * 1000)
    clips = [{"local_path": str(src), "in_ms": 0, "out_ms": 5000}]
    cfg = {"transition": "none", "shuffle_between": True, "music_mood": "calm"}
    sig = lambda c=clips, g=cfg: rc.signature(c, g, "4k", "final", "30000/1001")  # noqa: E731
    base = sig()
    check("stable for identical inputs", base == sig())
    check("music-only change keeps the signature (cache is reused)",
          base == sig(g={**cfg, "music_mood": "upbeat", "music_volume": 0.7, "music_loop": False}))
    check("trim change -> new signature", base != sig(c=[{**clips[0], "out_ms": 4900}]))
    pool = rc._SHUFFLE_POOL
    rc._SHUFFLE_POOL = pool[:-1]
    changed = sig()
    off_a = sig(g={**cfg, "shuffle_between": False})
    rc._SHUFFLE_POOL = pool
    off_b = sig(g={**cfg, "shuffle_between": False})
    check("shuffle pool change -> new signature (shuffle on)", base != changed)
    check("shuffle pool ignored when shuffle is off", off_a == off_b)
    os.utime(src, (time.time(), time.time() - 3600))
    after_touch = sig()
    check("source mtime change -> new signature", after_touch != base)
    src.write_bytes(b"y" * 2000)
    check("source replaced at the same path -> new signature", sig() != after_touch)
    real_fp = rc.code_fingerprint
    rc.code_fingerprint = lambda: "other-code"
    other = sig()
    rc.code_fingerprint = real_fp
    check("signature depends on the code fingerprint", other != sig())

    # code fingerprint over a copy of the pipeline + fonts
    pdir, fdir = work / "pipeline", work / "fonts"
    shutil.copytree(ROOT / "pipeline", pdir, ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copytree(ROOT / "fonts", fdir)
    fp0 = rc._fingerprint_files(pdir, fdir)
    check("fingerprint matches the live one", fp0 == rc.code_fingerprint())
    (pdir / "_test_render_cache_persist.py").write_text("# changed test\n")
    (pdir / "__pycache__").mkdir(exist_ok=True)
    (pdir / "__pycache__" / "x.pyc").write_bytes(b"junk")
    check("test-file and __pycache__ changes ignored", rc._fingerprint_files(pdir, fdir) == fp0)
    with open(pdir / "zoom.py", "a") as f:
        f.write("\n# changed\n")
    fp1 = rc._fingerprint_files(pdir, fdir)
    check("pipeline source change -> new fingerprint", fp1 != fp0)
    font = next(p for p in fdir.iterdir() if p.is_file())
    font.write_bytes(font.read_bytes() + b"\0")
    check("font change -> new fingerprint", rc._fingerprint_files(pdir, fdir) != fp1)

    # ---- d. storage bounds -------------------------------------------------------
    print("d. storage")
    cdir = work / "render-cache"
    rc.configure(str(cdir))
    check("configured dir is used", rc.cache_dir() == cdir and cdir.is_dir())

    DISK = {"free0": 0}

    def fake_free(_d):  # a disk whose free space shrinks as the cache grows
        used = sum(p.stat().st_size for p in cdir.glob("*.mp4"))
        return DISK["free0"] - used

    def put(name, age_s):
        p = cdir / f"{name}.mp4"
        shutil.copy2(clip, p)
        t = time.time() - age_s
        os.utime(p, (t, t))
        return p

    def names():
        return sorted(p.stem for p in cdir.glob("*.mp4"))

    lim = dict(max_total=10 * SIZE, min_free=100 * SIZE, margin=SIZE, free_fn=fake_free)
    DISK["free0"] = 10 ** 12
    a, b, c = put("aaaa", 300), put("bbbb", 200), put("cccc", 100)
    # floor: room for exactly 4 entries + margin above the floor
    DISK["free0"] = 100 * SIZE + 4 * SIZE + SIZE
    r = rc.write(clip, "dddd", **lim)
    check("write fits without eviction", r == "written" and names() == ["aaaa", "bbbb", "cccc", "dddd"], (r, names()))
    check("floor held after the write", fake_free(cdir) >= lim["min_free"], fake_free(cdir))
    # a hit on the oldest makes it most recently used
    hit = rc.copy_hit(a, work / "hit.mp4")
    check("hit copies the picture", hit is not None and hit.stat().st_size == SIZE)
    r = rc.write(clip, "eeee", **lim)
    check("floor: least-recently-used evicted first (bbbb), the hit entry kept",
          r == "written" and names() == ["aaaa", "cccc", "dddd", "eeee"], (r, names()))
    check("floor never crossed", fake_free(cdir) >= lim["min_free"], fake_free(cdir))
    # cap
    DISK["free0"] = 10 ** 12
    r = rc.write(clip, "ffff", **{**lim, "max_total": 4 * SIZE})
    check("cap: store kept at the cap, oldest evicted", r == "written" and len(names()) == 4
          and "ffff" in names() and "cccc" not in names(), (r, names()))
    before = names()
    big = work / "big.mp4"
    shutil.copy2(clip, big)
    with open(big, "ab") as f:
        f.write(b"\0" * (20 * SIZE))
    r = rc.write(big, "gggg", **lim)
    check("too big for the cap: skipped, nothing evicted", r == "skip_cap" and names() == before, (r, names()))
    used = sum(p.stat().st_size for p in cdir.glob("*.mp4"))
    DISK["free0"] = lim["min_free"] - used  # disk already below the floor with the store counted
    r = rc.write(clip, "hhhh", **{**lim, "margin": 10 ** 9})
    check("cannot fit above the floor: skipped, nothing evicted", r == "skip_floor" and names() == before, (r, names()))
    DISK["free0"] = 10 ** 12
    r = rc.write(clip, "ffff", **lim)
    check("same signature again: kept, not replaced", r == "exists", r)
    # age + stale tmp
    old = put("oooo", 8 * 86400)
    stale = cdir / "zzzz.1-dead.tmp.mp4"
    shutil.copy2(clip, stale)
    os.utime(stale, (time.time() - 7 * 3600,) * 2)
    live = cdir / "yyyy.2-live.tmp.mp4"
    shutil.copy2(clip, live)
    rc.prune(free_fn=fake_free, max_total=lim["max_total"], min_free=lim["min_free"])
    check("prune drops entries unused for 7+ days", not old.exists())
    check("prune removes a dead writer's tmp, keeps a live one", not stale.exists() and live.exists())
    live.unlink()
    # two writers, one key, plus a reader during the writes
    for p in cdir.glob("*.mp4"):
        p.unlink()
    put("kkkk-reader", 10)
    results, reads = [], []

    def writer():
        results.append(rc.write(clip, "kkkk", **lim))

    def reader():
        reads.append(rc.copy_hit(cdir / "kkkk-reader.mp4", work / f"r{threading.get_ident()}.mp4"))

    threads = [threading.Thread(target=writer) for _ in range(2)] + [threading.Thread(target=reader)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    check("two writers: exactly one publishes, the other keeps its entry (never replaced)",
          sorted(results) == ["exists", "written"], results)
    check("two writers: published entry is valid", rc.is_valid(cdir / "kkkk.mp4"))
    check("two writers: no tmp left behind", not list(cdir.glob("*.tmp.mp4")))
    (cdir / "dmgd.mp4").write_bytes(b"not a video")
    check("damaged entry: rewritten, not left blocking", rc.write(clip, "dmgd", **lim) == "written"
          and rc.is_valid(cdir / "dmgd.mp4"))
    check("reader during the writes got its picture", reads and reads[0] is not None)

    # ---- e. failure is a miss, never an error -------------------------------------
    print("e. failures")
    rc.configure("/proc/rushcut-309-not-writable")
    p = rc.cache_path("abcd")
    check("unusable dir: lookup is a miss", rc.is_valid(p) is False)
    check("unusable dir: write returns error, does not raise", rc.write(clip, "abcd", **lim) == "error")
    check("unusable dir with the real free-space check: error, not skip_floor", rc.write(clip, "abcd") == "error")
    rc.configure(str(cdir))
    check("hit copy into a missing folder: None (export renders normally)",
          rc.copy_hit(cdir / "kkkk.mp4", work / "no" / "such" / "dir.mp4") is None)
    check("hit copy of a vanished entry: None", rc.copy_hit(cdir / "gone.mp4", work / "g.mp4") is None)
    rc.configure(None)
    check("missing manifest field: falls back without raising", isinstance(rc.cache_dir(), Path))
finally:
    shutil.rmtree(work, ignore_errors=True)

print("PASS" if not failed else f"FAIL: {failed}")
sys.exit(0 if not failed else 1)
