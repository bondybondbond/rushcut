"""
pipeline/render_cache.py -- DaVinci-style render cache (#19 / Batch V4.1, persistent since #309).

Caches the "clean merged intermediate": the fully rendered timeline
(video + transitions + zoom + cards + clean clip audio) BEFORE music and
loudnorm are applied. A re-render that changes only music/audio settings
re-applies that cheap layer on top of the cache instead of re-encoding the
whole timeline.

The cache is keyed by signature() over every input that affects the
intermediate (clip identity/trim/order/zoom/volume, transitions + the shuffle
pool, cards, resolution, fps) plus a fingerprint of the pipeline's own code and
bundled fonts. Music settings (mood/volume/custom track/fade/loop) are
deliberately NOT part of the signature -- they are the cheap layer applied on top.

#309: the store lives beside the DB (Rust passes `render_cache_dir` in the
manifest; run.py -> config -> configure()), so it survives a WSL restart. It
used to fall back to WSL /tmp because USERPROFILE is not forwarded into the WSL
spawn. Storage is bounded automatically: entry count, age, a total-size cap and
a free-space floor on the disk that holds it. Every cache failure is a miss or a
skipped write -- never a failed export.
"""

import functools
import hashlib
import json
import logging
import os
import shutil
import time
import uuid
from pathlib import Path

from .proxy import is_valid_proxy, win_to_wsl
from .transitions import _SHUFFLE_POOL

log = logging.getLogger(__name__)

# Bump for picture-affecting changes the code fingerprint cannot see (an ffmpeg
# upgrade, a changed system library). Pipeline source and bundled fonts are
# covered automatically by code_fingerprint() since #309.
_CACHE_VER = 11  # 11 = #309 persistent store + wider signature (10 = #286, 9 = #295, 8 = #291, 7 = #232, 6 = #284)

_PRUNE_KEEP = 20
_PRUNE_MAX_AGE_DAYS = 7
_MAX_TOTAL_BYTES = 10 * 1024 ** 3      # the store never holds more than this
_MIN_FREE_BYTES = 20 * 1024 ** 3       # never take the disk below this (owner floor)
_WRITE_MARGIN_BYTES = 512 * 1024 ** 2  # headroom for other writers during the copy
_STALE_TMP_SECS = 6 * 3600             # a .tmp older than this is a dead writer's leftover

_PIPELINE_DIR = Path(__file__).resolve().parent
_FONTS_DIR = _PIPELINE_DIR.parent / "fonts"

_configured_dir: "Path | None" = None


def configure(path: "str | None") -> None:
    """Point the cache at the manifest's render_cache_dir (#309). None -> legacy fallback."""
    global _configured_dir
    _configured_dir = Path(path) if path else None
    if _configured_dir is None:
        log.warning("[cache] render_cache_dir missing from manifest; using a fallback dir "
                    "(the cache will not survive a WSL restart)")


def cache_dir() -> Path:
    """The cache dir. Never raises: an unusable dir just makes every lookup a miss."""
    if _configured_dir is not None:
        d = _configured_dir
    else:
        userprofile = os.environ.get("USERPROFILE")
        if userprofile:
            d = Path(f"/mnt/c/Users/{Path(userprofile).name}/AppData/Roaming/rushcut/render-cache")
        else:
            d = Path("/tmp/rushcut-render-cache")
    try:
        d.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        log.warning("[cache] cannot create %s: %s", d, e)
    return d


def _fingerprint_files(pipeline_dir: Path, fonts_dir: Path) -> str:
    """Hash of the export code and bundled fonts: relative name + raw bytes, sorted.

    Test files (_test_*) and __pycache__ are excluded; any other change to a pipeline
    module or a font changes the signature, so an old picture is never reused after an
    export-code change (a hand-bumped _CACHE_VER had already been forgotten once).
    """
    h = hashlib.sha1()
    files = sorted(p for p in pipeline_dir.glob("*.py") if not p.name.startswith("_test_"))
    if fonts_dir.is_dir():
        files += sorted(p for p in fonts_dir.iterdir() if p.is_file())
    for p in files:
        h.update(f"{p.parent.name}/{p.name}".encode("utf-8") + b"\0")
        h.update(p.read_bytes() + b"\0")
    return h.hexdigest()[:16]


@functools.lru_cache(maxsize=None)
def code_fingerprint() -> str:
    try:
        return _fingerprint_files(_PIPELINE_DIR, _FONTS_DIR)
    except Exception as e:
        # Unknown code identity: a value that never matches, so the cache cannot serve a
        # picture from different code.
        log.warning("[cache] code fingerprint failed (%s); cache disabled for this render", e)
        return "unknown-" + uuid.uuid4().hex


def _source_identity(local_path: str):
    """(size, whole-second mtime) of the source clip, or None if it cannot be read.

    A different file copied to the same path (cameras reuse names like DJI_0001) must
    not reuse the old picture.
    """
    try:
        st = os.stat(win_to_wsl(local_path or ""))
        return [st.st_size, int(st.st_mtime)]
    except Exception:
        return None


def signature(clips, config, output_resolution, mode, target_fps_raw) -> str:
    """Stable hex signature of every input that affects the clean intermediate.

    MUST be called with the ORIGINAL manifest `clips` (absolute in_ms/out_ms),
    NEVER the B-0-mutated pipeline_clips -- hashing pretrim-relative offsets
    would drift the signature between otherwise-identical renders so the cache
    never hits.

    Music settings are intentionally excluded (the cheap layer). Encoder choice
    (use_amf) is also excluded: a cached intermediate is a valid video whatever
    encoder produced it, so a re-render with a different encoder can still reuse
    it.
    """
    def _num(v):
        # None stays None; numeric values round so 0/0.0 and float jitter hash stably.
        return None if v is None else round(float(v), 6)

    clip_sig = [
        {
            "path": (c.get("local_path") or "").lower(),
            "src": _source_identity(c.get("local_path") or ""),
            "in_ms": c.get("in_ms"),
            "out_ms": c.get("out_ms"),
            "zoom_mode": c.get("zoom_mode") or "none",
            "focal_x": _num(c.get("focal_x")),
            "focal_y": _num(c.get("focal_y")),
            "clip_volume": _num(c.get("clip_volume")),
        }
        for c in clips
    ]
    shuffle = bool(config.get("shuffle_between", False))
    payload = {
        "ver": _CACHE_VER,
        "code": code_fingerprint(),
        "mode": mode,
        "resolution": output_resolution,
        "fps": str(target_fps_raw),
        "transition": config.get("transition", "none"),
        "opening_transition": config.get("opening_transition", "none"),
        "closing_transition": config.get("closing_transition", "none"),
        "shuffle_between": shuffle,
        # The shuffle order is seeded from this signature (#83), so pool + signature fix
        # the sequence; the pool itself must be in the key (#286 removed a member).
        "shuffle_pool": list(_SHUFFLE_POOL) if shuffle else None,
        "silence_removal": bool(config.get("silence_removal", False)),
        "zoom": bool(config.get("zoom", False)),
        "cards": [
            {
                "text": (c.get("text") or "").strip(),
                "color": c.get("color", "#000000"),
                "subtitle": (c.get("subtitle") or "").strip(),
                "position": c.get("position", -1),
            }
            for c in config.get("cards", [])
            if (c.get("text") or "").strip()
        ],
        "clips": clip_sig,
    }
    blob = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()[:16]


def cache_path(sig: str) -> Path:
    return cache_dir() / f"{sig}.mp4"


def is_valid(path: Path) -> bool:
    """True if the cache file exists and is a complete MP4 (moov atom present).

    Path.exists() alone is insufficient -- a file killed mid-write has no moov
    atom and is unplayable, so delegate the real check to is_valid_proxy (the
    same ffprobe -show_format gate proxies use).
    """
    try:
        return path.exists() and is_valid_proxy(str(path))
    except Exception:
        return False


def _touch(path: Path) -> None:
    """Mark an entry as recently used (eviction is least-recently-used by mtime)."""
    try:
        os.utime(str(path), None)
    except Exception as e:
        log.info("[cache] touch skipped for %s (%s)", path.name, e)


def copy_hit(cache_file: Path, dst: Path) -> "Path | None":
    """Copy a cached picture into the job dir; None on any failure (the caller renders normally)."""
    try:
        shutil.copy2(str(cache_file), str(dst))
    except Exception as e:
        log.warning("[cache] hit copy failed for %s (%s); rendering normally", cache_file.name, e)
        try:
            if dst.exists():
                dst.unlink()
        except Exception:
            pass
        return None
    _touch(cache_file)
    return dst


def _free_bytes(d: Path) -> int:
    return shutil.disk_usage(str(d)).free


def _scan(d: Path, skip: "set[str]"):
    """(entries, tmp_bytes): entries = [(path, mtime, size)] of published *.mp4, oldest first.

    Removes stale .tmp leftovers of dead writers; live .tmp files count toward the store size.
    """
    entries, tmp_bytes = [], 0
    now = time.time()
    for p in d.glob("*.mp4"):
        try:
            st = p.stat()
        except Exception:
            continue
        if ".tmp." in p.name:
            if now - st.st_mtime > _STALE_TMP_SECS:
                _safe_unlink(p)
            else:
                tmp_bytes += st.st_size
            continue
        if p.name in skip:
            continue
        entries.append((p, st.st_mtime, st.st_size))
    entries.sort(key=lambda t: t[1])
    return entries, tmp_bytes


def _make_room(d: Path, need: int, skip: "set[str]", max_total: int, min_free: int,
               margin: int, free_fn) -> "str | None":
    """Evict least-recently-used entries until `need` bytes fit under the cap and above the
    floor. Returns None when it fits, else "skip_cap" / "skip_floor". Never raises."""
    try:
        entries, tmp_bytes = _scan(d, skip)
    except Exception as e:
        log.warning("[cache] scan failed (%s)", e)
        return "skip_floor"
    fixed_bytes = tmp_bytes  # bytes that stay: live .tmp files, skipped and undeletable entries
    for name in skip:
        try:
            fixed_bytes += (d / name).stat().st_size
        except Exception:
            pass
    # If emptying the whole store still could not make it fit, evict nothing.
    try:
        free0 = free_fn(d)
    except Exception as e:
        log.warning("[cache] free-space check failed (%s)", e)
        return "skip_floor"
    evictable = sum(s for _, _, s in entries)
    if need and fixed_bytes + need > max_total:
        return "skip_cap"
    if need and free0 + evictable - need - margin < min_free:
        return "skip_floor"
    while True:
        total = sum(s for _, _, s in entries) + fixed_bytes
        try:
            free = free_fn(d)
        except Exception as e:
            log.warning("[cache] free-space check failed (%s)", e)
            return "skip_floor"
        fits_cap = total + need <= max_total
        fits_floor = free - need - margin >= min_free
        if fits_cap and fits_floor:
            return None
        if not entries:
            return "skip_cap" if not fits_cap else "skip_floor"
        p, _, size = entries.pop(0)
        if _safe_unlink(p):
            log.info("[cache] evicted %s (%.1f MB) to make room", p.name, size / 1048576)
        else:
            fixed_bytes += size


def write(clean_output: Path, sig: str, *, max_total: int = _MAX_TOTAL_BYTES,
          min_free: int = _MIN_FREE_BYTES, margin: int = _WRITE_MARGIN_BYTES,
          free_fn=_free_bytes) -> str:
    """Publish the clean intermediate into the cache. Returns what happened:

    "written", "exists" (a valid entry for this signature is already there, e.g. the
    other app instance published it first), "skip_cap" / "skip_floor" (it cannot fit;
    logged), or "error". Never raises; the caller's export goes on either way.

    The .tmp is uniquely named per writer and lives INSIDE the cache dir, so two writers
    never collide and os.replace() stays within one filesystem (a move from WSL tmpfs to
    /mnt/c would raise Invalid cross-device link). An existing valid entry is never
    replaced.
    """
    tmp = None
    try:
        d = cache_dir()
        if not d.is_dir():
            log.warning("[cache] cache folder %s is not usable; not saving", d)
            return "error"
        dst = d / f"{sig}.mp4"
        if is_valid(dst):
            _touch(dst)
            log.info("[cache] %s already cached", dst.name)
            return "exists"
        if dst.exists():                      # damaged entry: remove it so it can be rewritten
            log.warning("[cache] %s is not a valid video; replacing it", dst.name)
            _safe_unlink(dst)
        size = clean_output.stat().st_size
        reason = _make_room(d, size, {dst.name}, max_total, min_free, margin, free_fn)
        if reason:
            log.warning("[cache] skip %s (%.1f MB): %s (cap %.1f GB, floor %.1f GB free)",
                        dst.name, size / 1048576, reason, max_total / 1024 ** 3, min_free / 1024 ** 3)
            return reason
        tmp = d / f"{sig}.{os.getpid()}-{uuid.uuid4().hex[:8]}.tmp.mp4"
        t0 = time.time()
        shutil.copy2(str(clean_output), str(tmp))
        # Publish without ever replacing: link() fails if another writer got there first.
        try:
            os.link(str(tmp), str(dst))
        except FileExistsError:               # another writer won the race: keep theirs
            _safe_unlink(tmp)
            return "exists"
        except OSError as e:                  # no hard links on this filesystem
            log.info("[cache] link unavailable (%s); publishing with replace", e)
            if dst.exists():
                _safe_unlink(tmp)
                return "exists"
            os.replace(str(tmp), str(dst))
        else:
            _safe_unlink(tmp)
        tmp = None
        if dst.stat().st_size != size:
            log.warning("[cache] %s size mismatch after publish; removing", dst.name)
            _safe_unlink(dst)
            return "error"
        _touch(dst)  # copy2 kept the render's mtime; "last used" is now
        log.info("[cache] wrote %s (%.1f MB) in %.1fs", dst.name, size / 1048576, time.time() - t0)
    except Exception as e:
        log.warning("[cache] write failed for %s: %s", sig, e)
        if tmp is not None:
            _safe_unlink(tmp)
        return "error"
    prune(skip=dst.name, max_total=max_total, min_free=min_free, free_fn=free_fn)
    return "written"


def prune(keep: int = _PRUNE_KEEP, max_age_days: int = _PRUNE_MAX_AGE_DAYS,
          skip: "str | None" = None, max_total: int = _MAX_TOTAL_BYTES,
          min_free: int = _MIN_FREE_BYTES, free_fn=_free_bytes) -> None:
    """Bound the cache dir. Runs after every write. Never raises.

    Deletes entries not used for max_age_days, then keeps at most `keep` (least recently
    used go first), then evicts until the store is under the cap and the disk above the
    floor. Never deletes the just-written `skip` file; a delete that fails (file held
    open elsewhere) is skipped and retried next time.
    """
    try:
        d = cache_dir()
        entries, _ = _scan(d, {skip} if skip else set())
    except Exception:
        return
    cutoff = time.time() - max_age_days * 86400
    survivors = []
    for p, mtime, size in entries:
        if mtime < cutoff:
            _safe_unlink(p)
        else:
            survivors.append((p, mtime, size))
    while len(survivors) > keep:
        p, _, _ = survivors.pop(0)
        _safe_unlink(p)
    _make_room(d, 0, {skip} if skip else set(), max_total, min_free, 0, free_fn)


def _safe_unlink(p: Path) -> bool:
    try:
        p.unlink()
        log.info("[cache] pruned %s", p.name)
        return True
    except FileNotFoundError:
        return True
    except Exception as e:
        log.info("[cache] prune skip %s (%s)", p.name, e)
        return False
