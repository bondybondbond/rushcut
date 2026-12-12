// #305: state checks for the two film <video> slots, shared by Sound and Trim Film.
// Only "does this element hold the clip, at its start?" lives here; transport stays in the screens.

type SlotClip = { id: string; in_ms: number | null };

// A seek lands on the requested time to within a few ms; 0.1 s is three frames of slack at 30 fps.
const IN_TOL_SEC = 0.1;
/** Longest the preview waits at the end of a card for the next clip before going on without it. */
export const CARD_WAIT_MAX_MS = 2000;

const inSec = (clip: SlotClip) => (clip.in_ms ?? 0) / 1000;

/** The element can be shown right now: right clip, on its first frame, decoded. */
export function slotReady(v: HTMLVideoElement, clip: SlotClip): boolean {
  return (
    v.dataset.clipId === clip.id &&
    v.readyState >= 2 &&
    !v.seeking &&
    Math.abs(v.currentTime - inSec(clip)) <= IN_TOL_SEC
  );
}

/** A preloaded element that must not be played as is: another clip, or parked somewhere else. */
export function slotStale(v: HTMLVideoElement, clip: SlotClip): boolean {
  if (v.dataset.clipId !== clip.id) return true;
  return v.paused && !v.seeking && v.readyState >= 1 && Math.abs(v.currentTime - inSec(clip)) > IN_TOL_SEC;
}

/** Get a hidden element ready for `clip`; `preload` loads it from scratch when seeking is not enough. */
export function primeSlot(v: HTMLVideoElement, clip: SlotClip, preload: () => void): void {
  if (slotReady(v, clip)) return;
  if (v.dataset.clipId === clip.id && v.readyState >= 1) {
    v.pause();
    v.currentTime = inSec(clip);
    return;
  }
  preload();
}
