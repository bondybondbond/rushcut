/**
 * Self-test for reading saved transition choices (`readTransitionConfig`). Run directly:
 *
 *   pnpm exec tsx src/utils/transitionConfig.selftest.ts
 *
 * Exit 0 = all invariants hold, exit 1 = a failure (prints which).
 *
 * #286: a saved Barn door transition (removed) reads as Crossfade, in every slot and in the
 * pre-M2 plain-string form; unknown values still read as "none".
 */
import { buildJobConfig, readTransitionConfig, VALID_TRANSITIONS } from "./buildJobConfig";
import { setRenderPref } from "./renderStore";

let failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    console.log(`  ok  - ${name}`);
  } else {
    failed++;
    console.log(`  FAIL- ${name}${detail ? ` :: ${detail}` : ""}`);
  }
}

let n = 0;
function read(stored: string) {
  const id = `selftest-${n++}`;
  setRenderPref(`rc_transition_${id}`, stored);
  return { id, tc: readTransitionConfig(id) };
}

const json = (between: string, opening = "none", closing = "none") =>
  JSON.stringify({ between, opening, closing, shuffleBetween: false });

check("zoom is not selectable", !(VALID_TRANSITIONS as readonly string[]).includes("zoom"));
check("saved between=zoom reads as crossfade (#299)", read(json("zoom")).tc.between === "crossfade");
check("saved opening/closing zoom read as crossfade (#299)",
  (t => t.opening === "crossfade" && t.closing === "crossfade")(read(json("none", "zoom", "zoom")).tc));
check("legacy plain string zoom reads as crossfade (#299)", read("zoom").tc.between === "crossfade");
check("barn_door is not selectable", !(VALID_TRANSITIONS as readonly string[]).includes("barn_door"));

const between = read(json("barn_door"));
check("saved between=barn_door reads as crossfade", between.tc.between === "crossfade", between.tc.between);
check("other slots untouched", between.tc.opening === "none" && between.tc.closing === "none");
const job = buildJobConfig(between.id);
check("the render job carries crossfade", job.transition === "crossfade", job.transition);

const slots = read(json("none", "barn_door", "barn_door"));
check("saved opening/closing barn_door read as crossfade",
  slots.tc.opening === "crossfade" && slots.tc.closing === "crossfade", JSON.stringify(slots.tc));
check("between=none stays none", slots.tc.between === "none");

const legacy = read("barn_door");
check("legacy plain string barn_door reads as crossfade", legacy.tc.between === "crossfade", legacy.tc.between);

check("legacy plain string wipe unchanged", read("wipe").tc.between === "wipe");
check("legacy unknown string reads as none", read("dissolve").tc.between === "none");
check("unknown JSON values read as none",
  read(json("dissolve", "nonsense", "")).tc.between === "none" && read(json("none", "nonsense")).tc.opening === "none");
check("a missing slot reads as none", read(JSON.stringify({ between: "wipe" })).tc.closing === "none");
check("a non-string slot reads as none", read(JSON.stringify({ between: 7 })).tc.between === "none");
check("an inherited object key is not a transition", read("constructor").tc.between === "none");

for (const v of VALID_TRANSITIONS) {
  const r = read(json(v, v, v)).tc;
  check(`current value ${v} unchanged`, r.between === v && r.opening === v && r.closing === v, JSON.stringify(r));
}

if (failed > 0) {
  console.log(`\n${failed} check(s) FAILED`);
  process.exit(1);
}
console.log("\nall checks passed");
