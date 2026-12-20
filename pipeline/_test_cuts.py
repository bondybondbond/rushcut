#!/usr/bin/env python3
"""#284 -- per-cut transition lengths and the segmented batch planner. Pure Python, no ffmpeg.

  python3 pipeline/_test_cuts.py

1. Every case in pipeline/fixtures/cut_cases.json (shared with the TypeScript self-test).
2. Random films: every element keeps min(1.5 s, half itself) un-faded (whole-frame tolerance).
3. Batch planner, 2,000 plans with short (down to 1 frame) elements on every batch-boundary
   position: 0 rejections (a rejection would send the render to the single-graph fallback).
Exit 0 = pass, 1 = fail.
"""
import json
import math
import random
import re
import sys
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from pipeline.transitions import (  # noqa: E402
    KEEP_OWN_S, XFADE_DUR, card_duration_s, plan_video_batches, resolve_cuts, xfade_offset,
)

NTSC = 30000 / 1001
FULL = math.floor(XFADE_DUR * NTSC + 0.5) / NTSC  # #295: a full cut in whole frames (45 = 1.5015 s)
BATCH = 4
failures: "list[str]" = []


def fps_of(raw: str) -> float:
    a, _, b = raw.partition("/")
    return float(a) / float(b or 1)


def check(label: str, cond: bool, detail: str = "") -> None:
    if not cond:
        failures.append(f"{label} {detail}")
        print(f"FAIL: {label} {detail}")


# 1. shared fixtures
cases = json.loads((ROOT / "pipeline" / "fixtures" / "cut_cases.json").read_text())["cases"]
for c in cases:
    fps = fps_of(c["fps"])

    def secs(v, fps=fps):
        return math.floor(XFADE_DUR * fps + 0.5) / fps if v == "full" else v / fps

    p = resolve_cuts(c["elements"], c["between"], c["open"], c["close"], fps)
    e = c["expect"]
    got = [p.open_s, *p.between_s, p.close_s]
    want = [secs(e["open"]), *[secs(v) for v in e["between"]], secs(e["close"])]
    check(c["name"], len(got) == len(want) and all(abs(g - w) < 1e-9 for g, w in zip(got, want)),
          f"got={[round(g, 4) for g in got]} want={[round(w, 4) for w in want]}")
print(f"fixtures: {len(cases)} cases")

# #295: every cut is whole frames, and every xfade offset is written by the one adapter
for fps_raw in ("30000/1001", "25", "60000/1001", "24000/1001", "50", "60"):
    fps = fps_of(fps_raw)
    q = resolve_cuts([6, 2.302, 6, 4.5, 1.0, 6], True, True, True, fps)
    check(f"cuts are whole frames at {fps_raw}",
          all(abs(v * fps - round(v * fps)) < 1e-9 for v in (q.open_s, *q.between_s, q.close_s)))
    for frame in (0, 1, 195, 240 * 45, 100000):
        written = float(xfade_offset(frame / fps, fps_raw)) * fps
        want = max(frame - 0.5, 0.0)
        check(f"offset of frame {frame} at {fps_raw} is half a frame early", abs(written - want) < 1e-3, str(written))
source = (ROOT / "pipeline" / "transitions.py").read_text(encoding="utf-8")
code = "\n".join(line for line in source.splitlines() if not line.lstrip().startswith("#"))
written_sites = re.findall(r"offset=\{[^}]*\}|offset=[0-9]", code)
check("every xfade offset is written through xfade_offset()",
      len(written_sites) >= 5 and all("xfade_offset(" in w for w in written_sites), str(written_sites))
others = [p.name for p in (ROOT / "pipeline").glob("*.py")
          if p.name != "transitions.py" and not p.name.startswith("_") and "xfade=transition=" in p.read_text(encoding="utf-8")]
check("no other module builds an xfade", not others, str(others))

# literal frame counts, so a wrong rounding rule shared by both languages cannot pass
for fps_raw, frames in (("24000/1001", 36), ("25", 38), ("30000/1001", 45), ("30", 45),
                        ("50", 75), ("60000/1001", 90), ("60", 90)):
    fps = fps_of(fps_raw)
    got = resolve_cuts([6, 6], True, False, False, fps).between_s[0] * fps
    check(f"full cut is {frames} frames at {fps_raw}", abs(got - frames) < 1e-9)

# card length derives from its own two cuts
p = resolve_cuts([None, 2.302, 6, None], True, False, False, NTSC)
check("card before a short clip", abs(card_duration_s(p, 0, True) - (1.5 + 17 / NTSC)) < 1e-9)
check("card after a long clip", abs(card_duration_s(p, 3, True) - (1.5 + FULL)) < 1e-9)
check("no between transition: card is 3 s", card_duration_s(None, 0, False) == 3.0)


# 2 + 3. random films
def random_film(rng: random.Random):
    n = rng.randint(5, 24)
    d = [rng.randint(int(4 * NTSC), int(12 * NTSC)) / NTSC for _ in range(n)]
    boundaries = list(range(BATCH - 1, n, BATCH - 1))
    return n, d, boundaries


rng = random.Random(284)
rejected: "list[str]" = []
plans = 0
positions: "set[int]" = set()
min_margin = float("inf")
while plans < 2000:
    n, d, boundaries = random_film(rng)
    # one boundary position per plan in rotation, plus random extra short elements anywhere
    target = boundaries[plans % len(boundaries)]
    d[target] = rng.randint(1, int(4.5 * NTSC)) / NTSC
    for b in boundaries:
        if rng.random() < 0.3:
            d[b] = rng.randint(1, 12) / NTSC
    for _ in range(rng.randint(0, 3)):
        d[rng.randrange(n)] = rng.randint(1, int(4.5 * NTSC)) / NTSC
    open_on, close_on = rng.random() < 0.5, rng.random() < 0.5
    cp = resolve_cuts(d, True, open_on, close_on, NTSC)
    for i, length in enumerate(d):
        faded = (cp.open_s if i == 0 else cp.between_s[i - 1]) + (cp.close_s if i == n - 1 else cp.between_s[i])
        own = length - faded
        need = min(KEEP_OWN_S, length / 2)
        check("element keeps its own time", own >= need - 1 / NTSC - 1e-9,
              f"len={length:.3f} own={own:.3f} need={need:.3f}")
        if length >= 4.5:
            sides = [cp.open_s if i == 0 else cp.between_s[i - 1], cp.close_s if i == n - 1 else cp.between_s[i]]
            for j, other in ((0, i - 1), (1, i + 1)):
                if 0 <= other < n and d[other] >= 4.5:
                    check("cut between two long elements is the full cut", sides[j] == FULL)
    plans += 1
    positions.add(target)
    try:
        batches, total = plan_video_batches(d, cp.between_s, batch_size=BATCH)
    except ValueError as exc:
        rejected.append(f"n={n} target={target} len={d[target]:.3f} {exc}")
        continue
    frames = [round((total if b["seg_end_local"] is None else b["seg_end_global"]) * NTSC)
              - round(b["seg_start_global"] * NTSC) for b in batches]
    check("every segment has frames", all(f > 0 for f in frames), str(frames))
    check("segments telescope to the film", sum(frames) == round(total * NTSC))
    for b in batches[1:]:
        check("batch cut is on a whole frame (#295)",
              abs(b["seg_start_global"] * NTSC - round(b["seg_start_global"] * NTSC)) < 1e-6)
        k = b["clip_indices"][0]
        start_k = sum(d[:k]) - sum(cp.between_s[:k])
        solo = d[k] - cp.between_s[k - 1] - (cp.between_s[k] if k < n - 1 else 0.0)
        min_margin = min(min_margin, solo)
        check("batch cut is inside the shared element's own time",
              start_k + cp.between_s[k - 1] - 1e-9 <= b["seg_start_global"] < start_k + cp.between_s[k - 1] + solo)

print(f"planner: {plans} plans, boundary positions covered {sorted(positions)}, rejected {len(rejected)}, "
      f"smallest own time at a batch cut {min_margin * NTSC:.1f} frame(s)")
for r in rejected[:10]:
    print("  REJECTED", r)
# 4. #344 straight-cut films: batches split exactly on the cuts, every element in one batch only
for n in range(5, 61):
    d = [rng.randint(1, int(12 * NTSC)) / NTSC for _ in range(n)]
    batches, total = plan_video_batches(d, [0.0] * (n - 1), batch_size=BATCH, split_on_cuts=True)
    check("straight cuts: each element once, in order",
          [k for b in batches for k in b["clip_indices"]] == list(range(n)), str(n))
    check("straight cuts: at most 4 elements open", all(len(b["clip_indices"]) <= BATCH for b in batches))
    check("straight cuts: nothing to skip at a batch start", all(b["seg_start_local"] == 0 for b in batches))
    frames = [round((total if b["seg_end_local"] is None else b["seg_end_global"]) * NTSC)
              - round(b["seg_start_global"] * NTSC) for b in batches]
    check("straight cuts: batch frames == its elements' frames",
          frames == [sum(round(x * NTSC) for x in b["local_durations"]) for b in batches], str(n))
try:
    plan_video_batches([5.0] * 6, [0.0, 1.5, 0.0, 0.0, 0.0], split_on_cuts=True)
    check("split_on_cuts refuses a film with a transition", False)
except ValueError:
    pass
print("straight-cut planner: films of 5..60 elements")
check("0 planner rejections", not rejected, str(len(rejected)))
print("PASS" if not failures else f"FAIL ({len(failures)})")
sys.exit(0 if not failures else 1)
