// #42: run with `pnpm exec tsx src/utils/trimEdit.selftest.ts`
import type { Sequence, SeqItem } from "./sequenceClock";
import { trimParkMs, trimUndoStore } from "./trimEdit";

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
check("start change, middle cut: 2 s before the join", trimParkMs(s, 1, "in"), 3000);
check("end change, middle cut: 2 s before its end", trimParkMs(s, 1, "out"), 7000);
check("start change, first cut: plays from its own start", trimParkMs(s, 0, "in"), 0);
check("end change, last cut: plays its own end", trimParkMs(s, 2, "out"), 13000);
check("end change, first cut", trimParkMs(s, 0, "out"), 3000);

// Short neighbours: never before the previous element's start, never before the cut's own start.
const short = seqOf([["clip", 0, 0, 800], ["clip", 1, 800, 1400], ["clip", 2, 1400, 6000]]);
check("start change after a 0.8 s cut: floor at previous start", trimParkMs(short, 1, "in"), 0);
check("start change after a 0.6 s cut", trimParkMs(short, 2, "in"), 800);
check("end change on a 0.6 s cut: floor at its own start", trimParkMs(short, 1, "out"), 800);

// A card before the cut: the lead-in starts in the card.
const card = seqOf([["clip", 0, 0, 5000], ["card", 0, 5000, 6500], ["clip", 1, 6500, 10000]]);
check("start change after a card: floor at the card's start", trimParkMs(card, 1, "in"), 5000);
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
