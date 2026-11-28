#!/usr/bin/env python3
"""#232 -- trimming: a stream-copied window file, cut in the final encode.

Synthetic 29.97 fps sources (keyframe every 1 s / ~8.3 s / B-frames / no audio). For every
cut: the window, read the way the render reads it (input args + the graph's first filters),
must give exactly ceil(duration x fps) frames (fewer only at the source's end), byte-identical
to an exact-seek decode of the source; its audio must be the clip's length, starting with the
first picture (within 1 ms). Sources whose rate differs from the film's only by rounding
(30 vs 29.97, 24 vs 23.976) must still give exactly the planned number of film frames.

Run from WSL:
  python3 pipeline/_test_window_trim.py --work-dir <scratch> [--old <previous checkout>]
                                        [--read-ffmpeg <ffmpeg.exe to read the windows with>]
--old <dir holding a previous pipeline/> also requires the filter graphs of films with no
window input to be identical to that checkout's.
"""
import argparse
import array
import importlib
import math
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from pipeline import render, transitions  # noqa: E402
from pipeline.trim import Window, trim_window, window_input_args  # noqa: E402

FPS = 30000 / 1001
FR = 1001 / 30000
FAILS: list = []


def check(ok, label):
    if not ok:
        FAILS.append(label)
        print("FAIL", label)


def sh(cmd):
    r = subprocess.run(cmd, capture_output=True)
    if r.returncode:
        raise RuntimeError(f"{cmd[:6]}... exit {r.returncode}: {r.stderr[-400:]!r}")
    return r.stdout


def make_source(path: Path, extra: list, audio: bool = True, audio_s: int = 20) -> Path:
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30000/1001:d=20"]
    if audio:
        cmd += ["-f", "lavfi", "-i", f"anoisesrc=r=48000:d={audio_s}:a=0.3:seed=7", "-c:a", "aac", "-b:a", "192k", "-ac", "2"]
    cmd += ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast"] + extra + [str(path)]
    sh(cmd)
    return path


def frame_md5(ffmpeg, args, extra=()):
    out = sh([ffmpeg, "-v", "error", "-nostdin"] + args + ["-map", "0:v:0"] + list(extra) + ["-f", "framemd5", "-"])
    return [l.split(",")[-1].strip() for l in out.decode().splitlines() if l and not l.startswith("#")]


def pcm(args):
    out = sh(["ffmpeg", "-v", "error", "-nostdin"] + args + ["-vn", "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"])
    a = array.array("h")
    a.frombytes(out[: len(out) // 2 * 2])
    return a


def best_lag(truth, got, span=300, n=4096):
    mid = len(truth) // 3
    seg = truth[mid: mid + n]
    scores = []
    for lag in range(-span, span + 1):
        b = mid + lag
        if 0 <= b and b + len(seg) <= len(got):
            scores.append((sum(x * y for x, y in zip(seg, got[b: b + len(seg)])), lag))
    return max(scores)[1]


def graph_filters(w: Window, fps_raw: str) -> str:
    """The first video filters the render puts on this input."""
    item = render.ClipItem(path=Path("w.mp4"), volume=1.0, zoom_vf=None, window=w)
    return render.item_prefixes([item], fps_raw)[0]


def win_path(path: str) -> str:
    return subprocess.run(["wslpath", "-w", path], capture_output=True, text=True, check=True).stdout.strip()


def test_cuts(work: Path, read_ffmpeg: str):
    sources = {
        "gop1s": make_source(work / "gop1s.mp4", ["-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-bf", "0"]),
        "gop8s": make_source(work / "gop8s.mp4", ["-g", "250", "-keyint_min", "250", "-sc_threshold", "0", "-bf", "0"]),
        "bframes": make_source(work / "bframes.mp4", ["-g", "60", "-bf", "3"]),
        "silent": make_source(work / "silent.mp4", ["-g", "30", "-bf", "0"], audio=False),
        # audio runs 2 s past the end of the video: the end-of-source clamp must go by the video
        "longaudio": make_source(work / "longaudio.mp4", ["-g", "30", "-bf", "0"], audio_s=22),
    }
    total = 599  # frames testsrc2 emits for 20 s at 30000/1001
    cuts = [("start", 0.0, 3.0), ("on-keyframe", 240 * FR, 2.0), ("short", 9.2, 0.7),
            ("to-end", 20.0 - 3.3, 3.3), ("mid", 12.345, 4.0), ("tiny", 7.0, 0.05),
            # on-frame-ms: exactly on frame 330, an ordinary (non-keyframe) frame in the long-GOP and
            # B-frame sources. on-frame: the 4-decimal rounding puts it just past frame 337.
            ("on-frame-ms", 11.011, 1.5), ("on-frame", 337 * FR, 1.5)]
    cuts += [(f"frac{f}", (301 + f) * FR, 1.5) for f in (0.1, 0.25, 0.49, 0.51, 0.75, 0.9)]
    runs = 0
    for sname, src in sources.items():
        for cname, start, dur in cuts:
            label = f"{sname}/{cname}"
            out = work / f"win_{sname}_{cname}.mp4"
            w = trim_window(src, start, start + dur, out, FPS)
            ins = f"{float(f'{start:.4f}'):.4f}"
            wanted = math.ceil(float(f"{(start + dur) - start:.4f}") * FPS - 1e-6)
            ref = frame_md5("ffmpeg", ["-ss", ins, "-i", str(src)], ["-frames:v", str(wanted)])
            path = win_path(str(out)) if read_ffmpeg.endswith(".exe") else str(out)
            got = frame_md5(read_ffmpeg, window_input_args(path, w),
                            ["-vf", graph_filters(w, "30000/1001"), "-r", "30000/1001"])
            check(got == ref, f"{label}: frames got={len(got)} expected={len(ref)} first_same={got[:1] == ref[:1]}")
            check(w.frames == len(ref), f"{label}: window.frames={w.frames} source gives {len(ref)}")
            check(abs(w.dur_s - w.frames / FPS) < 1e-9, f"{label}: dur_s {w.dur_s} != frames/fps")
            if cname != "to-end":
                check(w.frames == wanted, f"{label}: {w.frames} frames, wanted {wanted}")
            a = pcm(window_input_args(str(out), w))
            expect = round(w.dur_s * 48000)
            # A source whose sound stops before its last frame cannot give more than it holds (the
            # render pads it); there the window must hold all of it, to within one AAC frame.
            first_t = math.ceil(float(ins) * FPS - 1e-4) / FPS
            held = expect if sname == "silent" else len(pcm(["-i", str(src)])) - round(first_t * 48000)
            if held < expect:
                check(held - 48 <= len(a) <= min(expect, held + 1024) + 48, f"{label}: audio {len(a)} samples, source holds {held}")
            else:
                check(abs(len(a) - expect) <= 48, f"{label}: audio {len(a)} samples, expected {expect}")
            if sname != "silent" and dur >= 1.0 and cname != "to-end":
                # picture and sound must start at the same source instant: the first kept frame
                # (these sources start at 0 on a 30000/1001 grid)
                truth = pcm(["-ss", f"{first_t:.6f}", "-t", f"{w.dur_s:.6f}", "-i", str(src)])
                lag = best_lag(truth, a)
                check(abs(lag) <= 48, f"{label}: sound is {lag} samples from the first picture (> 1 ms)")
            if sname == "silent":
                check(max((abs(v) for v in a), default=1) == 0, f"{label}: silent source produced sound")
            runs += 1
    print(f"window cuts checked: {runs} (reader: {Path(read_ffmpeg).name})")
    try:
        trim_window(sources["gop1s"], 5.0, 5.0, work / "empty.mp4", FPS)
        check(False, "empty trim did not raise")
    except RuntimeError:
        pass
    try:
        trim_window(sources["gop1s"], 25.0, 26.0, work / "past.mp4", FPS)
        check(False, "trim past the end of the source did not raise")
    except (RuntimeError, subprocess.CalledProcessError):
        pass


def test_rate_mismatch(work: Path, read_ffmpeg: str):
    """A source rate that differs from the film rate by rounding: exactly the planned film frames."""
    cases = 0
    for src_rate, film_rate, gop in (("30", "30000/1001", "30"), ("30000/1001", "30", "30"), ("24", "24000/1001", "24")):
        num, _, den = film_rate.partition("/")
        fps = int(num) / int(den or 1)
        src = work / f"rate_{src_rate.replace('/', '_')}.mp4"
        sh(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=s=320x180:r={src_rate}:d=60",
            "-f", "lavfi", "-i", "anoisesrc=r=48000:d=60:a=0.3:seed=3", "-c:v", "libx264", "-preset", "veryfast",
            "-g", gop, "-bf", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(src)])
        for cname, start, dur in (("mid", 7.337, 6.0), ("long", 3.011, 50.0), ("to-end", 52.4, 7.6), ("short", 20.2, 0.8), ("start", 0.0, 3.0)):
            label = f"{src_rate}->{film_rate}/{cname}"
            out = work / "rate_win.mp4"
            w = trim_window(src, start, start + dur, out, fps)
            path = win_path(str(out)) if read_ffmpeg.endswith(".exe") else str(out)
            got = frame_md5(read_ffmpeg, window_input_args(path, w), ["-vf", graph_filters(w, film_rate), "-r", film_rate])
            first = frame_md5("ffmpeg", ["-ss", f"{start:.4f}", "-i", str(src)], ["-frames:v", "1"])
            check(len(got) == w.frames, f"{label}: graph gives {len(got)} frames, planned {w.frames}")
            check(got[:1] == first, f"{label}: wrong first frame")
            if cname != "to-end":
                wanted = math.ceil(float(f"{(start + dur) - start:.4f}") * fps - 1e-6)
                check(w.frames == wanted, f"{label}: {w.frames} frames, wanted {wanted}")
            a = pcm(window_input_args(str(out), w))
            check(abs(len(a) - round(w.dur_s * 48000)) <= (1100 if cname == "to-end" else 48), f"{label}: audio {len(a)} samples")
            cases += 1
    print(f"rate-mismatch cuts checked: {cases}")


def test_arguments():
    check(window_input_args("x.mp4", None) == ["-i", "x.mp4"], "no window must give exactly -i path")
    check(window_input_args("x.mp4", Window(0.5, 45 * FR, 45)) == ["-ss", "0.500000", "-t", "1.501500", "-i", "x.mp4"],
          "window args")
    # 46 frames = 1.5348666..s: floored, never rounded up past the next frame
    check(window_input_args("x", Window(0.0, 46 * FR, 46))[3] == "1.534866", "-t must round down")
    items = [render.ClipItem(path=Path("a.mp4"), volume=1.0, zoom_vf=None),
             render.ClipItem(path=Path("b.mp4"), volume=1.0, zoom_vf=None)]
    check(render.item_input_args(items) == ["-i", "a.mp4", "-i", "b.mp4"], "whole-file item args")
    check(render.item_prefixes(items, "30000/1001") is None, "whole files get no extra filters")
    items[1].window = Window(0.25, 60 * FR, 60)
    check(render.item_prefixes(items, "30000/1001") == [None, "setpts=PTS-STARTPTS,fps=30000/1001:eof_action=pass,trim=end_frame=60"],
          "window filters")
    check(render.item_duration(items[1]) == 60 * FR, "window duration must not be probed")
    prefixes = render.item_prefixes(items, "30000/1001")
    fc, _ = transitions.build_batch_video_fc([6.0, 2.0], ["fade"], "final", "4k", [1.0], zoom_vfs=[None, "crop=10:10:0:0"],
                                             input_prefixes=prefixes)
    check("[1:v]setpts=PTS-STARTPTS,fps=30000/1001:eof_action=pass,trim=end_frame=60,crop=10:10:0:0," in fc, "window filters precede zoom")
    check("[0:v]setpts" not in fc, "window filters only on the window input")
    check(fc.count("settb=1/30000") == 2, "a batch with a window pins every input's timebase")


def graphs(tmod):
    """Every graph builder, on inputs without a window."""
    zoom = ["crop=10:10:0:0,scale=20:20", None, None, None]
    plan = tmod.CutPlan(0.5, [1.5, 0.0, 1.5], 0.5)
    out = [
        tmod.build_batch_video_fc([6.0, 5.0, 4.0, 6.0], ["fade"] * 3, "final", "4k", [1.5, 1.5, 1.5], zoom_vfs=zoom),
        tmod.build_batch_video_fc([6.0, 5.0, 4.0, 6.0], ["fade"] * 3, "final", "1080p", [1.5, 0.0, 1.5]),
        tmod.build_audio_only_fc([6.0, 5.0, 4.0, 6.0], [True] * 4, [1.0, 0.0, 0.5, 1.0], [1.5, 0.0, 1.5]),
    ]
    for transition in ("crossfade", "none"):
        out.append(tmod.build_filter_complex(
            ["a", "b", "c", "d"], [6.0, 5.0, 4.0, 6.0], [True] * 4, plan, transition=transition, mode="final",
            output_resolution="4k", opening_transition="crossfade", closing_transition="dip_to_black", zoom_vfs=zoom))
    out.append(tmod.build_filter_complex(["a"], [6.0], [True], tmod.CutPlan(0.0, [], 0.0), transition="none",
                                         mode="final", output_resolution="4k"))
    return out


def test_graphs_unchanged(old: str):
    new = graphs(transitions)
    for name in [m for m in sys.modules if m == "pipeline" or m.startswith("pipeline.")]:
        del sys.modules[name]
    sys.path.insert(0, old)
    old_t = importlib.import_module("pipeline.transitions")
    check(Path(old_t.__file__).resolve().is_relative_to(Path(old).resolve()), "old checkout was not imported")
    check(graphs(old_t) == new, "filter graphs without a window input differ from the previous checkout")
    print("graphs without window inputs compared with the previous checkout")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--read-ffmpeg", default="ffmpeg")
    ap.add_argument("--old", default="")
    args = ap.parse_args()
    work = Path(args.work_dir)
    work.mkdir(parents=True, exist_ok=True)
    test_cuts(work, args.read_ffmpeg)
    test_rate_mismatch(work, args.read_ffmpeg)
    test_arguments()
    if args.old:
        test_graphs_unchanged(args.old)  # last: it swaps the imported pipeline package
    else:
        print("no --old checkout: graph comparison with previous code skipped")
    print("PASS" if not FAILS else f"FAILED: {len(FAILS)}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
