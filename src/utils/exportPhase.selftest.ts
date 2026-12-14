/**
 * Standalone self-test for exportPhase.ts (#267, #307). Run:  pnpm exec tsx src/utils/exportPhase.selftest.ts
 * Exit 0 = all hold, 1 = a failure.
 */
import { PHASES, phaseOf, statusLines } from "./exportPhase";

let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok  - ${name}`); else { failed++; console.log(`  FAIL- ${name}`); }
}
const is = (raw: string, line: string, second: string, musicOn = true) => {
  const s = statusLines(raw, musicOn);
  return s?.line === line && s?.second === second;
};

check("step names", PHASES.join("/") === "Prepare/Build/Sound");
// Every stage string pipeline/render.py sends.
check("Preparing clips -> Prepare", phaseOf("Preparing clips") === 0);
check("Preparing clips with detail -> Prepare", phaseOf("Preparing clips... | 3 of 12 done - Encoded clip 3 of 12") === 0);
check("Trimming clips with detail -> Prepare", phaseOf("Trimming clips... | 0 of 12 done - Started clip 4 of 12") === 0);
check("zoom -> Build", phaseOf("zoom") === 1);
check("cards -> Build", phaseOf("cards") === 1);
check("Rendering -> Build", phaseOf("Rendering") === 1);
check("Rendering with a count -> Build", phaseOf("Rendering | 3 of 19 clips done") === 1);
check("Mixing music -> Sound", phaseOf("Mixing music") === 2);
// Negative cases: must NOT move the bar.
check("unknown stage -> null", phaseOf("Something new") === null);
check("empty stage -> null", phaseOf("") === null);
check("a detail that merely mentions a stage word does not match", phaseOf("Something new | Rendering") === null);
// Monotonic fold used by the screen, over the cache-hit sequence (no Build stage at all).
const fold = (stages: string[]) => stages.reduce((cur, s) => { const p = phaseOf(s); return p == null ? cur : Math.max(cur, p); }, -1);
check("cache hit: Preparing clips then Mixing music ends at Sound", fold(["Preparing clips", "Mixing music"]) === 2);
check("nothing seen yet stays -1", fold([]) === -1);
check("an unknown stage after Build does not reset it", fold(["Rendering", "Something new"]) === 1);
check("a late Prepare-looking stage never moves it back", fold(["Rendering", "Trimming clips..."]) === 1);

// Words (#307).
check("preparing, no detail", is("Preparing clips", "Preparing your clips", ""));
check("preparing, encoded count", is("Preparing clips... | 3 of 12 done - Encoded clip 3 of 12", "Preparing your clips", "3 of 12 done"));
check("preparing, cut count is hidden (it restarts)", is("Preparing clips... | Cut clip 9 of 12", "Preparing your clips", ""));
check("trimming shows only the done count", is("Trimming clips... | 4 of 19 done - Started clip 7 of 19", "Trimming your clips", "4 of 19 done"));
check("zoom reads as building", is("zoom", "Building your film", ""));
check("cards reads as building", is("cards", "Building your film", ""));
check("building with a count", is("Rendering | 12 of 19 clips done", "Building your film", "12 of 19 clips done"));
check("closing fade", is("Rendering | Adding the closing fade", "Building your film", "Adding the closing fade"));
check("music on", is("Mixing music", "Adding your music", ""));
check("no music", is("Mixing music", "Balancing your sound", "", false));
check("unknown stage keeps the screen as it is", statusLines("Something new", true) === null);
// No line claims completion, and no old wording survives.
const all = ["Preparing clips", "Trimming clips...", "zoom", "cards", "Rendering", "Mixing music"]
  .flatMap((r) => [true, false].map((m) => statusLines(r, m)!.line));
check("no line says finish/done/ready", all.every((l) => !/finish|done|ready|complete/i.test(l)));

if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log("all exportPhase checks passed");
