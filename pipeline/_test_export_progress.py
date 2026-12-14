"""#307: the "N of M clips done" counter. Run: wsl ... python3 pipeline/_test_export_progress.py"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from pipeline import render, utils  # noqa: E402
from pipeline.render import ClipCounter  # noqa: E402

failed = 0


def check(name: str, cond: bool) -> None:
    global failed
    print(f"  {'ok  -' if cond else 'FAIL-'} {name}")
    failed += 0 if cond else 1


def make(durations, cuts, kinds):
    said: list = []
    return ClipCounter(durations, cuts, kinds, said.append), said


def count(text: str) -> int:
    return int(text.split("| ")[1].split()[0])


# title card (2 s) + 3 clips, 1 s transitions: clips end at 6, 9, 14.
c, said = make([2.0, 5.0, 4.0, 6.0], [1.0, 1.0, 1.0], ["card", "clip", "clip", "clip"])
check("clip ends skip the card and subtract transitions", c.ends == [6.0, 9.0, 14.0])
c.update(0.0)
check("starts at none done, card not counted", said[-1] == "Rendering | 0 of 3 clips done")
c.update(5.9)
check("not done until its outgoing transition is encoded", count(said[-1]) == 0)
c.update(6.0)
check("done at its end", count(said[-1]) == 1)
n = len(said)
c.update(7.0)
check("says nothing when the count does not change", len(said) == n)
c.update(2.0)
check("never falls (retried encode restarts its clock)", c.done == 1 and len(said) == n)
c.update(14.0)
check("all done, never past the total", said[-1] == "Rendering | 3 of 3 clips done")
c.update(99.0)
check("stays at the total", c.done == 3)
check("counts only rise", [count(t) for t in said] == sorted(count(t) for t in said))

c, said = make([5.0], [], ["clip"])
c.update(5.0)
check("a one-clip film says nothing", said == [])

c, said = make([3.0, 3.0], [0.0], ["clip", "clip"])
c.update(3.0)
check("straight cuts (no transition)", said[-1] == "Rendering | 1 of 2 clips done")

c, said = make([2.0, 2.0], [0.0], ["clip", "clip"])
fps = 30000 / 1001
c.update_frames(round(2.0 * fps) - 1, fps)
check("frames: one frame short is not done", c.done == 0)
c.update_frames(round(2.0 * fps), fps)
check("frames: done on its last frame", c.done == 1)

c, said = make([2.0, 2.0, 2.0], [0.0, 0.0], ["clip", "clip", "clip"])
on_frame = c.run_frames(60, 60, 30.0)  # an encode covering the second clip only
on_frame(30)
check("a later encode counts from its own place in the film", c.done == 1)
on_frame(999)
check("frames beyond the encode are ignored", c.done == 2)
c.stop()
check("a restarted render clears the second line", said[-1] == "Rendering")
n = len(said)
c.update(99.0)
check("and says nothing more", len(said) == n)


class FakeProc:
    stdout = None
    returncode = 0

    def __init__(self, *a, **k):
        import io as _io
        self.stdout = _io.StringIO("frame=10\nout_time_us=1000000\nframe=N/A\nframe=20\n")

    def wait(self):
        return 0


# the engine's frame= lines must reach the caller through the fallback wrapper
real_popen = utils.subprocess.Popen
utils.subprocess.Popen = FakeProc
try:
    frames, fracs = [], []
    render._amf_run_with_fallback(["ffmpeg", "x"], lambda: [], is_amf=False, fallback_flag=[False],
                                  fallback_count=[0], on_tick=fracs.append, total_duration_s=2.0,
                                  on_frame=frames.append)
    check("frame numbers reach the counter, bad ones skipped", frames == [10, 20])
    check("the percent tick still works", fracs == [0.5])
finally:
    utils.subprocess.Popen = real_popen


# #324: a stalled FFmpeg can keep repeating one position. Passing the repeats on would
# keep resetting the export screen's stall clock.
class RepeatingProc(FakeProc):
    def __init__(self, *a, **k):
        import io as _io
        self.stdout = _io.StringIO("out_time_us=500000\n" * 5 + "out_time_us=1000000\n" * 5)


utils.subprocess.Popen = RepeatingProc
try:
    fracs = []
    utils.ffmpeg_run_progress(["ffmpeg", "x"], on_tick=fracs.append, total_duration_s=2.0)
    check("a repeated position ticks once, a new position ticks again", fracs == [0.25, 0.5])
finally:
    utils.subprocess.Popen = real_popen

if failed:
    print(f"{failed} FAILED")
    sys.exit(1)
print("all export progress checks passed")
