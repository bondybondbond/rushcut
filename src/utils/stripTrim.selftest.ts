// #42: run with `pnpm exec tsx src/utils/stripTrim.selftest.ts`
import { fitPxPerMs, selectZoom, dragEdge } from "./stripTrim";

let failures = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
function checkTrue(name: string, cond: boolean, detail = "") {
  if (!cond) failures++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

const MINW = 40, GAP = 2, MINS = 0.008, MAXS = 2;
const total = (segs: number[], s: number) => segs.reduce((t, m) => t + Math.max(MINW, Math.round(m * s)) + GAP, 0);

// --- fitPxPerMs ---
const varied = [5000, 500, 12000, 3000, 500, 8000, 1500, 20000];
for (const view of [600, 800, 1200, 1600]) {
  const s = fitPxPerMs(varied, view, GAP, MINW, MINS, MAXS);
  checkTrue(`fit ${view}px: never overflows`, total(varied, s) <= view, `used ${total(varied, s)}`);
  // Tightness: a slightly larger scale must overflow (or we are at the cap).
  checkTrue(`fit ${view}px: is the largest scale that fits`, s >= MAXS || total(varied, s * 1.01 + 1e-6) > view);
}
// 25 cuts, two of 0.5 s, in a 1400 px strip (at the narrowest scale the long cuts alone need 1348 px).
const big = Array.from({ length: 25 }, (_, i) => (i === 3 || i === 17 ? 500 : 2000 + ((i * 937) % 9000)));
const sBig = fitPxPerMs(big, 1400, GAP, MINW, MINS, MAXS);
checkTrue("25 cuts fit 1400 px", total(big, sBig) <= 1400, `used ${total(big, sBig)} at ${sBig.toFixed(5)}`);
check("40 px tiles cannot fit: the scrolling scale", fitPxPerMs(big, 900, GAP, MINW, MINS, MAXS), MINS);
check("one short cut in a wide view: capped at maxScale", fitPxPerMs([500], 5000, GAP, MINW, MINS, 2), 2);
// A long film: 25 cuts of 10 s need 2050 px at 0.008 px/ms, but their 40 px tiles fit 1400 px.
const long = Array.from({ length: 25 }, () => 10000);
const sLong = fitPxPerMs(long, 1400, GAP, MINW, MINS, MAXS);
checkTrue("a 4-minute film of 25 cuts fits 1400 px", total(long, sLong) <= 1400 && sLong < MINS, `used ${total(long, sLong)} at ${sLong.toFixed(5)}`);
const oneLong = fitPxPerMs([3600000, 500], 1000, GAP, MINW, MINS, MAXS);
checkTrue("an hour-long cut fits too", total([3600000, 500], oneLong) <= 1000 && oneLong > 0, `${oneLong}`);
check("no segments: the scrolling scale", fitPxPerMs([], 800, GAP, MINW, MINS, MAXS), MINS);

// --- selectZoom ---
// 0.5 s cut at an overview scale (0.02 px/ms = 10 px, below the 40 px tile minimum): zoom in to 0.11.
check("0.5 s cut zooms in", selectZoom(500, 0.02, 1000, 40), 0.11);
check("0.5 s cut already larger than the target: no zoom", selectZoom(500, 0.2, 1000, 40), null);
check("0.2 s cut: 64/ms rule", selectZoom(200, 0.02, 1000, 40), 0.11);
check("a cut just under the minimum width, scale equal to the target: no zoom", selectZoom(500, 0.11, 1000, 40), null);
check("ordinary cut: no zoom", selectZoom(5000, 0.05, 1000, 40), null);
check("cut wider than 70% of the view zooms out to 60%", selectZoom(10000, 0.1, 1000, 40), 0.06);
check("cut just under 70%: no zoom", selectZoom(10000, 0.069, 1000, 40), null);
check("empty cut: no zoom", selectZoom(0, 0.05, 1000, 40), null);

// --- dragEdge ---
check("start later", dragEdge("in", 400, 1000, 6000, 10000), { inMs: 1400, outMs: 6000, limit: null });
check("start earlier", dragEdge("in", -400, 1000, 6000, 10000), { inMs: 600, outMs: 6000, limit: null });
check("start stops at source start", dragEdge("in", -5000, 1000, 6000, 10000), { inMs: 0, outMs: 6000, limit: "source" });
check("start stops at 0.5 s", dragEdge("in", 9000, 1000, 6000, 10000), { inMs: 5500, outMs: 6000, limit: "shortest" });
check("end later", dragEdge("out", 700, 1000, 6000, 10000), { inMs: 1000, outMs: 6700, limit: null });
check("end stops at source end", dragEdge("out", 9000, 1000, 6000, 10000), { inMs: 1000, outMs: 10000, limit: "source" });
check("end stops at 0.5 s", dragEdge("out", -9000, 1000, 6000, 10000), { inMs: 1000, outMs: 1500, limit: "shortest" });
check("rounded to whole ms", dragEdge("out", 10.6, 0, 6000, 10000).outMs, 6011);
check("no movement at the source start: no limit reported", dragEdge("in", 0, 0, 6000, 10000), { inMs: 0, outMs: 6000, limit: null });
check("no movement at the source end: no limit reported", dragEdge("out", 0, 0, 10000, 10000), { inMs: 0, outMs: 10000, limit: null });
check("already at the source end, pushed further", dragEdge("out", 300, 0, 10000, 10000), { inMs: 0, outMs: 10000, limit: "source" });
check("exactly 0.5 s cut, start pushed later", dragEdge("in", 100, 1000, 1500, 10000), { inMs: 1000, outMs: 1500, limit: "shortest" });

if (failures) { console.log(`${failures} FAILED`); process.exit(1); }
console.log("all passed");
