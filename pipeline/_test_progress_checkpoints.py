"""Standalone test for _compute_checkpoints (#294). No WSL render needed.

Run: wsl -d Ubuntu-24.04 -u root -- python3 /mnt/c/apps/rushcut/pipeline/_test_progress_checkpoints.py
"""
import itertools
import sys
sys.path.insert(0, "/mnt/c/apps/rushcut")

from pipeline.render import _compute_checkpoints, STAGE_WEIGHTS

ORDER = ("normalise", "trim", "zoom", "cards", "render", "audio")
failures = []


def check(label, cond):
    if not cond:
        failures.append(label)
        print(f"FAIL: {label}")


for combo in itertools.product([False, True], repeat=4):
    cp = _compute_checkpoints(*combo)
    name = str(combo)
    vals = [cp[s] for s in ORDER]
    check(f"{name} ends at 98", cp["audio"] == 98)
    check(f"{name} never goes down", all(a <= b for a, b in zip(vals, vals[1:])))
    check(f"{name} render ends before audio", cp["render"] < cp["audio"])
    # A skipped stage adds zero progress: its checkpoint equals the previous one.
    prev = 0
    for stage, active in zip(ORDER[:4], combo):
        if not active:
            check(f"{name} skipped {stage} adds 0", cp[stage] == prev)
        prev = cp[stage]

# Each active stage's share must match its weight within rounding (+-1 point).
cp = _compute_checkpoints(True, True, True, True)
total = sum(STAGE_WEIGHTS.values())
prev = 0
for s in ORDER:
    share = cp[s] - prev
    check(f"all-active {s} share ~ weight", abs(share - STAGE_WEIGHTS[s] / total * 98) <= 1.01)
    prev = cp[s]

print(f"{'FAILED' if failures else 'PASSED'}: {len(failures)} failure(s)")
sys.exit(1 if failures else 0)
