// #267/#307: the export screen's words, derived ONLY from the stage string the pipeline already sends
// ("line" or "line | detail"), never from the percent. Step bar, status line and second line are one system.
export const PHASES = ["Prepare", "Build", "Sound"] as const;

function split(raw: string): { primary: string; detail: string } {
  const at = raw.indexOf(" | ");
  return at < 0 ? { primary: raw, detail: "" } : { primary: raw.slice(0, at), detail: raw.slice(at + 3) };
}

// Which step a raw stage belongs to. null = unrecognised: the caller leaves the step where it is.
export function phaseOf(raw: string): number | null {
  const p = split(raw).primary;
  if (/^(Preparing clips|Trimming clips|normalise$|silence_trim$)/.test(p)) return 0;
  if (p === "zoom" || p === "cards" || p === "Rendering" || p === "render") return 1;
  if (p === "Mixing music" || p === "music" || p === "loudnorm") return 2;
  return null;
}

// The status line and the second line for a raw stage. `second` is "" unless it adds information the
// first line does not already give (#272). An unrecognised stage returns null: the screen keeps what it has.
export function statusLines(raw: string, musicOn: boolean): { line: string; second: string } | null {
  const { primary, detail } = split(raw);
  const step = phaseOf(raw);
  if (step == null) return null;
  if (step === 0) {
    // "2 of 19 done - Started clip 5 of 19" -> "2 of 19 done". "Cut clip k of M" is the first half of a
    // two-part count that then restarts, so showing it would make the number fall.
    const done = /^\d+ of \d+ done/.exec(detail)?.[0] ?? "";
    const line = /^(Trimming clips|silence_trim)/.test(primary) ? "Trimming your clips" : "Preparing your clips";
    return { line, second: done };
  }
  // zoom and cards only record what the encode will do, so they read as part of building.
  if (step === 1) return { line: "Building your film", second: detail };
  return { line: musicOn ? "Adding your music" : "Balancing your sound", second: "" };
}
