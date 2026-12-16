// #42: trimming a cut from Trim's Film view. Two small pieces kept out of Trimmer.tsx so they
// can be unit-tested: where the player parks after a trim, and the one-step "Undo trim".
import type { Sequence } from "./sequenceClock";

/** How far before a changed join the player parks, so one press of Play shows the join. */
export const TRIM_PARK_LEAD_MS = 2000;

export type TrimSide = "in" | "out";

/**
 * Film time to park at after clip `clipIndex` had its start ("in") or end ("out") changed.
 * Start change: just before the join INTO the cut, never earlier than the previous element's
 * start (the first element of the film therefore parks at 0 and plays from its own start).
 * End change: just before the join OUT of the cut, never earlier than the cut's own start
 * (the last cut therefore plays its own end). Returns 0 if the clip is not in the sequence.
 */
export function trimParkMs(seq: Sequence, clipIndex: number, side: TrimSide, leadMs = TRIM_PARK_LEAD_MS): number {
  const item = seq.items.find((it) => it.kind === "clip" && it.index === clipIndex);
  if (!item) return 0;
  if (side === "in") {
    const prev = item.segIndex > 0 ? seq.items[item.segIndex - 1] : undefined;
    const floor = prev ? prev.filmStartMs : 0;
    return Math.max(floor, item.filmStartMs - leadMs);
  }
  return Math.max(item.filmStartMs, item.filmEndMs - leadMs);
}

/** The previous start and end of the last trimmed cut (`null` = the stored value meaning "none"). */
export interface TrimUndo {
  cutId: string;
  inMs: number | null;
  outMs: number | null;
  side: TrimSide;
}

// Held in memory only: survives leaving and returning to the screen, gone when RushCut closes.
const undoByProject = new Map<string, TrimUndo>();

export const trimUndoStore = {
  get: (projectId: string): TrimUndo | null => undoByProject.get(projectId) ?? null,
  /** A new trim replaces the undo point (one step only). */
  set: (projectId: string, entry: TrimUndo): void => { undoByProject.set(projectId, entry); },
  clear: (projectId: string): void => { undoByProject.delete(projectId); },
  /** Forget the undo point if it belongs to a cut that has been removed. */
  forgetCut: (projectId: string, cutId: string): void => {
    if (undoByProject.get(projectId)?.cutId === cutId) undoByProject.delete(projectId);
  },
};
