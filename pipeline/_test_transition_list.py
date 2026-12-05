#!/usr/bin/env python3
"""The app's transition list and the pipeline's must agree (#286). No FFmpeg, no render.

    python3 pipeline/_test_transition_list.py

Checks: Barn door (squeezev) cannot be rendered; every remaining transition maps to the same
FFmpeg effect as before; the app's Shuffle pool, passed through the pipeline map, is exactly
the export pool; Shuffle is repeatable and uses every pool member; the render cache version
moved, so a film cached with the old pool is never reused.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from pipeline import render_cache  # noqa: E402
from pipeline.transitions import _SHUFFLE_POOL, _TRANSITION_MAP, resolve_cut_names  # noqa: E402

failed = []


def check(name: str, cond: bool, detail: object = "") -> None:
    print(f"  {'ok  ' if cond else 'FAIL'}- {name}" + ("" if cond or detail == "" else f" :: {detail}"))
    if not cond:
        failed.append(name)


def ts_list(path: str, name: str) -> "list[str]":
    text = (ROOT / path).read_text(encoding="utf-8")
    m = re.search(rf"\b{name}\b[^=\n]*=\s*\[([^\]]*)\]", text)
    assert m, f"{name} not found in {path}"
    return re.findall(r'"([a-z_]+)"', m.group(1))


valid = ts_list("src/utils/buildJobConfig.ts", "VALID_TRANSITIONS")
app_pool = ts_list("src/pages/Arrange.tsx", "SHUFFLE_POOL")

EXPECTED = {"crossfade": "fade", "dip_to_black": "fadeblack", "wipe": "wipeleft",
            "wipe_down": "wipedown", "band_wipe": "hrslice"}
check("pipeline map is the map without barn_door or zoom", _TRANSITION_MAP == EXPECTED, _TRANSITION_MAP)
check("export shuffle pool is the old pool without squeezev",
      _SHUFFLE_POOL == ["fade", "fadeblack", "wipeleft", "wipedown", "hrslice"], _SHUFFLE_POOL)
check("app list = none + pipeline map", sorted(valid) == sorted(["none", *_TRANSITION_MAP]), valid)
check("app shuffle pool, mapped, equals the export pool",
      {_TRANSITION_MAP.get(v) for v in app_pool} == set(_SHUFFLE_POOL), app_pool)
check("a zoom job renders as crossfade (#299)",
      resolve_cut_names(5, "zoom", False, "s") == ["fade"] * 4)
check("a barn_door job renders as crossfade",
      resolve_cut_names(5, "barn_door", False, "s") == ["fade"] * 4)
for name, xfade in EXPECTED.items():
    check(f"{name} -> {xfade}", resolve_cut_names(3, name, False, "s") == [xfade] * 2)

seen: "set[str]" = set()
repeatable = True
for i in range(500):
    a = resolve_cut_names(20, "none", True, f"seed{i}")
    repeatable = repeatable and a == resolve_cut_names(20, "none", True, f"seed{i}")
    seen.update(a)
check("shuffle never picks squeezev over 9500 cuts", "squeezev" not in seen, seen)
check("shuffle uses all five remaining effects", seen == set(_SHUFFLE_POOL), seen)
check("shuffle is repeatable for the same seed", repeatable)

args = ([{"local_path": "C:/a.mp4", "in_ms": 0, "out_ms": 5000}],
        {"transition": "none", "shuffle_between": True}, "4k", "final", "30000/1001")
now = render_cache.signature(*args)
current = render_cache._CACHE_VER
render_cache._CACHE_VER = 9
old = render_cache.signature(*args)
render_cache._CACHE_VER = current
check("cache version is 10 or later", current >= 10, current)
check("a version 9 cache entry cannot be hit", now != old, (now, old))

print("PASS" if not failed else f"FAIL: {failed}")
sys.exit(0 if not failed else 1)
