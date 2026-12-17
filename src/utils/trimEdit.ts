// #42: trimming a cut from Trim's Film view. Two small pieces kept out of Trimmer.tsx so they
// can be unit-tested: where the player rests after a trim, and the one-step "Undo trim".
import type { Sequence } from "./sequenceClock";

/** One frame (about 34 ms at 30 fps): the end resting place is the cut's last frame, not the next cut's first. */
export const TRIM_REST_FRAME_MS = 34;

export type TrimSide = "in" | "out";

/**
 * Film time where the player rests after clip `clipIndex` had its start ("in") or end ("out")
 * changed, so it stays where the handle was let go.
 * Start change: the cut's own first frame (its filmStartMs).
 * End change: the cut's last frame, one frame before the end of its span on the strip, never
 * before the cut's own start. With a crossfade the span already ends where the fade into the next
 * cut begins, so that is where it rests (still inside the trimmed cut).
 * Returns 0 if the clip is not in the sequence.
 */
export function trimParkMs(seq: Sequence, clipIndex: number, side: TrimSide): number {
  const item = seq.items.find((it) => it.kind === "clip" && it.index === clipIndex);
  if (!item) return 0;
  if (side === "in") return item.filmStartMs;
  return Math.max(item.filmStartMs, item.filmEndMs - TRIM_REST_FRAME_MS);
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
