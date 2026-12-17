// #42: the small pure maths behind trim handles on the film strip (StickyFilmStrip). Kept out of
// the component so the fit scale, the select-zoom rule and the drag limits can be unit-tested.

/** A cut may never be shorter than this. */
export const MIN_CUT_MS = 500;

/** Width the strip gives one segment at `scale` (same rounding and floor as StickyFilmStrip's segWidths). */
function widthAt(ms: number, scale: number, minW: number): number {
  return Math.max(minW, Math.round(ms * scale));
}

/**
 * The px-per-ms at which every segment (each at least `minW` wide) plus `gapPx` after each one fits
 * in `viewPx`. Binary search for the largest scale that fits, using the strip's own rounding so the
 * result never overflows by a pixel. A long film may need a very small scale: there is no lower limit
 * as long as the `minW` tiles themselves fit. If they do not (too many cuts), returns
 * `overflowScale`: the strip then scrolls. Never above `maxScale`.
 */
export function fitPxPerMs(
  segMs: number[],
  viewPx: number,
  gapPx: number,
  minW: number,
  overflowScale: number,
  maxScale: number,
): number {
  const total = (s: number) => segMs.reduce((t, m) => t + widthAt(m, s, minW) + gapPx, 0);
  if (segMs.length === 0 || viewPx <= 0) return overflowScale;
  if (total(0) > viewPx) return overflowScale;
  if (total(maxScale) <= viewPx) return maxScale;
  let lo = 0;        // always fits
  let hi = maxScale; // never fits
  for (let k = 0; k < 60; k++) {
    const mid = (lo + hi) / 2;
    if (total(mid) <= viewPx) lo = mid; else hi = mid;
  }
  return lo > 0 ? lo : overflowScale;
}

/**
 * What a click on a cut does to the strip's zoom: the new px-per-ms, or null for "leave it".
 * A cut drawn narrower than the minimum tile width zooms in (only ever in, never out) so it gets a
 * workable size; a cut wider than 70% of the view zooms out so both handles can be reached.
 */
export function selectZoom(cutRulerMs: number, pxPerMs: number, viewPx: number, minW: number): number | null {
  if (cutRulerMs <= 0 || viewPx <= 0) return null;
  const w = cutRulerMs * pxPerMs;
  if (w < minW) {
    const s = Math.min(0.11, 64 / cutRulerMs);
    return s > pxPerMs ? s : null;
  }
  if (w > 0.7 * viewPx) return (0.6 * viewPx) / cutRulerMs;
  return null;
}

export type EdgeLimit = null | "source" | "shortest";

/**
 * Move one edge of a cut by `deltaMs` of source time. The start stays within 0..(out - 500), the end
 * within (in + 500)..durationMs. Results are whole milliseconds. `limit` names the wall the edge
 * stopped at, and is only reported when the edge was actually pushed (deltaMs != 0).
 */
export function dragEdge(
  side: "in" | "out",
  deltaMs: number,
  inMs: number,
  outMs: number,
  durationMs: number,
): { inMs: number; outMs: number; limit: EdgeLimit } {
  if (side === "in") {
    const raw = inMs + deltaMs;
    const hi = Math.max(0, outMs - MIN_CUT_MS);
    const v = Math.round(Math.max(0, Math.min(hi, raw)));
    let limit: EdgeLimit = null;
    if (deltaMs !== 0) {
      if (raw <= 0) limit = "source";
      else if (raw >= hi) limit = "shortest";
    }
    return { inMs: v, outMs, limit };
  }
  const raw = outMs + deltaMs;
  const lo = inMs + MIN_CUT_MS;
  const v = Math.round(Math.min(durationMs, Math.max(lo, raw)));
  let limit: EdgeLimit = null;
  if (deltaMs !== 0) {
    if (raw >= durationMs) limit = "source";
    else if (raw <= lo) limit = "shortest";
  }
  return { inMs, outMs: v, limit };
}
