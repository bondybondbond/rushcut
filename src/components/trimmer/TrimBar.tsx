import { useEffect, useRef } from "react";

interface TrimBarProps {
  durationMs: number;
  inMs: number;
  outMs: number;
  /** Current playback position in ms — drives the moving playhead line */
  currentMs: number;
  /** Raw base64 waveform PNG (no data URI prefix). Renders as dim overlay at z-2. */
  waveformData?: string | null;
  onInChange: (ms: number) => void;
  onOutChange: (ms: number) => void;
  /** Called on pointerup after handle drag — triggers save. Never during drag move. */
  onCommit: () => void;
  /** Called on track click (not handle drag) — seek video to that timestamp. */
  onSeek?: (ms: number) => void;
  /** Other cuts from this source clip already committed to the film. Rendered as subtle green tint. */
  alreadyCutRegions?: Array<{ inMs: number; outMs: number }>;
  /**
   * #9: called when the user starts dragging the selected region out of the trim bar
   * (native HTML5 drag-and-drop, kept separate from dnd-kit's pointer-based reorder on
   * StickyFilmStrip). Presence enables the drag; absence leaves the region non-draggable.
   */
  onDragCutStart?: () => void;
  /**
   * #42 (Film view): the cut's saved start/end. While a handle moves away from them, the
   * footage being removed is shaded and the change in seconds is shown.
   */
  originalInMs?: number;
  originalOutMs?: number;
  /**
   * #42: called instead of onCommit when a drag is abandoned (Escape, or the pointer is lost).
   * Presence enables Escape-to-cancel; absence keeps the old behaviour.
   */
  onCancel?: () => void;
  /** #42: hide the playhead line (Film view, when the player is not on this cut). */
  hidePlayhead?: boolean;
}

function fmtDelta(ms: number): string {
  const s = Math.abs(ms) / 1000;
  return `${ms < 0 ? "-" : "+"}${s.toFixed(1)} s`;
}

function fmtMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const secs = s % 60;
  return `${m}:${secs.toString().padStart(2, "0")}`;
}

/** Clamp a percentage so floating labels don't overflow the track edges */
function clampLabelPct(pct: number): number {
  return Math.max(2, Math.min(98, pct));
}

export function TrimBar({
  durationMs,
  inMs,
  outMs,
  currentMs,
  waveformData,
  onInChange,
  onOutChange,
  onCommit,
  onSeek,
  alreadyCutRegions,
  onDragCutStart,
  originalInMs,
  originalOutMs,
  onCancel,
  hidePlayhead,
}: TrimBarProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragGhostRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<"in" | "out" | null>(null);
  // track whether a drag actually moved (suppress click after drag)
  const didDrag = useRef(false);
  // #42: the element holding pointer capture, and the Escape listener for the current drag.
  const captureEl = useRef<{ el: HTMLDivElement; pointerId: number } | null>(null);
  const escListener = useRef<((e: KeyboardEvent) => void) | null>(null);

  // #42: the bar can go away mid-drag (the cut is removed, the view changes).
  useEffect(() => () => {
    if (escListener.current) window.removeEventListener("keydown", escListener.current, true);
  }, []);

  function endDrag() {
    dragging.current = null;
    if (escListener.current) {
      window.removeEventListener("keydown", escListener.current, true);
      escListener.current = null;
    }
    const cap = captureEl.current;
    captureEl.current = null;
    if (cap && cap.el.hasPointerCapture(cap.pointerId)) cap.el.releasePointerCapture(cap.pointerId);
  }

  function cancelDrag() {
    if (!dragging.current) return;
    endDrag();
    onCancel?.();
  }

  function msFromClientX(clientX: number): number {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(pct * durationMs);
  }

  // --- Track click-to-seek: move video playhead to clicked position ---
  function onTrackClick(e: React.MouseEvent<HTMLDivElement>) {
    // Suppress if this was the end of a handle drag
    if (didDrag.current) {
      didDrag.current = false;
      return;
    }
    const ms = msFromClientX(e.clientX);
    onSeek?.(ms);
  }

  // --- Handle pointer drag ---
  function onHandlePointerDown(
    e: React.PointerEvent<HTMLDivElement>,
    handle: "in" | "out"
  ) {
    e.preventDefault();
    e.stopPropagation(); // don't fire track click
    if (!e.isPrimary) return; // a second touch must not start a drag that its own release cannot end
    didDrag.current = false;
    dragging.current = handle;
    const el = e.currentTarget as HTMLDivElement;
    el.setPointerCapture(e.pointerId);
    captureEl.current = { el, pointerId: e.pointerId };
    if (onCancel) {
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape") return;
        ev.preventDefault();
        ev.stopPropagation();
        cancelDrag();
      };
      escListener.current = onKey;
      window.addEventListener("keydown", onKey, true);
    }
  }

  function onHandlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging.current) return;
    didDrag.current = true;
    const ms = msFromClientX(e.clientX);
    if (dragging.current === "in") {
      onInChange(Math.max(0, Math.min(ms, outMs - 500)));
    } else {
      onOutChange(Math.min(durationMs, Math.max(ms, inMs + 500)));
    }
  }

  function onHandlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging.current || !e.isPrimary) return;
    endDrag();
    onCommit();
  }

  // #42: the pointer was taken away mid-drag (e.g. a system gesture). Film view puts the old
  // points back; Clip view (no onCancel) keeps the old behaviour of ending the drag silently.
  function onHandlePointerCancel() {
    if (!dragging.current) return;
    if (onCancel) cancelDrag();
    else endDrag();
  }

  // --- Handle click-to-seek ---
  // A click (not a drag) on a handle seeks playback to that handle's position. We stop
  // propagation so the track's own click doesn't also fire, and mirror onTrackClick's
  // didDrag guard so the trailing click after a real drag is consumed without seeking.
  function onHandleClick(e: React.MouseEvent<HTMLDivElement>, handle: "in" | "out") {
    e.stopPropagation();
    if (didDrag.current) {
      didDrag.current = false;
      return;
    }
    onSeek?.(handle === "in" ? inMs : outMs);
  }

  const inPct = durationMs > 0 ? (inMs / durationMs) * 100 : 0;
  const outPct = durationMs > 0 ? (outMs / durationMs) * 100 : 100;
  const playheadPct = durationMs > 0 ? (currentMs / durationMs) * 100 : 0;

  // Floating label positions — clamped so they don't fall off the track edges
  const inLabelPct = clampLabelPct(inPct);
  const outLabelPct = clampLabelPct(outPct);

  // #42: footage removed from the saved cut while dragging (start moved later / end earlier),
  // and the signed change at each end (negative = shorter).
  const pct = (ms: number) => (durationMs > 0 ? (ms / durationMs) * 100 : 0);
  const inDelta = originalInMs !== undefined ? originalInMs - inMs : 0;   // + = longer
  const outDelta = originalOutMs !== undefined ? outMs - originalOutMs : 0;
  const removedIn = originalInMs !== undefined && inMs > originalInMs
    ? { left: pct(originalInMs), width: pct(inMs) - pct(originalInMs) } : null;
  const removedOut = originalOutMs !== undefined && outMs < originalOutMs
    ? { left: pct(outMs), width: pct(originalOutMs) - pct(outMs) } : null;

  return (
    <div className="w-full select-none" data-testid="trim-bar">

      {/* ---- Fixed outer time labels row ---- */}
      {/* Left = 0:00 (always), Centre = selected duration, Right = total duration */}
      <div className="flex justify-between text-xs font-mono mb-1 px-1">
        <span className="text-[#e5e5e5]">0:00</span>
        <span className="text-[#e5e5e5]">{fmtMs(outMs - inMs)} selected</span>
        <span className="text-[#e5e5e5]">{fmtMs(durationMs)}</span>
      </div>

      {/* ---- Floating labels above IN/OUT handles ---- */}
      <div className="relative h-5 mb-0.5 pointer-events-none">
        {/* IN handle floating label */}
        <span
          className="absolute text-[10px] font-mono text-[#FF8A65] -translate-x-1/2 whitespace-nowrap"
          style={{ left: `${inLabelPct}%`, bottom: 0 }}
        >
          {fmtMs(inMs)}
          {inDelta !== 0 && <span data-testid="trim-delta-in" className={inDelta < 0 ? "text-red-400" : "text-[#e5e5e5]"}> {fmtDelta(inDelta)}</span>}
        </span>
        {/* OUT handle floating label */}
        <span
          className="absolute text-[10px] font-mono text-[#FF8A65] -translate-x-1/2 whitespace-nowrap"
          style={{ left: `${outLabelPct}%`, bottom: 0 }}
        >
          {fmtMs(outMs)}
          {outDelta !== 0 && <span data-testid="trim-delta-out" className={outDelta < 0 ? "text-red-400" : "text-[#e5e5e5]"}> {fmtDelta(outDelta)}</span>}
        </span>
      </div>

      {/*
        Track z-index layer order (strict — do not reorder):
          z-0  base track surface (dark neutral bg)
          z-1  inactive region overlays (darker)
          z-2  waveform PNG overlay (screen blend) + already-cut region tints (green, same tier)
          z-3  selected region highlight (above waveform and cut tints)
          z-10 playhead line
          z-20 drag handles (IN/OUT)
      */}
      <div
        ref={trackRef}
        onClick={onTrackClick}
        className="relative h-10 rounded-lg cursor-pointer overflow-visible"
        style={{ background: "rgba(255,255,255,0.08)" }}
      >
        {/* Left inactive region — z-1 */}
        <div
          className="absolute top-0 left-0 h-full rounded-l-lg pointer-events-none"
          style={{ width: `${inPct}%`, background: "rgba(0,0,0,0.55)", zIndex: 1 }}
        />
        {/* Right inactive region — z-1 */}
        <div
          className="absolute top-0 right-0 h-full rounded-r-lg pointer-events-none"
          style={{ width: `${100 - outPct}%`, background: "rgba(0,0,0,0.55)", zIndex: 1 }}
        />

        {/* Waveform overlay — z-2 (between inactive overlays and selected region) */}
        {waveformData && (
          <img
            src={waveformData}
            className="absolute inset-0 w-full h-full pointer-events-none"
            style={{ objectFit: "fill", opacity: 0.9, zIndex: 2, mixBlendMode: "screen" }}
            draggable={false}
            alt=""
          />
        )}

        {/* Already-cut region overlays — z-2 (same tier as waveform; screen blend composites on top) */}
        {alreadyCutRegions?.map((r, i) => {
          const rInPct  = durationMs > 0 ? (r.inMs  / durationMs) * 100 : 0;
          const rOutPct = durationMs > 0 ? (r.outMs / durationMs) * 100 : 0;
          const widthPct = rOutPct - rInPct;
          // Bracket gradient: edges brighter than fill so cut boundaries read clearly
          const bg = widthPct > 2
            ? "linear-gradient(to right, rgba(153,179,255,0.52) 0px, rgba(153,179,255,0.26) 10px, rgba(153,179,255,0.26) calc(100% - 10px), rgba(153,179,255,0.52) 100%)"
            : "rgba(153,179,255,0.30)";
          return (
            <div
              key={i}
              className="absolute top-0 h-full pointer-events-none"
              style={{
                left: `${rInPct}%`,
                width: `${widthPct}%`,
                background: bg,
                zIndex: 2,
              }}
            />
          );
        })}

        {/* Selected region highlight — z-3 (must be above waveform when added).
            #9: draggable when onDragCutStart is provided, so the user can drag the
            current trim selection straight onto the film strip. Still forwards plain
            clicks to seek (onTrackClick) so click-to-seek behavior is unchanged —
            native dragstart only fires after real pointer movement, so a no-move
            click still reaches this div's own onClick. */}
        <div
          draggable={!!onDragCutStart}
          onDragStart={(e) => {
            e.dataTransfer.setData("application/x-rushcut-cut", "1");
            e.dataTransfer.effectAllowed = "copy";
            // The selected-region div itself renders at 22% opacity (by design, so it
            // doesn't obscure the waveform underneath) — the browser's default drag ghost
            // is a snapshot of that, so it's nearly invisible. Use a dedicated, opaque
            // ghost element instead so the drag is clearly visible against the timeline.
            if (dragGhostRef.current) {
              e.dataTransfer.setDragImage(dragGhostRef.current, 20, 20);
            }
            onDragCutStart?.();
          }}
          onClick={onDragCutStart ? onTrackClick : undefined}
          className={onDragCutStart ? "absolute top-0 h-full cursor-grab active:cursor-grabbing" : "absolute top-0 h-full pointer-events-none"}
          style={{
            left: `${inPct}%`,
            width: `${outPct - inPct}%`,
            background: "rgba(255,138,101,0.22)",
            zIndex: 3,
          }}
        />

        {/* #42: footage being removed from the saved cut — red tint over the dimmed region, z-3 */}
        {[removedIn, removedOut].map((r, i) => r && (
          <div
            key={`removed-${i}`}
            data-testid={i === 0 ? "trim-removed-in" : "trim-removed-out"}
            className="absolute top-0 h-full pointer-events-none"
            style={{ left: `${r.left}%`, width: `${r.width}%`, background: "rgba(248,113,113,0.30)", zIndex: 3 }}
          />
        ))}

        {/* Playhead — 4px line + downward triangle pip at top — z-10 */}
        <div
          className="absolute top-0 h-full pointer-events-none"
          style={{ left: `${playheadPct}%`, zIndex: 10, transform: "translateX(-50%)", display: hidePlayhead ? "none" : undefined }}
        >
          {/* Downward triangle pip above track */}
          <div
            className="absolute left-1/2 -translate-x-1/2"
            style={{
              top: -8,
              width: 0,
              height: 0,
              borderLeft: "5px solid transparent",
              borderRight: "5px solid transparent",
              borderTop: "7px solid rgba(255,255,255,0.8)",
            }}
          />
          {/* 4px vertical line */}
          <div className="w-1 h-full bg-white/80 rounded-full" />
        </div>

        {/* IN handle — z-20 */}
        <div
          className="absolute top-0 h-full w-3 bg-[#FF8A65] rounded-sm cursor-ew-resize flex items-center justify-center touch-none hover:bg-[#ff9e7a] transition-colors"
          style={{ left: `calc(${inPct}% - 6px)`, zIndex: 20 }}
          data-testid="trim-handle-in"
          onPointerDown={(e) => onHandlePointerDown(e, "in")}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={onHandlePointerCancel}
          onClick={(e) => onHandleClick(e, "in")}
        >
          <div className="w-px h-5 bg-[#0a0a0a]/50 rounded-full" />
        </div>

        {/* OUT handle — z-20 */}
        <div
          className="absolute top-0 h-full w-3 bg-[#FF8A65] rounded-sm cursor-ew-resize flex items-center justify-center touch-none hover:bg-[#ff9e7a] transition-colors"
          style={{ left: `calc(${outPct}% - 6px)`, zIndex: 20 }}
          data-testid="trim-handle-out"
          onPointerDown={(e) => onHandlePointerDown(e, "out")}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={onHandlePointerCancel}
          onClick={(e) => onHandleClick(e, "out")}
        >
          <div className="w-px h-5 bg-[#0a0a0a]/50 rounded-full" />
        </div>
      </div>

      <p className="text-xs text-[#e5e5e5] mt-1.5 text-center">
        Click track to seek &middot; drag handles to trim &middot; saves on release
        {onCancel && <> &middot; Esc while dragging cancels</>}
      </p>

      {/* #9: dedicated drag-ghost element — see onDragStart above. Off-screen, reused
          across drags; opaque so it reads clearly against the film strip while dragging. */}
      {onDragCutStart && (
        <div
          ref={dragGhostRef}
          aria-hidden
          style={{
            position: "fixed",
            top: -1000,
            left: -1000,
            width: 120,
            height: 40,
            background: "rgba(255,138,101,0.92)",
            border: "2px solid #FF8A65",
            borderRadius: 6,
            pointerEvents: "none",
          }}
        />
      )}
    </div>
  );
}
