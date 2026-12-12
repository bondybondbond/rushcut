// #305: run with `pnpm exec tsx src/utils/filmSlot.selftest.ts`
import { primeSlot, slotReady, slotStale } from "./filmSlot";

const clip = { id: "c1", in_ms: 500 };

function element(errored: boolean) {
  return {
    dataset: { clipId: "c1", ...(errored ? { errored: "1" } : {}) },
    readyState: 4,
    seeking: false,
    paused: true,
    currentTime: 0.5,
    pause() {},
  } as unknown as HTMLVideoElement;
}

function loadsCalled(v: HTMLVideoElement): number {
  let n = 0;
  primeSlot(v, clip, () => { n++; });
  return n;
}

const results: [string, boolean][] = [
  ["a healthy element on the clip's first frame is ready", slotReady(element(false), clip)],
  ["a healthy element is not stale", !slotStale(element(false), clip)],
  ["a healthy element is not loaded again", loadsCalled(element(false)) === 0],
  ["a failed element is never ready", !slotReady(element(true), clip)],
  ["a failed element is stale", slotStale(element(true), clip)],
  ["priming a failed element loads it again", loadsCalled(element(true)) === 1],
];

for (const [name, ok] of results) console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
if (results.some(([, ok]) => !ok)) process.exit(1);
