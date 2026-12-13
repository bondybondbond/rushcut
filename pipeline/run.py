#!/usr/bin/env python3
"""
pipeline/run.py -- CLI entry point invoked by Rust via:
  wsl -d Ubuntu-24.04 -u root -- python3 /mnt/c/apps/rushcut/pipeline/run.py \
      --job-id <uuid> --manifest-path <wsl_path>

Manifest JSON (written to %TEMP%\rushcut\<job_id>.json by Rust, passed as WSL path):
  {
    "job_id": "...",
    "clips": [{"id":..., "filename":..., "local_path":"C:\\...", "duration_ms":...,
               "width":..., "height":..., "has_audio":...}],
    "settings": {"music_mood":"cinematic","cards":[],"zoom":true},
    "output_path": "C:\\clips\\processed\\<job_id>.mp4"
  }

Protocol (stdout, line-by-line):
  PROGRESS:<0-100>
  STAGE:<human-readable stage name>[::<step>/<total>]  -- #142: optional trailing
    "::N/M" for the "Step N of M" indicator, present only when the stage belongs
    to a known major stage (normalise/trim/zoom/cards/render/audio).
    #191: the text may be "primary | detail"; the UI shows primary and puts detail behind
    a click-to-expand toggle. Never put " | " or "::" inside either part.
  ANALYSIS:clips_used=N,clips_total=M,clips_excluded=X
  DONE:<wsl_path_to_output>
  ERROR:<message>
"""
import argparse
import datetime
import json
import logging
import os
import shutil
import sys
from pathlib import Path

logging.basicConfig(level=logging.INFO, format="[%(levelname)s] %(message)s")


def win_to_wsl(path: str) -> str:
    """Convert a Windows path to a WSL2 /mnt/... path.

    e.g.  C:\\clips\\foo.mp4  ->  /mnt/c/clips/foo.mp4
    """
    p = path.replace("\\", "/")
    if len(p) >= 2 and p[1] == ":":
        drive = p[0].lower()
        rest = p[2:].lstrip("/")
        return f"/mnt/{drive}/{rest}"
    return p


def _write_timing_row(manifest: dict, manifest_path: Path, record: dict) -> Path:
    """#289: append ONE timing row to the durable log named by manifest["timing_log_path"]
    (beside the DB). A manifest without the field (hand-built harness, self-test) falls back to
    beside the manifest, with a visible warning. The row goes out as one os.write of a full
    line on an O_APPEND fd so concurrent writers do not interleave; readers still skip
    malformed lines. Raises on failure: the caller catches it and only warns (a timing-log
    problem never fails a render)."""
    raw = manifest.get("timing_log_path")
    if raw:
        timing_log = Path(raw)
    else:
        timing_log = Path(manifest_path).parent / "render-timing-log.jsonl"
        logging.warning("[run.py] timing_log_path missing, writing beside manifest")
    timing_log.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(record) + "\n").encode("utf-8")
    fd = os.open(str(timing_log), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        view = memoryview(data)
        while len(view):
            n = os.write(fd, view)
            view = view[n:]
    finally:
        os.close(fd)
    return timing_log


def _safe_write_timing_row(manifest: dict, manifest_path: Path, record: dict):
    """Never raises: a timing-log failure only warns."""
    try:
        return _write_timing_row(manifest, manifest_path, record)
    except Exception as log_err:
        logging.warning("[run.py] timing log write failed: %s", log_err)
        return None


def on_progress(pct: int) -> None:
    print(f"PROGRESS:{pct}", flush=True)


def on_stage(stage: str, step: int = None, total: int = None) -> None:
    # #142: "Step N of M" indicator. Backward-compatible format -- old plain
    # "STAGE:<text>" when step/total aren't both known for this call.
    if step is not None and total is not None:
        print(f"STAGE:{stage}::{step}/{total}", flush=True)
    else:
        print(f"STAGE:{stage}", flush=True)


_analysis_buf: list = []

def on_analysis(data: str) -> None:
    _analysis_buf.append(data)
    print(f"ANALYSIS:{data}", flush=True)


_DISK_FULL_FLOOR_BYTES = 64 * 1024 * 1024


def is_disk_full_error(e: BaseException, out_dir, free_fn=None) -> bool:
    """#293 backstop: did this failure come from a full disk?

    True when the error text says so, errno is 28, or the output drive is left with almost
    nothing (ffmpeg's own stderr note may itself have failed to write onto a full drive, so
    the text alone can be empty). Never raises.
    """
    try:
        if "No space left on device" in str(e) or getattr(e, "errno", None) == 28:
            return True
        free = (free_fn or (lambda p: shutil.disk_usage(str(p)).free))(out_dir)
        return free < _DISK_FULL_FLOOR_BYTES
    except Exception:
        return False


def cleanup_job_scratch(job_id: str, ntfs_tmp_base: str) -> None:
    """#287: remove this job's scratch on EVERY exit path (done, failed, cancelled).

    /tmp/<job_id> is on the WSL root ext4 disk (NOT tmpfs), so every leaked byte
    grows ext4.vhdx permanently. Also removes the NTFS work dir (render.mp4 +
    u1g_seg_*), resolved via the SAME function render.py uses (#86). Best-effort:
    a cleanup error must never mask the real result.
    """
    for p in _scratch_paths(job_id, ntfs_tmp_base):
        try:
            shutil.rmtree(p, ignore_errors=True)
        except Exception:
            pass


def _scratch_paths(job_id: str, ntfs_tmp_base: str) -> list:
    """The two per-job scratch dirs, or [] for an id that is not a plain name."""
    job_id = str(job_id)
    # Guard: only ever a plain job-id name (never empty, never a path).
    if not job_id or "/" in job_id or "\\" in job_id or job_id in (".", ".."):
        return []
    paths = [f"/tmp/{job_id}"]
    try:
        sys.path.insert(0, str(Path(__file__).parent.parent))
        from pipeline.render import _resolve_render_work_dir
        paths.append(str(_resolve_render_work_dir(job_id, ntfs_tmp_base)))
    except Exception:
        pass
    return paths


def _install_sigterm_handler(job_id: str, ntfs_tmp_base: str) -> None:
    # #287: cancel_render_cmd sends SIGTERM to the process group (the ffmpeg children get it
    # too). Default SIGTERM kills Python without running `finally`, leaking /tmp/<job_id>.
    # Do NOT unwind via SystemExit: ThreadPoolExecutor.__exit__ would wait for the queued
    # clips, and their ffmpeg children (started after the signal) would run on as orphans.
    # Instead hand the removal to a detached `rm -rf` (own session, survives us) and exit
    # at once: no new child can be spawned.
    import signal
    import subprocess

    def _term(signum, frame):
        paths = _scratch_paths(job_id, ntfs_tmp_base)
        if paths:
            try:
                subprocess.Popen(["rm", "-rf", "--", *paths], start_new_session=True,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                pass
        os._exit(128 + signum)

    try:
        signal.signal(signal.SIGTERM, _term)
    except (ValueError, OSError):
        pass


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--manifest-path", required=True, help="WSL path to manifest JSON")
    args = parser.parse_args()

    manifest_path = Path(args.manifest_path)
    if not manifest_path.exists():
        print(f"ERROR:Manifest not found: {manifest_path}", flush=True)
        sys.exit(1)

    manifest = json.loads(manifest_path.read_text())
    job_id = manifest["job_id"]

    # Per-job log (safe with concurrent runs) + symlink as pipeline-latest.log.
    # manifest_path's parent is always %TEMP%\rushcut (Rust writes the manifest
    # there) -- an NTFS path with zero username/env dependency, same pattern as
    # ntfs_tmp_base below (#86). Also exported for utils.py's ffmpeg_run(),
    # which has no direct access to manifest_path.
    _log_dir = manifest_path.parent
    _log_dir.mkdir(parents=True, exist_ok=True)
    os.environ["RUSHCUT_LOG_DIR"] = str(_log_dir)
    _fmt = logging.Formatter("[%(levelname)s] %(message)s")
    _job_log = logging.FileHandler(_log_dir / f"pipeline-{job_id}.log", mode="w")
    _job_log.setFormatter(_fmt)
    logging.getLogger().addHandler(_job_log)
    # Overwrite pipeline-latest.log to point at this job (best-effort).
    try:
        latest = _log_dir / "pipeline-latest.log"
        latest.unlink(missing_ok=True)
        latest.symlink_to(f"pipeline-{job_id}.log")
    except OSError:
        _latest_fh = logging.FileHandler(_log_dir / "pipeline-latest.log", mode="w")
        _latest_fh.setFormatter(_fmt)
        logging.getLogger().addHandler(_latest_fh)

    # U4g (cancel): become our own process-group leader so cancel_render_cmd can
    # SIGTERM the whole tree (this Python + every ffmpeg child) with kill -15 -<pgid>.
    # Then write our Linux PID to <job_id>.pid so Rust can find it -- child.id() on
    # the Rust side is the wsl.exe Windows PID, NOT this process. Both best-effort:
    # the stdout pipe (PROGRESS/STAGE/DONE) is fd-based and unaffected by setpgrp.
    try:
        os.setpgrp()
        (_log_dir / f"{job_id}.pid").write_text(str(os.getpid()))
    except OSError as e:
        logging.warning("U4g: setpgrp/pid-file failed (cancel may fall back to pkill): %s", e)

    clips = manifest["clips"]
    settings = manifest.get("settings", {})
    output_path_win = manifest.get("output_path", f"C:\\clips\\processed\\{job_id}.mp4")

    # #86: NTFS-backed scratch base for Windows ffmpeg.exe (AMF) output targets.
    # manifest_path is always /mnt/c/Users/<user>/AppData/Local/Temp/rushcut/<id>.json
    # (Rust writes it to %TEMP%\rushcut), so its parent is a guaranteed NTFS /mnt/c path
    # that already exists. USERPROFILE is NOT inherited into the WSL env from the bare
    # `wsl -- python3` spawn, so the old env-based resolution silently fell back to /tmp
    # -> \\wsl.localhost UNC -> AMF "Permission denied" on every segment output write.
    # TODO: replace with user-configurable render scratch-disk setting (see #XX). This
    # is scratch only -- final exports still land in C:\clips\processed (output_path).
    ntfs_tmp_base = str(manifest_path.parent)
    _install_sigterm_handler(job_id, ntfs_tmp_base)

    # Build job dict with nested config matching render.py expectations
    job = {
        "id": job_id,
        "mode": manifest.get("mode", "final"),
        "config": {
            "music_mood": settings.get("music_mood", "none"),
            "zoom": settings.get("zoom", False),
            "transition": settings.get("transition", "none"),          # M2: between-clips type
            "opening_transition": settings.get("opening_transition", "none"),
            "closing_transition": settings.get("closing_transition", "none"),
            "shuffle_between": settings.get("shuffle_between", False),
            "silence_removal": settings.get("silence_removal", False),
            # #148: positioned card list replaces the old flat intro/outro fields --
            # each entry is {text, color, subtitle?, position}, position is plain
            # list-order (0 = start, N = after clip N-1, -1 = end sentinel).
            "cards": settings.get("cards", []),
            # music_volume is a preset string ("subtle"/"balanced"/"prominent").
            # Legacy numeric values (e.g. 40 from old saved projects) fall back to "balanced" (0.4).
            "music_volume": {"subtle": 0.2, "balanced": 0.4, "prominent": 0.7}.get(
                settings.get("music_volume", "balanced"), 0.4
            ),
            "max_clips": settings.get("max_clips", 20),
            "target_clip_dur": settings.get("target_clip_dur", 5.0),
            "output_resolution": settings.get("output_resolution", "1080p"),
            "custom_music_path": win_to_wsl(settings["custom_music_path"])
                if settings.get("custom_music_path") else None,
            # music_fade_out_s: seconds for music fade-out (0 = no fade, from UI chips none/2s/5s).
            "music_fade_out_s": {"none": 0.0, "2s": 2.0, "5s": 5.0}.get(
                settings.get("music_fade_out", "2s"), 2.0
            ),
            # U6: music_loop -> when track is shorter than film, ON tiles it to fill (default),
            # OFF plays the track once and leaves the rest of the film without music.
            "music_loop": bool(settings.get("music_loop", True)),
            # Batch Q: Windows ffmpeg.exe path for h264_amf GPU encode (Step 5).
            # Resolved in Rust via where.exe; "" means fallback to libx264.
            "win_ffmpeg_path": manifest.get("win_ffmpeg_path", ""),
            # use_amf: True when UI "Fast render" toggle is on (or RUSHCUT_USE_AMF env set).
            "use_amf": bool(settings.get("use_amf", False)),
            # #110: use_hevc_amf -- injected by Rust start_job from its own process
            # env (RUSHCUT_USE_HEVC_AMF), not forwarded from the WSL/Linux env (WSL
            # spawn passes no env vars -- same class of gap as #86's USERPROFILE bug).
            "use_hevc_amf": bool(settings.get("use_hevc_amf", False)),
            # #120: force_normalise -- debug-only diagnostic lever, injected by Rust
            # start_job from its own process env (RUSHCUT_FORCE_NORMALISE), never
            # read directly from os.environ here (WSL spawn forwards no env vars --
            # same class of gap as use_hevc_amf above). Never exposed in UI.
            "force_normalise": bool(settings.get("force_normalise", False)),
            # #86: NTFS scratch base so AMF (Windows ffmpeg.exe) output targets are
            # real /mnt/c paths, not /tmp -> \\wsl.localhost UNC (Permission denied).
            "ntfs_tmp_base": ntfs_tmp_base,
            # #309: persistent render-cache dir beside the DB (Rust-resolved WSL path,
            # RUSHCUT_DATA_DIR-aware). None -> render_cache falls back to /tmp with a warning.
            "render_cache_dir": manifest.get("render_cache_dir") or None,
        },
    }

    print(
        f"[run.py] transition={job['config']['transition']} "
        f"shuffle={job['config']['shuffle_between']} "
        f"opening={job['config']['opening_transition']} "
        f"closing={job['config']['closing_transition']}",
        flush=True,
    )

    # Resolve WSL2 paths from local_path (stored as Windows paths in DB)
    clip_paths = [Path(win_to_wsl(c["local_path"])) for c in clips]

    # Enrich clip dicts with WSL proxy path so render.py can use proxies as normalise skip.
    # proxy_path is a Windows path (or null) — convert to WSL for Python pipeline use.
    for c in clips:
        c["proxy_path_wsl"] = win_to_wsl(c["proxy_path"]) if c.get("proxy_path") else None

    # Ensure output directory exists
    output_wsl = Path(win_to_wsl(output_path_win))
    output_wsl.parent.mkdir(parents=True, exist_ok=True)

    try:
        sys.path.insert(0, str(Path(__file__).parent.parent))
        from pipeline.render import run_pipeline, _resolve_render_work_dir, AMF_FALLBACK_BATCHES

        tmp_output = run_pipeline(job, clips, clip_paths, on_progress=on_progress, on_stage=on_stage, on_analysis=on_analysis)

        shutil.copy2(str(tmp_output), str(output_wsl))
        # #287: scratch cleanup now runs in the `finally` below (success, failure AND cancel).

        # Timing log — skip for draft/preview runs to avoid polluting benchmark data
        if manifest.get("mode", "final") != "draft":
            try:
                _a = {}
                if _analysis_buf:
                    for kv in _analysis_buf[0].split(","):
                        if "=" in kv:
                            k, v = kv.split("=", 1)
                            _a[k.strip()] = v.strip()

                output_mb = output_wsl.stat().st_size / (1024 * 1024) if output_wsl.exists() else 0

                record = {
                    "ts":              datetime.datetime.utcnow().isoformat() + "Z",
                    "instance":        manifest.get("instance", "unknown"),
                    "clips_used":      int(_a.get("clips_used", 0)),
                    "clips_total":     int(_a.get("clips_total", 0)),
                    "film_s":          float(_a.get("output_duration_s", 0)),
                    "raw_s":           float(_a.get("raw_duration_s", 0)),
                    "resolution":      settings.get("output_resolution", "1080p"),
                    "has_4k_source":   bool(int(_a.get("has_4k", 0))),
                    "proxy_used":      int(_a.get("proxy_used", 0)),
                    "proxy_skipped":   int(_a.get("proxy_skipped", 0)),
                    "transition":      settings.get("transition", "none"),
                    "music":           settings.get("music_mood", "none"),
                    "zoom":            bool(settings.get("zoom", False)),
                    "volume_custom":   bool(int(_a.get("volume_custom", 0))),
                    "t_normalise_s":   float(_a.get("normalise_s", 0)),
                    "t_trim_s":        float(_a.get("trim_s", 0)),
                    "t_zoom_s":        float(_a.get("zoom_s", 0)),
                    "t_render_s":      float(_a.get("render_s", 0)),
                    "t_music_s":       float(_a.get("music_s", 0)),
                    "t_loudnorm_s":    float(_a.get("loudnorm_s", 0)),
                    "t_total_s":       float(_a.get("total_s", 0)),
                    "output_mb":       round(output_mb, 1),
                    "encoder":         _a.get("encoder", "libx264"),
                    # #282: encoder = requested family; these say whether it held.
                    "amf_fallback":    int(_a.get("amf_fallback", 0)),
                    "amf_fallback_batches": int(AMF_FALLBACK_BATCHES[0]),
                    "opening_transition_on": bool(int(_a.get("opening_transition_on", 0))),
                    "closing_transition_on": bool(int(_a.get("closing_transition_on", 0))),
                    "t_boundary_reencode_s": float(_a.get("boundary_reencode_s", 0)),
                }
                _safe_write_timing_row(manifest, manifest_path, record)
            except Exception as log_err:
                logging.warning("[run.py] timing log write failed: %s", log_err)

        print(f"DONE:{output_wsl}", flush=True)
    except Exception as e:
        # #293 backstop: the disk filled mid-export. Say so plainly; no figures, because the
        # pre-export estimate is not what failed here. The full error stays in the job log.
        if is_disk_full_error(e, output_wsl.parent):
            logging.error("[run.py] disk full: %s", e)
            print("ERROR:The drive ran out of space during the export. Free up some space, then try again.", flush=True)
        else:
            print(f"ERROR:{e}", flush=True)
        sys.exit(1)
    finally:
        cleanup_job_scratch(job_id, ntfs_tmp_base)


if __name__ == "__main__":
    main()
