// #42: run with `pnpm exec tsx src/utils/trimEdit.selftest.ts`
import type { Sequence, SeqItem } from "./sequenceClock";
import { trimParkMs, trimUndoStore, TRIM_REST_FRAME_MS } from "./trimEdit";

let failures = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

function seqOf(spans: Array<[kind: "clip" | "card", index: number, start: number, end: number]>): Sequence {
  const items = spans.map(([kind, index, filmStartMs, filmEndMs], segIndex) => ({
    kind, index, segIndex, filmStartMs, filmEndMs, fadeInMs: 0, fadeOutMs: 0, naiveStartMs: filmStartMs, naiveEndMs: filmEndMs,
  })) as SeqItem[];
  const totalMs = items.length ? items[items.length - 1].filmEndMs : 0;
  return { items, totalMs, naiveTotalMs: totalMs };
}

// Three clips: [0,5000) [5000,9000) [9000,15000)
const s = seqOf([["clip", 0, 0, 5000], ["clip", 1, 5000, 9000], ["clip", 2, 9000, 15000]]);
check("start change, middle cut: rests on the cut's first frame", trimParkMs(s, 1, "in"), 5000);
check("end change, middle cut: rests one frame before its end", trimParkMs(s, 1, "out"), 8966);
check("start change, first cut", trimParkMs(s, 0, "in"), 0);
check("end change, last cut: rests on its last frame", trimParkMs(s, 2, "out"), 14966);
check("end change, first cut", trimParkMs(s, 0, "out"), 4966);
check("the frame constant is 34 ms", TRIM_REST_FRAME_MS, 34);

// Never before the cut's own start, even for a very short span.
const short = seqOf([["clip", 0, 0, 800], ["clip", 1, 800, 820], ["clip", 2, 820, 6000]]);
check("end change on a span shorter than a frame: floor at its own start", trimParkMs(short, 1, "out"), 800);
check("start change after a short cut", trimParkMs(short, 2, "in"), 820);

// A card before the cut: the start rests on the cut, not in the card.
const card = seqOf([["clip", 0, 0, 5000], ["card", 0, 5000, 6500], ["clip", 1, 6500, 10000]]);
check("start change after a card: on the cut's first frame", trimParkMs(card, 1, "in"), 6500);
check("end change before a card", trimParkMs(card, 0, "out"), 4966);

// Crossfade: the span of the cut already ends where the fade begins (filmEndMs is reduced).
const xf = seqOf([["clip", 0, 0, 4000], ["clip", 1, 4000, 7500], ["clip", 2, 7500, 15000]]);
check("crossfade: the end rests inside the trimmed cut, where the fade begins", trimParkMs(xf, 1, "out"), 7466);
check("clip not in sequence", trimParkMs(s, 9, "in"), 0);

// Undo store: one step per project, replaced by a new trim, forgotten with its cut.
trimUndoStore.set("p1", { cutId: "a", inMs: 1000, outMs: null, side: "in" });
trimUndoStore.set("p1", { cutId: "b", inMs: null, outMs: 4000, side: "out" });
check("a new trim replaces the undo point", trimUndoStore.get("p1")?.cutId, "b");
check("other projects unaffected", trimUndoStore.get("p2"), null);
trimUndoStore.forgetCut("p1", "a");
check("removing another cut keeps it", trimUndoStore.get("p1")?.cutId, "b");
trimUndoStore.forgetCut("p1", "b");
check("removing its cut forgets it", trimUndoStore.get("p1"), null);

if (failures) { console.log(`${failures} FAILED`); process.exit(1); }
console.log("all passed");
