import { useState, useEffect, useRef, useCallback } from "react";
import { Play, Pause, ChevronLeft, ChevronRight, Trash2 } from "lucide-react";
import { useNavigate, useParams } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, confirm } from "@tauri-apps/plugin-dialog";
import type { Clip, ClipMeta, ProjectWithClips } from "@/types/project";
import { MediaPantry } from "@/components/trimmer/MediaPantry";
import { TrimBar } from "@/components/trimmer/TrimBar";
import { StickyFilmStrip, cardTextColor, type PositionedCard } from "@/components/StickyFilmStrip";
import { EditorShell } from "@/components/EditorShell";
import { useConfiguredTabs } from "@/hooks/useConfiguredTabs";
import { readTransitionConfig, readPlacedCards, savePlacedCards, reanchorEndCards, orderedCardRuns } from "@/utils/buildJobConfig";
import type { PlacedCard } from "@/utils/buildJobConfig";
import { effectiveFilmMs, CARD_PLAIN_MS } from "@/utils/filmDuration";
import {
  buildSequence,
  advanceSequenceClock,
  reconcile,
  mediaToFilm,
  itemToFilm,
  filmToItem,
  cardTimingAt,
  clipItem,
  clipRegionStartMs,
  type Sequence,
  type ClockState,
} from "@/utils/sequenceClock";
import { getRenderPref } from "@/utils/renderStore";
import { runSlotFade, rampVolumeDown, fadeKindFor } from "@/utils/filmCrossfade";
import { slotReady, slotStale, primeSlot, CARD_WAIT_MAX_MS } from "@/utils/filmSlot";
import { projectCache } from "@/utils/projectCache";
import { trimParkMs, trimUndoStore, type TrimSide, type TrimUndo } from "@/utils/trimEdit";

// U5c (Issue #2): fire-and-forget freeze-diagnostic trace. Appends to
// %TEMP%\rushcut\playback-trace.log via diag_log_cmd so the last playback events
// before an OS-level GPU TDR freeze survive on disk. Low-frequency, user-driven
// events only (never per-rVFC-frame). Diagnostic signature of a compositor/TDR
// stall: a "gate-start" line with no matching "gate-ok"/"gate-cap" after it.
// #278: longest a seek handover may wait for the clicked clip to present a frame before it is
// treated as a failed load (skipped), so playback can never stay frozen.
const SEEK_HANDOVER_TIMEOUT_MS = 6000;

function diagLog(line: string) {
  invoke("diag_log_cmd", { line }).catch(() => {});
}

// Pending "leave Trimmer" timers by project (see the unmount effect in Trimmer).
const pendingLeaveTimers = new Map<string, number>();

export default function Trimmer() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();

  const _cached = projectCache.get(projectId ?? "");
  const [clips, setClips] = useState<Clip[]>(_cached?.clips ?? []);
  const [loading, setLoading] = useState(!_cached);
  const [projectName, setProjectName] = useState(_cached?.name ?? "");
  // Fall back to first in-film clip if all clips are already include=1 (no pantry clips)
  const _firstSource = _cached?.clips.find(c => c.include === 0) ?? _cached?.clips.find(c => c.include === 1) ?? null;
  const [selectedClip, setSelectedClip] = useState<Clip | null>(_firstSource);
  const [inMs, setInMs] = useState(_firstSource?.in_ms ?? 0);
  const [outMs, setOutMs] = useState(_firstSource?.out_ms ?? _firstSource?.duration_ms ?? 0);
  const [currentMs, setCurrentMs] = useState(_firstSource?.in_ms ?? 0);
  const [filmActiveId, setFilmActiveId] = useState<string | null>(null);
  // #42: Film-view trim of the selected cut. Its own start/end values, kept apart from Clip
  // view's inMs/outMs (which belong to the source clip and are saved on every clip switch).
  const [filmTrim, setFilmTrim] = useState<{ cutId: string; inMs: number; outMs: number } | null>(null);
  const [trimUndo, setTrimUndo] = useState<TrimUndo | null>(() => trimUndoStore.get(projectId ?? ""));
  const trimDragRef = useRef<TrimSide | null>(null);          // which handle is being dragged
  const trimDragValRef = useRef<{ cutId: string; inMs: number; outMs: number } | null>(null); // newest dragged points
  const removedOnScreenRef = useRef<number | null>(null);     // film index of the cut on screen, just removed
  const selectedIdRef = useRef<string | null>(null);          // Clip view's clip, current across awaits
  const filmTrimOpenRef = useRef(false);                      // the trim bar is open on a cut
  filmTrimOpenRef.current = filmTrim !== null;
  const trimPreDragFilmMsRef = useRef(0);                      // where the player was when the drag began
  const trimSeekRef = useRef<{ want: number | null; busy: boolean }>({ want: null, busy: false });
  const trimParkRef = useRef<{ cutId: string; side: TrimSide } | null>(null); // park after the next clips change
  const trimSavingRef = useRef(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const volumeRef = useRef(0.8);
  const [videoCanPlay, setVideoCanPlay] = useState(false);
  const [sourceFailed, setSourceFailed] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [pendingAddCount, setPendingAddCount] = useState(0);

  const [viewMode, setViewMode] = useState<"clip" | "film">("clip");
  const [filmPlayIdx, setFilmPlayIdx] = useState(0);
  // #74/#150: when the playhead parks on a card region (manual seek OR natural auto-advance),
  // show the card colour over the preview. During natural playback the card AUTOPLAYS for
  // CARD_DUR_MS then continues on its own (#150 revision, live feedback: a card is a real
  // 3s clip in the render, so preview should mirror that, not require a manual click) —
  // isPlaying stays true throughout. A manual seek that lands on a card still just parks
  // (isPlaying false, no timer) — B-lite, unchanged. cardHold is the single source of truth
  // for "must not double-advance"; every legitimate exit path (the autoplay timer firing,
  // togglePlay's manual pause/resume during a card, seekFilmTo landing elsewhere, leaving
  // film mode) must clear it (and cardHoldTickerRef/cardHoldElapsedMs) back to null/0.
  const [cardHold, setCardHold] = useState<{ filmMs: number; color: string; text: string; subtitle: string; fadeInMs?: number } | null>(null);
  // The in-film index to promote to once a card hold set by advanceFilmClip ends (timer
  // fires, or the user manually skips ahead). null when nothing is pending (idle, or the
  // hold was set by a manual seek instead, which has no pending promotion).
  const pendingCardAdvanceIdxRef = useRef<number | null>(null);
  // #181: latest known in-film clip ids, kept current synchronously by add-cut so two
  // overlapping adds never see a stale list (reanchorEndCards needs the true film).
  const filmIdsRef = useRef<string[]>([]);
  // #184: cards still to auto-hold in the CURRENT run before the pending promotion.
  // advanceFilmClip fills this with run.slice(1) (card[0] is held immediately);
  // continueFromCardHold shifts one per hold and only promotes once it is empty.
  const pendingCardRunRef = useRef<PlacedCard[]>([]);
  // The autoplay-through-card countdown, as a ~100ms ticker (not a single setTimeout) so the
  // playhead/needle can visibly move across the hold instead of sitting frozen (#150 live
  // feedback: "the seeker keeps stopping" — a static freeze looked indistinguishable from
  // the old silent-stop bug). Stopping the ticker (pause) preserves cardHoldElapsedMs so
  // resuming continues from where it left off, not from a fresh 3s.
  const cardHoldTickerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cardHoldStartAtRef = useRef(0);
  const [cardHoldElapsedMs, setCardHoldElapsedMs] = useState(0);
  // true when the current cardHold was set by natural auto-advance (autoplay-through applies,
  // pause/resume is a normal toggle); false when set by a manual seek onto a card region
  // (B-lite park — pressing play just skips straight to the next clip, no countdown).
  const cardHoldAutoplayRef = useRef(false);
  const cardWaitingRef = useRef(false); // #305: the card is over, the next clip is still loading
  const mediaErrorRef = useRef<{ clipId: string; at: number; n: number } | null>(null); // #305
  const filmModeRef = useRef(false);
  const filmPlayIdxRef = useRef(0);
  const inFilmRef = useRef<Clip[]>([]);

  // #165 -- single authoritative sequence clock for the film-mode strip needle.
  // The clip-playback needle position no longer derives from
  // `filmPlayheadAtClip(...) + (currentMs - in_ms)` (which stepped BACKWARD ~xfadeMs
  // at every crossfade cut -- #164, because the within-clip offset ran the clip's
  // full un-telescoped length while the next clip's telescoped start was xfadeMs
  // earlier). Instead a `performance.now()`-anchored clock free-runs while a clip
  // plays and is drift-corrected against the <video>'s real media time; the needle
  // is a pure projection of it. The CARD-region needle is unchanged -- it still
  // rides `cardHoldElapsedMs` clamped to the card-region width (see filmPositionMs
  // below), because a 3s card hold maps onto a ~1.5s telescoped span and that
  // wall-clock-vs-telescoped remap is card-specific. Sequence rebuilt every render
  // from the same inputs the strip ruler uses, stashed in a ref for the rAF loop.
  const filmSeqRef = useRef<Sequence | null>(null);
  const seqClockRef = useRef<ClockState>({ seqTimeMs: 0, lastSampleMs: 0 });
  const seqVisibleRef = useRef(true);
  const seqRafRef = useRef<number | null>(null);
  const seqNeedleWriteRef = useRef(0);
  const [seqNeedleMs, setSeqNeedleMsRaw] = useState(0);
  // #174 Gate 3 (#10): DEV one-writer guard, mirrored from Sound.tsx. Every needle
  // write goes through this with an owner tag; a write from outside the allowlist
  // is the #164/#166 "second writer" regression. The union type enforces it at
  // compile time; the runtime check catches a JS-level bypass.
  const SEQ_NEEDLE_OWNERS = ["raf", "reconcile", "anchor", "cardTicker", "stop"] as const;
  function setSeqNeedle(ms: number, owner: (typeof SEQ_NEEDLE_OWNERS)[number]) {
    if (import.meta.env.DEV && !SEQ_NEEDLE_OWNERS.includes(owner)) {
      // eslint-disable-next-line no-console
      console.error(`[trimmer] seqNeedleMs written by unexpected owner: ${owner}`);
    }
    setSeqNeedleMsRaw(ms);
  }
  // Mirrors used by the rAF loop / reconcile without re-subscribing every render.
  const isPlayingRef = useRef(false);
  const cardHoldRef = useRef(false);
  // #197: with a crossfade/dip the film preview runs on the RULER's clock -- the next element
  // starts when the ruler says the current one ends (one overlap before its full played length)
  // and the outgoing clip keeps playing under the fade, like the render. Before this the needle
  // parked for the overlap at every cut / card end and the preview ran longer than the film.
  const slotFadeCancelRef = useRef<(() => void) | null>(null);   // running slot-to-slot fade
  const slotFadeFinishRef = useRef<(() => void) | null>(null);   // runs that fade's end-of-fade steps now (pause outgoing, preload, ...)
  const advanceFiredIdxRef = useRef(-1);                          // clip idx whose end-of-clip advance already fired
  const advanceRef = useRef<(viaClock?: boolean) => void>(() => {}); // latest advanceFilmClip for the rAF loop
  const tailPauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tailRampCancelRef = useRef<(() => void) | null>(null); // audio ramp-down of a clip tail playing under a card
  const fadingCardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCardFaceRef = useRef<{ color: string; text: string; subtitle: string } | null>(null);
  const [fadingCard, setFadingCard] = useState<{ color: string; text: string; subtitle: string; ms: number } | null>(null);
  const currentPlaybackRateRef = useRef(1);

  // Dual-buffer film playback: two persistent video elements, ping-pong between them
  const filmVideoARef = useRef<HTMLVideoElement>(null);
  const filmVideoBRef = useRef<HTMLVideoElement>(null);
  const activeFilmSlotRef = useRef<"a" | "b">("a");
  // Incremented each time loadIntoSlot runs for a slot — invalidates stale rVFC callbacks
  const slotGenRef = useRef<{ a: number; b: number }>({ a: 0, b: 0 });
  // #315: the entry load of Trim Film (loadIntoSlot with shouldPlay=false) that is still revealing.
  const filmEntryLoadRef = useRef<{ slot: "a" | "b"; gen: number; at: number } | null>(null);
  function filmEntryLoadPending(): boolean {
    const t = filmEntryLoadRef.current;
    return !!t
      && slotGenRef.current[t.slot] === t.gen
      && filmModeRef.current
      && performance.now() - t.at < 5000;
  }
  // #90/#97: persistent note shown when a Film-mode clip's proxy is missing/corrupt and we
  // fell back to the source file (ported from Sound.tsx #51). Cleared when that clip's
  // proxy-progress event fires or the user dismisses it — no auto-dismiss timer.
  const [proxyFallbackClipId, setProxyFallbackClipId] = useState<string | null>(null);
  const proxyFallbackClipIdRef = useRef<string | null>(null);
  useEffect(() => { proxyFallbackClipIdRef.current = proxyFallbackClipId; }, [proxyFallbackClipId]);

  // Dual-buffer clip preview (#10): two persistent video elements for clip mode, same
  // ping-pong pattern as the film engine — keeps the outgoing frame visible while the
  // next clip decodes, so Prev/Next/pantry switches never flash black.
  const clipVideoARef = useRef<HTMLVideoElement>(null);
  const clipVideoBRef = useRef<HTMLVideoElement>(null);
  const activeClipSlotRef = useRef<"a" | "b">("a");
  const clipSlotGenRef = useRef<{ a: number; b: number }>({ a: 0, b: 0 });
  // Set by handlers (e.g. handleFilmSelect) to override the load seek target before
  // setSelectedClip fires the load effect; consumed + cleared by that effect.
  const pendingClipStartMsRef = useRef<number | null>(null);

  const videoContainerRef = useRef<HTMLDivElement>(null);
  const [videoHeight, setVideoHeight] = useState<number | null>(null);
  const resizeDragRef = useRef<{ startY: number; startH: number } | null>(null);
  const isSaving = useRef(false);
  const generatingProxyRef = useRef<Set<string>>(new Set());
  // #29: the proxy-progress listener is registered once (deps [projectId]) and so
  // cannot read live `sourceFailed` state. This ref mirrors it so the listener can
  // decide adopt (recovery) vs defer (healthy) without a stale closure.
  const sourceFailedRef = useRef(false);
  // U4d: fire the background zoom warm at most once per Trimmer session (per mount).
  // Project entry is the earliest chokepoint to warm a re-render's zoom cache.

  // Seek-in-progress flag: suppresses onTimeUpdate from overwriting setCurrentMs while
  // the browser is still seeking (prevents the playhead "jump forward then back" stutter).
  const isSeekingRef = useRef(false);
  // #278: a cross-clip seek during playback is loading its target clip into the other slot. While
  // set, the old clip is paused and frozen on screen, the clock holds at the click, and nothing
  // (rAF advance, timeupdate, reconcile, the old element's pause event) may act on the old clip.
  // Cleared by the reveal, a newer seek, film-mode exit, unmount, or a load failure.
  const seekPendingRef = useRef<{ targetFilmMs: number; idx: number; slot: "a" | "b"; gen: number; reload: (srcUrl: string) => void } | null>(null);
  // #42: a cross-clip seek made while paused (a strip click, the park after a trim) that has not
  // shown its frame yet. Play pressed meanwhile calls `promote`, which turns it into a seek during
  // playback (seekPendingRef, #278): needle held, watchdog, failure handling. The old slot is never
  // started (pre-fix it played the hidden clip and the reveal paused it again).
  const pausedSeekRef = useRef<{ slot: "a" | "b"; gen: number; promote: () => void; reload: (srcUrl: string) => void } | null>(null);

  useEffect(() => {
    if (!projectId) return;
    invoke<ProjectWithClips>("get_project", { projectId })
      .then((data) => {
        projectCache.set(projectId, { name: data.project.name, clips: data.clips });
        setClips(data.clips);
        setProjectName(data.project.name);
        // Fall back to first in-film clip if all clips are already include=1 (no pantry clips)
        const firstSource = data.clips.find(c => c.include === 0) ?? data.clips.find(c => c.include === 1) ?? null;
        if (firstSource) {
          setSelectedClip(firstSource);
          setInMs(firstSource.in_ms ?? 0);
          setOutMs(firstSource.out_ms ?? firstSource.duration_ms);
          setCurrentMs(firstSource.in_ms ?? 0);
        }
        const anyWork = data.clips.some((c) => !c.thumbnail_data || (c.has_audio && !c.waveform_data));
        if (anyWork) {
          // lowPriority: Upload's own low-priority batch may still be running; a normal-priority
          // call would join it with two more encoders while the user trims (#327).
          invoke("generate_proxies_cmd", { projectId, lowPriority: true }).catch(() => {});
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [projectId]);

  // Batch N: background proxy pre-gen trigger.
  // On unmount (user leaves Trimmer by any path — bottom tab, Home, back),
  // fire-and-forget generate_proxies_cmd with lowPriority. Rust selects only
  // include=1 clips with proxy_status != 'done' — JS sends no clip list.
  // React StrictMode (dev builds) mounts, unmounts and remounts, so a cleanup that calls straight
  // away fired on every open. The call is deferred 200 ms and cancelled if the effect runs again
  // for the same project; a real leave still invokes it once.
  useEffect(() => {
    if (!projectId) return;
    const pending = pendingLeaveTimers.get(projectId);
    if (pending !== undefined) {
      window.clearTimeout(pending);
      pendingLeaveTimers.delete(projectId);
    }
    return () => {
      const timer = window.setTimeout(() => {
        pendingLeaveTimers.delete(projectId);
        invoke("generate_proxies_cmd", { projectId, lowPriority: true }).catch(() => {});
      }, 200);
      pendingLeaveTimers.set(projectId, timer);
    };
  }, [projectId]);

  // #327: while anything plays or seeks here, ask Rust to hold background media work (proxy
  // encodes are suspended, thumbnails and waveforms wait). The hold lapses by itself 3 s after
  // the last message, so nothing is sent after a pause. Sends are throttled to one per 500 ms.
  useEffect(() => {
    let lastSent = 0;
    const send = (active: boolean) => {
      const now = Date.now();
      if (active && now - lastSent < 500) return;
      lastSent = now;
      invoke("hold_background_work_cmd", { active }).catch(() => {});
    };
    const onMediaEvent = (e: Event) => { if (e.target instanceof HTMLVideoElement) send(true); };
    const types = ["play", "playing", "seeking"];
    types.forEach((t) => document.addEventListener(t, onMediaEvent, true));
    const timer = window.setInterval(() => {
      const videoPlaying = Array.from(document.querySelectorAll("video")).some((v) => !v.paused && !v.ended && !v.error);
      if (videoPlaying || isPlayingRef.current || trimDragRef.current) send(true);
    }, 1000);
    return () => {
      types.forEach((t) => document.removeEventListener(t, onMediaEvent, true));
      window.clearInterval(timer);
      lastSent = 0;
      send(false);
    };
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let unlisten: (() => void) | undefined;
    listen<{ projectId: string; clipId: string; thumbnailData: string }>(
      "thumbnail-progress",
      (ev) => {
        if (ev.payload.projectId !== projectId) return;
        setClips((prev) =>
          prev.map((c) =>
            c.id === ev.payload.clipId ? { ...c, thumbnail_data: ev.payload.thumbnailData } : c
          )
        );
      }
    ).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    let unlisten: (() => void) | undefined;
    listen<{ projectId: string; clipId: string; waveformData: string }>(
      "waveform-progress",
      (ev) => {
        if (ev.payload.projectId !== projectId) return;
        setClips((prev) =>
          prev.map((c) =>
            c.id === ev.payload.clipId ? { ...c, waveform_data: ev.payload.waveformData } : c
          )
        );
        setSelectedClip((prev) =>
          prev && prev.id === ev.payload.clipId
            ? { ...prev, waveform_data: ev.payload.waveformData }
            : prev
        );
      }
    ).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    let unlisten: (() => void) | undefined;
    listen<{ projectId: string; clipId: string; winPath: string }>(
      "proxy-progress",
      (ev) => {
        if (ev.payload.projectId !== projectId) return;
        const { clipId, winPath } = ev.payload;
        setClips((prev) =>
          prev.map((c) => c.id === clipId ? { ...c, proxy_path: winPath } : c)
        );
        if (proxyFallbackClipIdRef.current === clipId) {
          setProxyFallbackClipId(null);
        }
        setSelectedClip((prev) => {
          if (!prev || prev.id !== clipId) return prev;
          // #29: only swap the in-view clip's src when its source actually FAILED
          // (recovery/upgrade). For a healthy clip, defer adoption — mutating
          // proxy_path here changes the bound <video src> and forces a mid-view
          // abort+reload that re-seeks to in_ms. The clips-array update above keeps
          // the proxy, so re-selecting this clip later picks it up.
          if (sourceFailedRef.current) {
            diagLog(`proxy adopt (recovery) id=${clipId}`);
            setSourceFailed(false);
            return { ...prev, proxy_path: winPath };
          }
          diagLog(`proxy defer (healthy) id=${clipId}`);
          return prev;
        });
      }
    ).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, [projectId]);

  useEffect(() => {
    volumeRef.current = volume;
    if (clipVideoARef.current) clipVideoARef.current.volume = volume;
    if (clipVideoBRef.current) clipVideoBRef.current.volume = volume;
    if (filmVideoARef.current) filmVideoARef.current.volume = volume;
    if (filmVideoBRef.current) filmVideoBRef.current.volume = volume;
  }, [volume]);

  // #29: keep sourceFailedRef in sync for the once-registered proxy-progress listener.
  useEffect(() => { sourceFailedRef.current = sourceFailed; }, [sourceFailed]);

  // All four slots (film A/B + clip A/B) start hidden; visibility is managed imperatively
  // via setSlotVisible / setClipSlotVisible (avoids the React async-paint opacity race).
  useEffect(() => {
    if (filmVideoARef.current) { filmVideoARef.current.style.opacity = "0"; filmVideoARef.current.style.pointerEvents = "none"; }
    if (filmVideoBRef.current) { filmVideoBRef.current.style.opacity = "0"; filmVideoBRef.current.style.pointerEvents = "none"; }
    if (clipVideoARef.current) { clipVideoARef.current.style.opacity = "0"; clipVideoARef.current.style.pointerEvents = "none"; }
    if (clipVideoBRef.current) { clipVideoBRef.current.style.opacity = "0"; clipVideoBRef.current.style.pointerEvents = "none"; }
  }, []);

  // Drive every clip-mode switch (Prev/Next, MediaPantry, film-clip review, initial mount,
  // proxy-arrival) through one central load path. Skipped while film mode owns the slots.
  useEffect(() => {
    if (!selectedClip || filmModeRef.current) return;
    const startMs = pendingClipStartMsRef.current ?? undefined;
    pendingClipStartMsRef.current = null;
    diagLog(`clip-switch id=${selectedClip.id} start=${startMs ?? "in_ms"}`);
    loadClipIntoSlot(selectedClip, startMs);
  }, [selectedClip?.id, selectedClip?.proxy_path]); // eslint-disable-line react-hooks/exhaustive-deps

  const clip = selectedClip;
  selectedIdRef.current = selectedClip?.id ?? null;

  const saveCurrentClip = useCallback(async () => {
    if (!clip || !projectId || isSaving.current) return;
    // #42: the selected clip can be a cut that was just removed from the film: nothing to save, and
    // the save would reject ("Clip not found") and block every later clip switch.
    if (!clips.some((c) => c.id === clip.id)) return;
    isSaving.current = true;
    try {
      console.log("[trimmer] save clip trim", clip.id, { inMs, outMs });
      await invoke("update_clip_trim_cmd", {
        clipId: clip.id,
        inMs: inMs > 0 ? inMs : null,
        outMs: outMs < clip.duration_ms ? outMs : null,
      });
      const newInMs = inMs > 0 ? inMs : null;
      setClips((prev) =>
        prev.map((c) =>
          c.id === clip.id
            ? { ...c, in_ms: newInMs, out_ms: outMs < clip.duration_ms ? outMs : null }
            : c
        )
      );
    } finally {
      isSaving.current = false;
    }
  }, [clip, clips, projectId, inMs, outMs]);

  async function handlePantrySelect(newClip: Clip) {
    // #177: a deliberate pantry click in film mode wins over the playback-following highlight:
    // leave film mode (the viewMode effect pauses film playback) and open the clip paused.
    const fromFilm = viewMode === "film";
    if (newClip.id === clip?.id) {
      if (fromFilm) setViewMode("clip");
      return;
    }
    await saveCurrentClip();
    // The clip-load effect skips while filmModeRef is set; it is cleared by the viewMode effect
    // only AFTER that load effect ran in the same commit, so clear it here or the clip never loads.
    if (fromFilm) filmModeRef.current = false;
    setSelectedClip(newClip);
    setInMs(newClip.in_ms ?? 0);
    setOutMs(newClip.out_ms ?? newClip.duration_ms);
    setCurrentMs(newClip.in_ms ?? 0);
    setFilmActiveId(null);
    setIsPlaying(false);
    setVideoCanPlay(false);
    setSourceFailed(false);
    generatingProxyRef.current.delete(newClip.id);
    if (fromFilm) setViewMode("clip");
  }

  async function handleNav(dir: -1 | 1) {
    if (!clip) return;
    const sourceClips = clips.filter(c => c.include === 0);
    const effectiveId = clip.include === 0 ? clip.id
      : sourceClips.find(sc => sc.local_path === clip.local_path)?.id;
    const idx = sourceClips.findIndex((c) => c.id === effectiveId);
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= sourceClips.length) return;
    await saveCurrentClip();
    const next = sourceClips[nextIdx];
    setSelectedClip(next);
    setInMs(next.in_ms ?? 0);
    setOutMs(next.out_ms ?? next.duration_ms);
    setCurrentMs(next.in_ms ?? 0);
    setFilmActiveId(null);
    setIsPlaying(false);
    setVideoCanPlay(false);
    setSourceFailed(false);
    generatingProxyRef.current.delete(next.id);
  }

  // #40: append new source clips to the pantry without leaving Trimmer. Mirrors Upload.tsx's
  // handlePickFiles (open -> probe_files) but calls add_clips_cmd (existing-project append,
  // server-side dedupe by local_path) instead of create_project.
  async function handleAddClips() {
    if (!projectId) return;
    try {
      const selected = await open({
        multiple: true,
        filters: [{ name: "Video", extensions: ["mp4", "mov", "mkv", "avi", "mts", "MP4", "MOV", "MKV"] }],
      });
      if (!selected) return;
      const allPaths = Array.isArray(selected) ? selected : [selected];
      if (allPaths.length === 0) return;
      // Filter out files already in this project's pantry BEFORE probing -- probing is the
      // slow step (ffprobe + thumbnail), so a duplicate should never trigger a skeleton tile
      // or cost any processing time (#133 follow-up: user found the old flow silently probed
      // and then dropped duplicates after the fact, with no visible reason).
      const existingPaths = new Set(clips.map((c) => c.local_path));
      const duplicateCount = allPaths.filter((p) => existingPaths.has(p)).length;
      const paths = allPaths.filter((p) => !existingPaths.has(p));
      if (duplicateCount > 0) {
        setToast(
          duplicateCount === 1
            ? "Already in this project — 1 file skipped"
            : `Already in this project — ${duplicateCount} files skipped`
        );
        setTimeout(() => setToast(null), 2500);
      }
      if (paths.length === 0) return;
      setPendingAddCount(paths.length);
      try {
        const metas = await invoke<ClipMeta[]>("probe_files", { paths });
        if (metas.length === 0) return;
        const newClips = await invoke<Clip[]>("add_clips_cmd", { projectId, clips: metas });
        const skippedCount = metas.length - newClips.length;
        if (skippedCount > 0) {
          // add_clips_cmd dedupes server-side by local_path (src-tauri/src/lib.rs add_clips_cmd)
          // and silently drops duplicates -- surface it so a picked file that's already in the
          // pantry doesn't look like the click did nothing (#133 follow-up).
          setToast(
            skippedCount === 1
              ? "Already in this project — 1 file skipped"
              : `Already in this project — ${skippedCount} files skipped`
          );
          setTimeout(() => setToast(null), 2500);
        }
        if (newClips.length === 0) return;
        const next = [...clips, ...newClips];
        setClips(next);
        projectCache.set(projectId, { name: projectName, clips: next });
        // Boost priority: user explicitly asked for these clips mid-session, unlike Upload's
        // initial bulk import which defers (lowPriority) — see rust-tauri.md's "one
        // normal-priority boost per project" guard, which already covers concurrent-call safety.
        // allClips: true is REQUIRED here -- generate_proxies_cmd's default (allClips omitted/false)
        // only encodes include=1 (film) clips; newly-added pantry rows are include=0 and would
        // never get proxied without this flag (confirmed via a real invoke() test that left
        // proxy_status null for 90s straight -- see docs/LEARNINGS.md Proxy entry 2026-07-16).
        invoke("generate_proxies_cmd", { projectId, allClips: true }).catch(() => {});
      } finally {
        setPendingAddCount(0);
      }
    } catch (err) {
      console.error("[trimmer] add clips failed", err);
    }
  }

  // #40: right-click "Remove from project" on a pantry (include=0) tile. Cut rows (include=1)
  // clone their metadata at creation time (no FK to the source row), so this never affects
  // any clip already in the film. If the removed clip is the one currently loaded for review,
  // fall back to the next pantry source (or first in-film clip) — same pattern as
  // handleNav/handlePantrySelect, NOT handleDeleteCut (which only manages film playback index).
  async function handleRemovePantryClip(pantryClip: Clip) {
    // Competitor precedent (Premiere) surfaces whether the clip has timeline work before
    // removal — cuts made from this source are unaffected (they clone their own data, no
    // FK back to the source row), but the user should know they exist before losing the
    // ability to re-trim from this pantry tile.
    const cutCount = clips.filter(c => c.include === 1 && c.local_path === pantryClip.local_path).length;
    const message = cutCount > 0
      ? `Remove this clip from the project? It has ${cutCount} cut${cutCount !== 1 ? "s" : ""} already in your film — those won't be affected, but you won't be able to re-trim from this source afterward.`
      : "Remove this clip from the project?";
    const ok = await confirm(message);
    if (!ok) return;

    const isCurrentlySelected = clip?.id === pantryClip.id;
    const remainingSourceClips = clips.filter(c => c.include === 0 && c.id !== pantryClip.id);
    const remainingInFilm = clips
      .filter(c => c.include === 1 && c.id !== pantryClip.id)
      .sort((a, b) => a.sort_order - b.sort_order);
    const next = clips.filter(c => c.id !== pantryClip.id);

    setClips(next);
    if (projectId) projectCache.set(projectId, { name: projectName, clips: next });

    if (isCurrentlySelected) {
      const fallback = remainingSourceClips[0] ?? remainingInFilm[0] ?? null;
      setSelectedClip(fallback);
      setInMs(fallback?.in_ms ?? 0);
      setOutMs(fallback ? (fallback.out_ms ?? fallback.duration_ms) : 0);
      setCurrentMs(fallback?.in_ms ?? 0);
      setFilmActiveId(null);
      setIsPlaying(false);
      setVideoCanPlay(false);
      setSourceFailed(false);
      if (fallback) generatingProxyRef.current.delete(fallback.id);
    }

    try {
      await invoke("delete_clip_cmd", { clipId: pantryClip.id });
    } catch (err) {
      console.error("[trimmer] remove pantry clip failed, rolling back", err);
      setClips(prev => [...prev, pantryClip]);
    }
  }

  // #181: re-anchor end cards before a clip just appended to the film end (cards are
  // positional; see reanchorEndCards). Reads the saved cards, so it needs no live state.
  function holdEndCardsBefore(newClipId: string, appendedAtEnd: boolean) {
    if (!projectId) return;
    const before = filmIdsRef.current;
    filmIdsRef.current = [...before, newClipId];
    if (!appendedAtEnd) return;
    const cards = readPlacedCards(projectId);
    const next = reanchorEndCards(cards, before, newClipId);
    if (next !== cards) savePlacedCards(projectId, next);
  }

  async function handleAddCutForClip(targetClip: Clip, cutInMs: number, cutOutMs: number) {
    const isDuplicate = clips.some(
      c =>
        c.include === 1 &&
        c.local_path === targetClip.local_path &&
        (c.in_ms ?? 0) === cutInMs &&
        (c.out_ms ?? c.duration_ms) === cutOutMs
    );
    if (isDuplicate) {
      setToast("Already added — adjust handles to add a different cut");
      setTimeout(() => setToast(null), 2500);
      return;
    }
    const sourceRow = clips.find(c => c.include === 0 && c.local_path === targetClip.local_path);
    const sourceId = sourceRow?.id ?? targetClip.id;
    try {
      const newCut = await invoke<Clip>("add_clip_cut_cmd", {
        projectId,
        sourceClipId: sourceId,
        inMs: cutInMs > 0 ? cutInMs : null,
        outMs: cutOutMs < targetClip.duration_ms ? cutOutMs : null,
      });
      setClips(prev => [...prev, newCut]);
      holdEndCardsBefore(newCut.id, true); // #181: appended cut must not jump past an end card
      // #11: a fresh cut clones the source's thumbnail (the 1s frame). Re-extract at the
      // cut's own in-point so the film-strip tile shows the cut's true start frame.
      invoke("regenerate_thumbnail_at_cmd", {
        projectId,
        clipId: newCut.id,
        localPath: newCut.local_path,
        atMs: newCut.in_ms ?? 0,
      }).catch(() => {});
    } catch (err) {
      console.error("[trimmer] add cut failed", err);
    }
  }

  // #9: drag a trimmed cut from TrimBar and drop it at a specific position on the film
  // strip. Reuses add_clip_cut_cmd (appends) then splices the new cut into the desired
  // position and renumbers sort_order — the same merge/persist logic handleReorder already
  // uses, so no new Rust command is needed. Treated as one logical transaction: if the
  // reorder call fails, the whole add is rolled back (delete the cut + restore state) so
  // the user never ends up with a clip silently misplaced at the end instead of where dropped.
  async function handleDropCutAtIndex(insertIndex: number) {
    if (!selectedClip || viewMode !== "clip") return;
    if (outMs - inMs < 100) return; // no-op: no meaningful trim selection to drop

    const isDuplicate = clips.some(
      c =>
        c.include === 1 &&
        c.local_path === selectedClip.local_path &&
        (c.in_ms ?? 0) === inMs &&
        (c.out_ms ?? c.duration_ms) === outMs
    );
    if (isDuplicate) {
      setToast("Already added — adjust handles to add a different cut");
      setTimeout(() => setToast(null), 2500);
      return;
    }

    const sourceRow = clips.find(c => c.include === 0 && c.local_path === selectedClip.local_path);
    const sourceId = sourceRow?.id ?? selectedClip.id;
    const previous = clips;

    let newCut: Clip;
    try {
      newCut = await invoke<Clip>("add_clip_cut_cmd", {
        projectId,
        sourceClipId: sourceId,
        inMs: inMs > 0 ? inMs : null,
        outMs: outMs < selectedClip.duration_ms ? outMs : null,
      });
    } catch (err) {
      console.error("[trimmer] drop-add cut failed", err);
      return;
    }

    // Splice the new cut into the desired position among in-film clips, merge back into
    // the full clips array, and renumber sort_order = full-array index (mirrors handleReorder).
    const withNewCut = [...clips, newCut];
    const inFilmIds = withNewCut.filter(c => c.include === 1).sort((a, b) => a.sort_order - b.sort_order).map(c => c.id);
    const orderedInFilmIds = inFilmIds.filter(id => id !== newCut.id);
    const clamped = Math.max(0, Math.min(insertIndex, orderedInFilmIds.length));
    orderedInFilmIds.splice(clamped, 0, newCut.id);

    const orderSet = new Set(orderedInFilmIds);
    const byId = new Map(withNewCut.map((c) => [c.id, c]));
    const reorderedFilm = orderedInFilmIds.map((id) => byId.get(id)!);
    let k = 0;
    const merged = withNewCut.map((c) => (orderSet.has(c.id) ? reorderedFilm[k++] : c));
    const next = merged.map((c, i) => ({ ...c, sort_order: i }));

    // #181: re-anchor BEFORE setClips so the strip never renders the card past the new cut.
    const cardsBeforeDrop = projectId ? readPlacedCards(projectId) : [];
    const filmIdsBeforeDrop = filmIdsRef.current;
    holdEndCardsBefore(newCut.id, insertIndex >= orderedInFilmIds.length - 1);
    setClips(next);
    if (projectId) projectCache.set(projectId, { name: projectName, clips: next });

    try {
      await invoke("reorder_clips_cmd", { clipIds: next.map((c) => c.id) });
    } catch (err) {
      console.error("[trimmer] drop-add reorder failed, rolling back whole add", err);
      setClips(previous);
      if (projectId) { projectCache.set(projectId, { name: projectName, clips: previous }); savePlacedCards(projectId, cardsBeforeDrop); }
      filmIdsRef.current = filmIdsBeforeDrop;
      invoke("delete_clip_cmd", { clipId: newCut.id }).catch(() => {});
      return;
    }

    invoke("regenerate_thumbnail_at_cmd", {
      projectId,
      clipId: newCut.id,
      localPath: newCut.local_path,
      atMs: newCut.in_ms ?? 0,
    }).catch(() => {});
  }

  async function handleDeleteCut(cutClip: Clip) {
    // Clamp filmPlayIdx against the post-delete in-film list before setClips fires async.
    // setClips is async — `clips`/`inFilm` are still pre-delete in this render cycle, so
    // derive the new in-film list locally (mirrors handleReorder pattern).
    const newClips = clips.filter(c => c.id !== cutClip.id);
    const newInFilm = newClips.filter(c => c.include === 1).sort((a, b) => a.sort_order - b.sort_order);
    const currentId = inFilm[filmPlayIdx]?.id;
    const newIdx = currentId ? newInFilm.findIndex(c => c.id === currentId) : -1;
    if (newIdx >= 0) {
      if (newIdx !== filmPlayIdx) {
        setFilmPlayIdx(newIdx);
        filmPlayIdxRef.current = newIdx;
      }
    } else {
      const clamped = Math.max(0, newInFilm.length - 1);
      setFilmPlayIdx(clamped);
      filmPlayIdxRef.current = clamped;
    }

    // #42: the cut on screen, or the one a jump is still loading, was removed: stop, and show the cut
    // that took its place (see the [clips] effect). Otherwise the player goes on showing the removed
    // cut, or brings it up a moment later, under the next cut's name.
    const loadingSlot = (pausedSeekRef.current ?? seekPendingRef.current)?.slot ?? null;
    const inPlayer = [activeFilmSlotRef.current, loadingSlot].some((sl) => sl !== null && getFilmVideo(sl)?.dataset.clipId === cutClip.id);
    if (viewMode === "film" && inPlayer) {
      pauseFilmForTrim();
      dropPendingSeek();
      removedOnScreenRef.current = inFilm.findIndex((c) => c.id === cutClip.id);
    }
    setClips(prev => prev.filter(c => c.id !== cutClip.id));
    // #42: a removed cut takes its trim selection, any drag on it and its undo point with it.
    if (filmTrim?.cutId === cutClip.id) {
      endTrimDrag();
      setFilmTrim(null);
    }
    if (projectId) { trimUndoStore.forgetCut(projectId, cutClip.id); setTrimUndo(trimUndoStore.get(projectId)); }
    try {
      await invoke("delete_clip_cmd", { clipId: cutClip.id });
    } catch (err) {
      console.error("[trimmer] delete cut failed, rolling back", err);
      setClips(prev => [...prev, cutClip]);
    }
  }

  // Reorder film clips (drag-to-reorder on StickyFilmStrip). The arg is the new order of the
  // in-film clip ids. Merge it back into the full clips array (film clips keep their slots,
  // reordered among themselves) and renumber every sort_order = its full-array index — matching
  // reorder_clips_cmd. The local renumber is required because StickyFilmStrip sorts by sort_order,
  // not array order.
  async function handleReorder(orderedInFilmIds: string[]) {
    const previous = clips;
    const orderSet = new Set(orderedInFilmIds);
    const byId = new Map(clips.map((c) => [c.id, c]));
    const reorderedFilm = orderedInFilmIds.map((id) => byId.get(id)!);
    let k = 0;
    const merged = clips.map((c) => (orderSet.has(c.id) ? reorderedFilm[k++] : c));
    const next = merged.map((c, i) => ({ ...c, sort_order: i }));

    // filmPlayIdx is an integer index into inFilm. After reorder, inFilm changes order but
    // the integer stays fixed, so inFilm[filmPlayIdx] points to the wrong clip. Correct it
    // by finding the currently-playing clip by ID in the new order.
    const currentlyPlayingId = inFilm[filmPlayIdx]?.id;
    if (currentlyPlayingId) {
      const newInFilm = next.filter(c => c.include === 1).sort((a, b) => a.sort_order - b.sort_order);
      const newIdx = newInFilm.findIndex(c => c.id === currentlyPlayingId);
      if (newIdx >= 0 && newIdx !== filmPlayIdx) {
        setFilmPlayIdx(newIdx);
        filmPlayIdxRef.current = newIdx;
      }
    }

    setClips(next);
    if (projectId) projectCache.set(projectId, { name: projectName, clips: next });
    try {
      await invoke("reorder_clips_cmd", { clipIds: next.map((c) => c.id) });
    } catch (err) {
      console.error("[trimmer] reorder failed, rolling back", err);
      setClips(previous);
      if (projectId) projectCache.set(projectId, { name: projectName, clips: previous });
    }
  }

  // U5a: handle drag updates the marker only — it must NOT seek/reset the video playhead.
  // (Clicking a handle still seeks, via TrimBar's click handler -> onSeek -> handleSeek.)
  function handleInChange(ms: number) {
    setInMs(ms);
  }

  function handleOutChange(ms: number) {
    setOutMs(ms);
  }

  function handleSeek(ms: number) {
    diagLog(`clip-seek ms=${ms} playing=${isPlaying}`);
    isSeekingRef.current = true;
    const v = activeClipVideo();
    if (v) v.currentTime = ms / 1000;
    setCurrentMs(ms);
    // U5a: if already playing, continue playing after seek. If paused, stay paused.
    if (isPlaying && videoCanPlay && v) {
      v.play().then(() => setIsPlaying(true)).catch(() => {});
    }
  }

  // Only invoked from Clip mode (see onSelectClip below) — Film mode keeps its own job of
  // reviewing assembled film position and does not silently switch the user into clip review.
  async function handleFilmSelect(filmClip: Clip) {
    const sourceRow = clips.find(c => c.include === 0 && c.local_path === filmClip.local_path);
    const workClip = sourceRow ?? filmClip;
    const startMs = filmClip.in_ms ?? 0;
    if (workClip.id !== clip?.id) {
      await saveCurrentClip();
      // Hand the film-cut's in-point to the load effect so the dual-buffer seeks there
      // (the source row's stored in_ms can differ from this specific cut's).
      pendingClipStartMsRef.current = startMs;
      setSelectedClip(workClip);
      setIsPlaying(false);
      setVideoCanPlay(false);
      setSourceFailed(false);
      generatingProxyRef.current.delete(workClip.id);
    } else {
      // Same source already loaded — no reload, just seek the active slot.
      const v = activeClipVideo();
      if (v) v.currentTime = startMs / 1000;
    }
    setInMs(filmClip.in_ms ?? 0);
    setOutMs(filmClip.out_ms ?? filmClip.duration_ms);
    setCurrentMs(startMs);
    setFilmActiveId(filmClip.id);
  }

  // ── #42: trimming the selected cut in Film view ────────────────────────────────────────
  const cutStartMs = (c: Clip) => c.in_ms ?? 0;
  const cutEndMs = (c: Clip) => c.out_ms ?? c.duration_ms;

  function showTrimToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 4000);
  }

  /** Stop film playback (including a card hold) so a trim edit is never racing the player. */
  function pauseFilmForTrim() {
    stopCardHoldTicker();
    cardHoldAutoplayRef.current = false;
    filmVideoARef.current?.pause();
    filmVideoBRef.current?.pause();
    setIsPlaying(false);
    isPlayingRef.current = false;
  }

  /** Film-view click on a cut: pause, move the player to the cut's start, open its trim bar. */
  function selectFilmCut(clipId: string) {
    const idx = inFilmRef.current.findIndex((c) => c.id === clipId);
    setFilmActiveId(clipId);
    if (idx < 0 || trimDragRef.current) return;
    const cut = inFilmRef.current[idx];
    pauseFilmForTrim();
    setFilmTrim({ cutId: cut.id, inMs: cutStartMs(cut), outMs: cutEndMs(cut) });
    const item = clipItem(filmSeqRef.current, idx);
    seekFilmTo(item ? item.filmStartMs : 0, false, true);
  }

  function closeFilmTrim() {
    if (trimDragRef.current) return;
    setFilmTrim(null);
    setFilmActiveId(null);
  }

  /** The film slot showing `cutId` right now, if any (active slot only: it is the visible one). */
  function trimSlotFor(cutId: string): HTMLVideoElement | null {
    const slot = activeFilmSlotRef.current;
    const v = slot ? getFilmVideo(slot) : null;
    if (!v || v.dataset.clipId !== cutId || v.dataset.errored === "1" || v.readyState < 1) return null;
    return v;
  }

  /** Show the frame at `ms` while dragging: one seek at a time, the latest position wins (#42 step 3). */
  function previewTrimFrame(cutId: string, ms: number) {
    const st = trimSeekRef.current;
    st.want = ms;
    const v = trimSlotFor(cutId);
    if (!v || st.busy) return;
    const go = () => {
      if (st.want == null) { st.busy = false; return; }
      const t = st.want;
      st.want = null;
      st.busy = true;
      v.addEventListener("seeked", () => { st.busy = false; if (st.want != null && trimDragRef.current) go(); }, { once: true });
      isSeekingRef.current = true;
      v.currentTime = t / 1000;
      setCurrentMs(t);
    };
    go();
  }

  function handleFilmTrimChange(side: TrimSide, ms: number) {
    if (!filmTrim || trimSavingRef.current) return;
    if (!trimDragRef.current) {
      trimDragRef.current = side;
      trimDragValRef.current = filmTrim;
      trimPreDragFilmMsRef.current = seqClockRef.current.seqTimeMs;
      pauseFilmForTrim();
      // Played on to another clip (or a title card) since selecting: bring this cut back first.
      if (cardHoldRef.current || !trimSlotFor(filmTrim.cutId)) {
        const idx = inFilmRef.current.findIndex((c) => c.id === filmTrim.cutId);
        const item = clipItem(filmSeqRef.current, idx);
        if (item) seekFilmTo(item.filmStartMs, false, true);
      } else {
        dropPendingSeek(); // a jump to another cut still loading must not appear over the drag
      }
    }
    // The ref holds the newest position: a release can arrive before React has rendered the last move.
    const base = trimDragValRef.current ?? filmTrim;
    const val = side === "in" ? { ...base, inMs: ms } : { ...base, outMs: ms };
    trimDragValRef.current = val;
    setFilmTrim(val);
    // The end handle previews the cut's last frame, one frame before the new end.
    previewTrimFrame(filmTrim.cutId, side === "in" ? ms : Math.max(0, ms - 34));
  }

  function endTrimDrag(): TrimSide | null {
    const side = trimDragRef.current;
    trimDragRef.current = null;
    trimDragValRef.current = null;
    trimSeekRef.current = { want: null, busy: false };
    return side;
  }

  /** Escape or a lost pointer: put the old points back and return the player to where it was. */
  function cancelFilmTrim() {
    const side = endTrimDrag();
    const cut = clips.find((c) => c.id === filmTrim?.cutId);
    if (!cut) return;
    setFilmTrim({ cutId: cut.id, inMs: cutStartMs(cut), outMs: cutEndMs(cut) });
    if (side) seekFilmTo(trimPreDragFilmMsRef.current, false, true);
  }

  /**
   * Clip view can have this very cut selected (when its source clip was removed from the project).
   * Its trim bar keeps its own copy of the points and saves them on the next clip switch, which
   * would put the old trim back, so keep that copy in step.
   */
  function syncClipViewTrim(cut: Clip, i: number | null, o: number | null) {
    if (selectedIdRef.current !== cut.id) return;
    setSelectedClip((prev) => (prev?.id === cut.id ? { ...prev, in_ms: i, out_ms: o } : prev));
    setInMs(i ?? 0);
    setOutMs(o ?? cut.duration_ms);
  }

  /**
   * Save a cut's new start and end. Updates the screen and the project cache first, rolls both
   * back with a visible error if the save fails, and parks the player before the changed join.
   * Returns whether the save succeeded.
   */
  async function applyCutTrim(cut: Clip, inMs: number | null, outMs: number | null, side: TrimSide): Promise<boolean> {
    if (!projectId) return false;
    trimSavingRef.current = true;
    const withTrim = (list: Clip[], i: number | null, o: number | null) =>
      list.map((c) => (c.id === cut.id ? { ...c, in_ms: i, out_ms: o } : c));
    const next = withTrim(clips, inMs, outMs);
    setClips(next);
    projectCache.set(projectId, { name: projectName, clips: next });
    syncClipViewTrim(cut, inMs, outMs);
    setFilmActiveId(cut.id);
    setFilmTrim({ cutId: cut.id, inMs: inMs ?? 0, outMs: outMs ?? cut.duration_ms });
    trimParkRef.current = { cutId: cut.id, side };
    try {
      await invoke("update_clip_trim_cmd", { clipId: cut.id, inMs, outMs });
    } catch (err) {
      console.error("[trimmer] trim save failed, putting the cut back", err);
      // Only this cut goes back: anything else that changed while the save ran is kept. The cache is
      // put back on its own, so it is right even if the screen was left meanwhile.
      setClips((prev) => withTrim(prev, cut.in_ms, cut.out_ms));
      const cached = projectCache.get(projectId);
      if (cached) projectCache.set(projectId, { ...cached, clips: withTrim(cached.clips, cut.in_ms, cut.out_ms) });
      syncClipViewTrim(cut, cut.in_ms, cut.out_ms);
      setFilmTrim({ cutId: cut.id, inMs: cutStartMs(cut), outMs: cutEndMs(cut) });
      trimParkRef.current = { cutId: cut.id, side };
      showTrimToast("Could not save the trim. The cut is back as it was.");
      return false;
    } finally {
      trimSavingRef.current = false;
    }
    // A new start needs a new tile picture (reuses the #11 thumbnail command and event).
    if ((inMs ?? 0) !== cutStartMs(cut)) {
      invoke("regenerate_thumbnail_at_cmd", {
        projectId, clipId: cut.id, localPath: cut.local_path, atMs: inMs ?? 0,
      }).catch(() => {});
    }
    return true;
  }

  /** Handle released: save the selected cut if its start or end changed, and keep one undo step. */
  async function commitFilmTrim() {
    const val = trimDragRef.current ? trimDragValRef.current ?? filmTrim : filmTrim;
    const side = endTrimDrag();
    if (!val || !projectId || trimSavingRef.current) return;
    const cut = clips.find((c) => c.id === val.cutId && c.include === 1);
    if (!cut) return;
    const inMs = val.inMs > 0 ? val.inMs : null;
    const outMs = val.outMs < cut.duration_ms ? val.outMs : null;
    const inChanged = (inMs ?? 0) !== cutStartMs(cut);
    const outChanged = (outMs ?? cut.duration_ms) !== cutEndMs(cut);
    if (!inChanged && !outChanged) {
      if (side) seekFilmTo(trimPreDragFilmMsRef.current, false, true); // undo the drag preview's seek
      return;
    }
    const changedSide: TrimSide = side ?? (inChanged ? "in" : "out");
    const ok = await applyCutTrim(cut, inMs, outMs, changedSide);
    if (ok) {
      const entry: TrimUndo = { cutId: cut.id, inMs: cut.in_ms, outMs: cut.out_ms, side: changedSide };
      trimUndoStore.set(projectId, entry);
      setTrimUndo(entry);
    }
  }

  /** One step back: both previous points of the last trimmed cut, parked at the same join. */
  async function undoTrim() {
    if (!projectId || trimSavingRef.current || trimDragRef.current) return;
    const u = trimUndoStore.get(projectId);
    const cut = u && clips.find((c) => c.id === u.cutId && c.include === 1);
    if (!u || !cut) {
      trimUndoStore.clear(projectId);
      setTrimUndo(null);
      return;
    }
    pauseFilmForTrim();
    const ok = await applyCutTrim(cut, u.inMs, u.outMs, u.side);
    if (ok) {
      trimUndoStore.clear(projectId);
      setTrimUndo(null);
    }
  }

  /** Film-view trim bar track click: seek within the cut only (outside it is not in the film). */
  function seekWithinTrimCut(ms: number) {
    if (!filmTrim || trimDragRef.current) return;
    const idx = inFilmRef.current.findIndex((c) => c.id === filmTrim.cutId);
    const seq = filmSeqRef.current;
    if (idx < 0 || !seq || ms < filmTrim.inMs || ms >= filmTrim.outMs) return;
    seekFilmTo(mediaToFilm(seq, idx, ms));
  }

  function togglePlay() {
    // #278: while a seek is loading, the active slot still holds the OLD clip -- never play or
    // pause that one. Pause/resume the incoming slot's load; the reveal reads the current intent.
    const pendT = seekPendingRef.current;
    if (viewMode === "film" && pendT) {
      if (isPlayingRef.current) {
        filmVideoARef.current?.pause();
        filmVideoBRef.current?.pause();
        setIsPlaying(false);
        isPlayingRef.current = false;
      } else {
        getFilmVideo(pendT.slot)?.play().catch(() => {});
        setIsPlaying(true);
        isPlayingRef.current = true;
      }
      return;
    }
    // #150: the play/pause button while parked on a card, instead of falling through to
    // the raw v.paused/v.play() branch below (which has no clip parked to resume).
    if (viewMode === "film" && cardHold) {
      if (cardHoldAutoplayRef.current) {
        // Autoplaying card (natural advance) — behave like pausing/resuming any other
        // clip: freeze/re-arm the ticker from where it left off, don't skip ahead.
        if (isPlaying) {
          stopCardHoldTicker();
          // #197: the clip tail still playing under a card dissolving in stops with the pause
          if (tailPauseTimerRef.current !== null) { clearTimeout(tailPauseTimerRef.current); tailPauseTimerRef.current = null; }
          tailRampCancelRef.current?.();
          tailRampCancelRef.current = null;
          settleFade();
          filmVideoARef.current?.pause();
          filmVideoBRef.current?.pause();
          setIsPlaying(false);
        } else {
          setIsPlaying(true);
          // #305: paused while waiting for the next clip: wait again, never replay the card.
          if (cardWaitingRef.current) continueFromCardHold();
          else startCardHoldTicker(cardHoldElapsedMs, cardHold.filmMs);
        }
        return;
      }
      // Manual-seek park (B-lite, no autoplay) — pressing play skips straight past the card.
      continueFromCardHold();
      return;
    }
    // #315: the first clip is still loading on entering Film view. Record the intent only; the reveal reads it.
    if (viewMode === "film" && filmEntryLoadPending()) {
      if (isPlayingRef.current) {
        setIsPlaying(false);
        isPlayingRef.current = false;
      } else {
        if (startFilmFromTop()) { // a leading card holds first (#185)
          isPlayingRef.current = true;
          return;
        }
        setIsPlaying(true);
        isPlayingRef.current = true;
      }
      diagLog(`315 toggle-during-entry-load intent=${isPlayingRef.current ? "play" : "pause"}`);
      return;
    }

    // #42: a paused cross-clip seek is still loading: carry on as a seek during playback.
    const ps = pausedSeekRef.current;
    if (viewMode === "film" && ps) {
      pausedSeekRef.current = null;
      if (slotGenRef.current[ps.slot] === ps.gen) {
        setIsPlaying(true);
        isPlayingRef.current = true;
        ps.promote();
        diagLog("42 play-during-paused-seek");
        return;
      }
      // superseded: fall through to a normal toggle
    }

    const v = viewMode === "film"
      ? getFilmVideo(activeFilmSlotRef.current)
      : activeClipVideo();
    if (!v) return;
    diagLog(`toggle-play mode=${viewMode} wasPaused=${v.paused}`);
    if (v.paused) {
      if (viewMode === "clip" && v.readyState === 0) v.load();
      // U5b item 4b: at the clip's natural end, restart from the in-marker.
      // Gated on the natural end (v.ended / duration), NOT outMs — playback is
      // free across the whole clip; markers are only the cut boundary.
      if (viewMode === "clip" && clip && (v.ended || v.currentTime * 1000 >= clip.duration_ms - 50)) {
        v.currentTime = inMs / 1000;
        setCurrentMs(inMs);
      }
      // #150 secondary bug: after advanceFilmClip's true end-of-film stop (no card;
      // filmModeRef.current=false), handleFilmTimeUpdate's out_ms gate is disabled, so a
      // blind v.play() would resume the raw source past its trim point. Restart from the
      // beginning instead — mirrors the clip-mode restart-from-in-marker gate just above.
      // seekFilmTo's own cross-slot/same-clip play handling (gated by forcePlay, since
      // isPlaying is still false here) takes care of actually starting playback AND
      // flips isPlaying itself once a frame is confirmed — do not set it here, or a
      // restart that lands on an open card (paused, held) would wrongly read as playing.
      if (viewMode === "film" && !filmModeRef.current) {
        filmModeRef.current = true;
        seekFilmTo(0, true);
        return;
      }
      // #185: fresh play from the very top of a film that opens with a card run --
      // hold the leading card instead of playing straight into clip 0. "At the very
      // top" = the clock still resolves to the FIRST sequence item (a leading card,
      // or clip 0 itself within its first frames) -- tolerant of the small residual
      // drift a fresh film-mode entry leaves on the clock (~80ms observed) without a
      // magic ms threshold. The #185 reconcile-while-paused gate above is what keeps
      // the clock near 0 here (pre-fix a paused reconcile had already snapped it to
      // clip 0's telescoped start, defeating any "near the top" check). If there is
      // no leading card run, startFilmFromTop() returns false and play falls through.
      {
        const seqTop = filmSeqRef.current;
        const pos = seqTop ? filmToItem(seqTop, seqClockRef.current.seqTimeMs) : null;
        const atFilmTop =
          pos != null && (pos.segIndex === 0 || (pos.kind === "clip" && pos.index === 0 && pos.localMs < 200));
        if (viewMode === "film"
          && filmModeRef.current
          && !cardHold
          && filmPlayIdxRef.current === 0
          && atFilmTop
          && startFilmFromTop()) {
          return;
        }
      }
      if (viewMode === "film") {
        diagLog(`185 toggle-play-fresh filmIdx=${filmPlayIdxRef.current} seqMs=${Math.round(seqClockRef.current.seqTimeMs)} cardHold=${cardHold ? 1 : 0} activeSlot=${activeFilmSlotRef.current} vCurrentT=${(v.currentTime * 1000).toFixed(0)} -> plain clip play (no leading card, or not at top)`);
      }
      v.play().then(() => setIsPlaying(true)).catch(() => {});
    } else {
      v.pause();
      if (viewMode === "film") {
        // #197: a clip may still be playing under a fade -- a pause stops everything.
        cancelPreviewFades();
        filmVideoARef.current?.pause();
        filmVideoBRef.current?.pause();
      }
      setIsPlaying(false);
    }
  }

  function onResizePointerDown(e: React.PointerEvent) {
    const el = videoContainerRef.current;
    if (!el) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    resizeDragRef.current = { startY: e.clientY, startH: el.getBoundingClientRect().height };
  }

  function onResizePointerMove(e: React.PointerEvent) {
    if (!resizeDragRef.current) return;
    const delta = e.clientY - resizeDragRef.current.startY;
    const maxH = window.innerHeight * 0.7;
    setVideoHeight(Math.max(200, Math.min(maxH, resizeDragRef.current.startH + delta)));
  }

  function onResizePointerUp() {
    resizeDragRef.current = null;
  }

  // --- Dual-buffer film engine ---

  function getFilmVideo(slot: "a" | "b") {
    return slot === "a" ? filmVideoARef.current : filmVideoBRef.current;
  }

  // #90: stamp which clip + source-kind a Film-mode slot's <video> currently holds, so
  // handleFilmSlotError can resolve the clip and decide whether a fallback is still possible.
  // usingSource="0" -> currently playing the proxy; "1" -> already on the original source file.
  function stampSlot(v: HTMLVideoElement, clip: Clip) {
    v.dataset.clipId = clip.id;
    v.dataset.usingSource = clip.proxy_path ? "0" : "1";
    delete v.dataset.errored;
  }

  function setSlotVisible(slot: "a" | "b" | "none") {
    const vA = filmVideoARef.current;
    const vB = filmVideoBRef.current;
    if (vA) { vA.style.opacity = slot === "a" ? "1" : "0"; vA.style.pointerEvents = slot === "a" ? "" : "none"; }
    if (vB) { vB.style.opacity = slot === "b" ? "1" : "0"; vB.style.pointerEvents = slot === "b" ? "" : "none"; }
  }

  // --- Dual-buffer clip preview (#10) ---

  function getClipVideo(slot: "a" | "b") {
    return slot === "a" ? clipVideoARef.current : clipVideoBRef.current;
  }

  /** The clip-mode video element currently revealed to the user. */
  function activeClipVideo() {
    return getClipVideo(activeClipSlotRef.current);
  }

  /** The film-mode video element currently revealed to the user (null if no slot is active). */
  function activeFilmVideo() {
    return activeFilmSlotRef.current ? getFilmVideo(activeFilmSlotRef.current) : null;
  }

  /**
   * Reveal `slot`, hide the other — in one synchronous call so BOTH clip slots are never
   * invisible while clip mode is active (LEARNINGS: dual-buffer must not blank the frame).
   */
  function setClipSlotVisible(slot: "a" | "b") {
    const vA = clipVideoARef.current;
    const vB = clipVideoBRef.current;
    if (vA) { vA.style.opacity = slot === "a" ? "1" : "0"; vA.style.pointerEvents = slot === "a" ? "" : "none"; }
    if (vB) { vB.style.opacity = slot === "b" ? "1" : "0"; vB.style.pointerEvents = slot === "b" ? "" : "none"; }
  }

  function hideBothClipSlots() {
    if (clipVideoARef.current) { clipVideoARef.current.style.opacity = "0"; clipVideoARef.current.style.pointerEvents = "none"; }
    if (clipVideoBRef.current) { clipVideoBRef.current.style.opacity = "0"; clipVideoBRef.current.style.pointerEvents = "none"; }
  }

  function handleClipSlotError(erroredClip: Clip | null) {
    if (filmModeRef.current) return;
    setSourceFailed(true);
    setVideoCanPlay(false);
    if (erroredClip && !erroredClip.proxy_path && !generatingProxyRef.current.has(erroredClip.id)) {
      generatingProxyRef.current.add(erroredClip.id);
      invoke("generate_proxy_for_clip", { projectId, clipId: erroredClip.id }).catch(() => {});
    }
  }

  /**
   * Load `clipToLoad` into the OPPOSITE clip slot, seek to startMs (defaults to in_ms),
   * gate the reveal on the new slot rendering the target frame, then swap visibility.
   * The outgoing slot stays at opacity 1 the whole time — no black flash. Mirrors the
   * film engine's crossSeekToClip, minus film-only playback/preload concerns.
   */
  function loadClipIntoSlot(clipToLoad: Clip, startMs?: number, shouldPlay = false) {
    const currentSlot = activeClipSlotRef.current;
    const targetSlot: "a" | "b" = currentSlot === "a" ? "b" : "a";
    const newV = getClipVideo(targetSlot);
    const oldV = getClipVideo(currentSlot);
    if (!newV) return;

    const seekMs = startMs !== undefined ? startMs : (clipToLoad.in_ms ?? 0);
    const src = convertFileSrc(clipToLoad.proxy_path ?? clipToLoad.local_path);

    // Bump generation so any in-flight rVFC from a previous load on this slot is invalidated.
    clipSlotGenRef.current[targetSlot]++;
    const thisGen = clipSlotGenRef.current[targetSlot];
    const isValid = () => !filmModeRef.current && clipSlotGenRef.current[targetSlot] === thisGen;

    diagLog(`clip-load id=${clipToLoad.id} from=${currentSlot} to=${targetSlot} seekMs=${seekMs}`);

    // Do NOT touch the outgoing slot's opacity — leave its frame visible until reveal.
    newV.muted = true; // suppress audio blip during rVFC frame-detect
    newV.volume = volume;
    newV.src = src;
    newV.addEventListener("loadedmetadata", () => {
      if (!isValid()) return;
      newV.addEventListener("seeked", () => {
        if (!isValid()) return;
        gateFrameRevealThen(newV, targetSlot, thisGen, seekMs / 1000, isValid, () => {
          setClipSlotVisible(targetSlot); // reveals new + hides old atomically
          activeClipSlotRef.current = targetSlot;
          newV.muted = false;
          if (shouldPlay) {
            setIsPlaying(true);
          } else {
            newV.pause(); // gateFrameRevealThen called play() to drive rVFC — undo it
            setIsPlaying(false);
          }
          oldV?.pause();
          setSourceFailed(false);
          setVideoCanPlay(true);
          setCurrentMs(seekMs);
        });
      }, { once: true });
      newV.currentTime = seekMs / 1000;
    }, { once: true });
    newV.load();
  }

  /**
   * Plays `v` and reveals via `onReady` only once rVFC presents a frame whose
   * mediaTime is at/near `targetSec` — prevents frame-0 leak after src+seek on
   * WebView2 (compositor may present the loaded frame before the seeked frame
   * is decoded). slotGenRef gate invalidates stale callbacks when superseded.
   */
  /**
   * `isValid` decouples this gate from any one mode: callers pass their own staleness
   * guard (film: `filmModeRef.current && slotGenRef[slot]===gen`; clip: `!filmModeRef.current
   * && clipSlotGenRef[slot]===gen`). The gate itself only handles the rVFC frame-ready reveal.
   */
  function gateFrameRevealThen(
    v: HTMLVideoElement,
    slot: "a" | "b",
    thisGen: number,
    targetSec: number,
    isValid: () => boolean,
    onReady: (presentedSec?: number) => void,
  ) {
    const TOLERANCE_SEC = 0.05;
    const MAX_WAITS = 30;
    let waits = 0;
    diagLog(`gate-start slot=${slot} gen=${thisGen} target=${targetSec.toFixed(3)}`);
    v.play().catch(() => {});

    const rVFC = (v as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, metadata: { mediaTime: number }) => void) => void;
    }).requestVideoFrameCallback;

    function check(_now: number, metadata: { mediaTime: number }) {
      if (!isValid()) return;
      const frameTime = metadata?.mediaTime ?? v.currentTime;
      if (frameTime >= targetSec - TOLERANCE_SEC) {
        diagLog(`gate-ok slot=${slot} gen=${thisGen} fires=${waits + 1}`);
        onReady(metadata?.mediaTime);
        return;
      }
      if (waits >= MAX_WAITS) {
        console.warn("film-seek: rVFC mediaTime gate hit safety cap");
        diagLog(`gate-cap slot=${slot} gen=${thisGen} fires=${waits}`);
        onReady();
        return;
      }
      waits++;
      rVFC?.call(v, check);
    }

    if (rVFC) {
      rVFC.call(v, check);
    } else {
      diagLog(`gate-noRVFC slot=${slot} gen=${thisGen}`);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (isValid()) onReady();
      }));
    }
  }

  /** Load clip[idx] into `slot`, seek to startMs (defaults to in_ms), then optionally play and preload next. */
  function loadIntoSlot(idx: number, slot: "a" | "b", startMs?: number, shouldPlay = true) {
    const filmClip = inFilmRef.current[idx];
    if (!filmClip) return;
    filmPlayIdxRef.current = idx;
    setFilmPlayIdx(idx);

    const v = getFilmVideo(slot);
    if (!v) return;

    const seekMs = startMs !== undefined ? startMs : (filmClip.in_ms ?? 0);
    const src = convertFileSrc(filmClip.proxy_path ?? filmClip.local_path);

    // Bump generation so any in-flight rVFC from a previous loadIntoSlot on this slot is invalidated
    slotGenRef.current[slot]++;
    const thisGen = slotGenRef.current[slot];
    // #315: remember an entry (no-play) load so a Play press during it is recorded, not lost.
    filmEntryLoadRef.current = !shouldPlay ? { slot, gen: thisGen, at: performance.now() } : null;

    function activate() {
      if (!filmModeRef.current || !v || slotGenRef.current[slot] !== thisGen) return;
      // #315: startFilmFromTop() marks slot "b" active on purpose; the entry reveal must not undo it.
      if (shouldPlay || !cardHoldAutoplayRef.current) activeFilmSlotRef.current = slot;
      v.muted = true; // suppress audio blip during rVFC frame-detect (same pattern as crossSeekToClip)
      gateFrameRevealThen(v, slot, thisGen, seekMs / 1000,
        () => filmModeRef.current && slotGenRef.current[slot] === thisGen,
        () => {
        setSlotVisible(slot);
        if (!shouldPlay) {
          const tok = filmEntryLoadRef.current;
          const stillEntry = !!tok && tok.slot === slot && tok.gen === thisGen; // false once a seek superseded it
          filmEntryLoadRef.current = null;
          const keepPlaying = stillEntry && isPlayingRef.current && !cardHoldAutoplayRef.current && !cardHoldRef.current;
          diagLog(`315 entry-reveal keepPlaying=${keepPlaying ? 1 : 0} t=${performance.now().toFixed(0)}`);
          if (!keepPlaying) v.pause();
        }
        v.muted = false;
        const nextIdx = idx + 1;
        if (nextIdx < inFilmRef.current.length) {
          const nextSlot: "a" | "b" = slot === "a" ? "b" : "a";
          preloadIntoSlot(nextIdx, nextSlot);
        }
      });
    }

    // Hide immediately so frame 0 never shows while the decoder seeks to startMs
    v.style.opacity = "0";
    v.style.pointerEvents = "none";
    stampSlot(v, filmClip);
    v.src = src;
    // Listener BEFORE load() — cached files fire loadedmetadata synchronously
    v.addEventListener("loadedmetadata", () => {
      // #305: a superseded load leaves this listener behind; it must not move the newer source.
      if (!filmModeRef.current || slotGenRef.current[slot] !== thisGen) return;
      // Add seeked listener BEFORE setting currentTime so it catches synchronous fires
      v.addEventListener("seeked", activate, { once: true });
      v.currentTime = seekMs / 1000;
    }, { once: true });
    v.load();
  }

  /**
   * Cross-clip seek during playback: load clip[idx] into the OPPOSITE slot
   * (keeps outgoing clip's frame visible), then swap visibility only after rVFC
   * confirms the new slot has rendered the seek-target frame. Eliminates the
   * frame-0 flash that occurs when loading into the active slot.
   */
  function crossSeekToClip(idx: number, seekMs: number, shouldPlay = true, pendingFilmMs?: number) {
    const filmClip = inFilmRef.current[idx];
    if (!filmClip) return;
    const currentSlot = activeFilmSlotRef.current;
    const targetSlot: "a" | "b" = currentSlot === "a" ? "b" : "a";
    const newV = getFilmVideo(targetSlot);
    const oldV = getFilmVideo(currentSlot);
    if (!newV) return;
    // Both slots decode concurrently here (outgoing stays visible while new loads) —
    // the prime window for doubled GPU decode load under heavy seeking.
    diagLog(`cross-seek idx=${idx} from=${currentSlot} to=${targetSlot} seekMs=${seekMs}`);

    // #278: seek during playback. Set the pending flag BEFORE pausing, so the old element's native
    // 'pause' event does not read as the user pausing (see the onPause guards).
    // #42: both change once if Play is pressed while a paused seek loads (startPending below).
    let duringPlay = pendingFilmMs !== undefined;
    let anchorMs = pendingFilmMs ?? 0;
    let thisGen = 0;
    const isCurrent = () =>
      filmModeRef.current && slotGenRef.current[targetSlot] === thisGen &&
      (!duringPlay || (seekPendingRef.current?.gen === thisGen && seekPendingRef.current.slot === targetSlot));

    const reveal = (presentedSec?: number) => {
      filmPlayIdxRef.current = idx;
      setFilmPlayIdx(idx);
      setCurrentMs(seekMs); // cursor lands at click position before onTimeUpdate resumes
      activeFilmSlotRef.current = targetSlot;
      setSlotVisible(targetSlot);
      newV.muted = false; // restore audio now that the correct frame is displayed
      isSeekingRef.current = false;
      // gateFrameRevealThen called play() for its rVFC mechanism — reconcile state:
      // if we should be playing, force setIsPlaying(true) because onPlay fired before
      // activeFilmSlot was updated so its slot guard failed to update state.
      // if we should be paused, undo the play() call now that we've revealed the frame.
      // #278: for a seek during playback read the CURRENT intent (the user may have paused).
      const playNow = duringPlay ? isPlayingRef.current : shouldPlay;
      pausedSeekRef.current = null;
      if (playNow) setIsPlaying(true);
      else newV.pause();
      oldV?.pause();
      if (duringPlay) {
        // Re-anchor the clock to the frame actually on screen (never behind the click).
        const seq = filmSeqRef.current;
        const presentedMs = presentedSec !== undefined && seq ? mediaToFilm(seq, idx, presentedSec * 1000) : anchorMs;
        anchorSeqClock(Math.max(anchorMs, presentedMs));
        resetFilmPlaybackRate();
        seekPendingRef.current = null;
      }
      const nextIdx = idx + 1;
      if (nextIdx < inFilmRef.current.length) {
        preloadIntoSlot(nextIdx, currentSlot);
      }
      // #42: a trim drag brought this cut back on screen: catch up with where the handle is now.
      const want = trimSeekRef.current.want;
      if (trimDragRef.current && want != null && trimDragValRef.current?.cutId === filmClip.id) previewTrimFrame(filmClip.id, want);
    };

    // One load of the target clip. Called again (new generation) when the proxy fails and the source
    // file must take over, so a late failure cannot leave the seek without listeners.
    const load = (srcUrl: string) => {
      slotGenRef.current[targetSlot]++;
      const gen = slotGenRef.current[targetSlot];
      thisGen = gen;
      if (duringPlay && seekPendingRef.current) seekPendingRef.current.gen = gen;
      if (!duringPlay && pausedSeekRef.current) pausedSeekRef.current.gen = gen;
      // Do NOT touch currentSlot's opacity — leave outgoing frame visible.
      stampSlot(newV, filmClip);
      if (srcUrl !== convertFileSrc(filmClip.proxy_path ?? filmClip.local_path)) newV.dataset.usingSource = "1";
      newV.src = srcUrl;
      newV.addEventListener("loadedmetadata", () => {
        if (gen !== thisGen || !isCurrent()) return; // #305: a newer load owns this element
        newV.addEventListener("seeked", () => {
          if (gen !== thisGen || !isCurrent()) return; // #305: a newer load owns this element
          newV.muted = true; // suppress audio during rVFC frame-detect phase
          gateFrameRevealThen(newV, targetSlot, gen, seekMs / 1000, () => gen === thisGen && isCurrent(), reveal);
          // Paused while the load was in flight: keep the gate's own play() from running the clip.
          if (duringPlay && !isPlayingRef.current) newV.pause();
        }, { once: true });
        newV.currentTime = seekMs / 1000;
      }, { once: true });
      newV.load();
    };

    const startPending = () => {
      newV.muted = true; // the incoming clip stays silent until it is revealed
      const pendObj = { targetFilmMs: anchorMs, idx, slot: targetSlot, gen: thisGen, reload: load };
      seekPendingRef.current = pendObj;
      oldV?.pause();
      // Bounded handover: a target that neither errors nor presents a frame must not freeze playback.
      const watchdog = () => {
        if (seekPendingRef.current !== pendObj) return;
        // Paused on purpose while the load is pending: nothing is frozen, keep waiting for the resume.
        if (!isPlayingRef.current) { window.setTimeout(watchdog, SEEK_HANDOVER_TIMEOUT_MS); return; }
        console.warn("[film] seek target did not present a frame in time, skipping clip", filmClip.id);
        newV.dataset.usingSource = "1";
        handleFilmSlotError(targetSlot);
      };
      window.setTimeout(watchdog, SEEK_HANDOVER_TIMEOUT_MS);
    };
    if (duringPlay) {
      pausedSeekRef.current = null;
      startPending();
    } else {
      pausedSeekRef.current = {
        slot: targetSlot,
        gen: 0,
        reload: load,
        promote: () => {
          duringPlay = true;
          anchorMs = seqClockRef.current.seqTimeMs; // paused, so still where the seek was aimed
          startPending();
        },
      };
    }
    load(convertFileSrc(filmClip.proxy_path ?? filmClip.local_path));
  }

  /** Pre-load clip[idx] into `slot` and seek to in_ms — do not play. */
  function preloadIntoSlot(idx: number, slot: "a" | "b") {
    const filmClip = inFilmRef.current[idx];
    if (!filmClip) return;
    const v = getFilmVideo(slot);
    if (!v) return;
    const src = convertFileSrc(filmClip.proxy_path ?? filmClip.local_path);
    // #90: bump generation here too — this was previously missing, which meant a
    // preloaded slot's generation still reflected whatever was last loaded via
    // loadIntoSlot/crossSeekToClip, breaking the handleFilmSlotError double-fire guard.
    slotGenRef.current[slot]++;
    const thisGen = slotGenRef.current[slot];
    diagLog(`preload idx=${idx} slot=${slot} gen=${thisGen}`);
    stampSlot(v, filmClip);
    v.src = src;
    v.addEventListener("loadedmetadata", () => {
      if (slotGenRef.current[slot] !== thisGen) return; // #305
      v.currentTime = (filmClip.in_ms ?? 0) / 1000;
    }, { once: true });
    v.load();
  }

  /**
   * Promote clip[nextIdx] to active — the actual slot-swap/play/preload-lookahead body,
   * unchanged from the pre-#150 advanceFilmClip. Shared by the natural-advance path
   * (advanceFilmClip, when no card sits at the boundary) and by togglePlay's
   * resume-past-a-card-hold path, so both go through the exact same readiness handling
   * (optimistic play + fallback-reload) rather than a second, weaker ad hoc swap.
   */
  function promoteToFilmClip(nextIdx: number, fromCard = false) {
    const nextSlot: "a" | "b" = activeFilmSlotRef.current === "a" ? "b" : "a";
    finishFadeEarly(); // a clip about two overlaps long can advance while the previous fade still runs
    const nextV = getFilmVideo(nextSlot);
    const prevSlot: "a" | "b" = nextSlot === "a" ? "b" : "a";
    const prevV = getFilmVideo(prevSlot);
    // #197: the preloaded slot may hold a different clip (a fade cancelled by a pause/seek skipped
    // its after-next preload). Load the right one cold instead of playing the stale element.
    const nextClipForSlot = inFilmRef.current[nextIdx];
    if (nextV && nextClipForSlot && slotStale(nextV, nextClipForSlot)) {
      const oldV = getFilmVideo(activeFilmSlotRef.current);
      // Flip the active slot first: the old element's native 'pause' event would otherwise read as
      // the user pausing and flip isPlaying false until the cold load starts playing again.
      activeFilmSlotRef.current = nextSlot;
      oldV?.pause();
      // #305: after a card never leave the old clip showing while this one loads.
      if (fromCard) setSlotVisible("none");
      loadIntoSlot(nextIdx, nextSlot);
      return;
    }
    // #197: clip -> clip with a transition = the incoming clip fades in over the outgoing one,
    // which keeps playing. (From a card the card overlay does the dissolving instead.)
    const xfadeMs = clipItem(filmSeqRef.current, nextIdx)?.fadeInMs ?? 0; // #284: this cut
    const overlapFade = xfadeMs > 0 && !fromCard && !!nextV && !!prevV && !prevV.paused;

    // Pause current slot (not while it is still playing under a fade-in)
    if (!overlapFade) getFilmVideo(activeFilmSlotRef.current)?.pause();

    filmPlayIdxRef.current = nextIdx;
    setFilmPlayIdx(nextIdx);
    activeFilmSlotRef.current = nextSlot;
    if (!overlapFade) setSlotVisible(nextSlot);

    // #165: re-anchor the sequence clock to this clip's telescoped start so the
    // needle picks up cleanly from ground truth (esp. after a card hold, where the
    // clock was paused). reconcile() then keeps it honest against real playback.
    if (filmSeqRef.current) {
      anchorSeqClock(itemToFilm(filmSeqRef.current, "clip", nextIdx, 0));
    }
    resetFilmPlaybackRate();

    if (nextV) {
      const nextVolume = volumeRef.current; // Trimmer film slots play at the page's volume slider
      const afterNextIdx = nextIdx + 1;
      const preloadAfterNext = () => {
        if (afterNextIdx < inFilmRef.current.length) preloadIntoSlot(afterNextIdx, prevSlot);
      };
      if (overlapFade && prevV) {
        slotFadeCancelRef.current?.();
        const finishFade = () => {
          slotFadeCancelRef.current = null;
          slotFadeFinishRef.current = null;
          prevV.pause();
          nextV.volume = nextVolume;
          setSlotVisible(nextSlot);
          preloadAfterNext();
        };
        slotFadeFinishRef.current = finishFade;
        slotFadeCancelRef.current = runSlotFade({
          outV: prevV,
          inV: nextV,
          ms: xfadeMs,
          kind: fadeKindFor(readTransitionConfig(projectId ?? "").between),
          inVolume: nextVolume,
          onDone: finishFade,
        });
      }
      nextV.play().catch(() => {
        // #197: a failed play during a fade-in = a hard cut to the cold reload below.
        if (overlapFade) {
          slotFadeCancelRef.current?.();
          slotFadeCancelRef.current = null;
          prevV?.pause();
        }
        // Inactive slot wasn't preloaded/seeked yet — load it fresh.
        // U5a step 1 (diagnostic): this fallback is the visible clip-switch hitch
        // (full src reload at the boundary). If this never logs during normal
        // playback, the preload chain already covers boundaries — no fix needed.
        console.warn("[film-stutter] advanceFilmClip fallback reload, idx=", nextIdx);
        diagLog(`film-advance-fallback idx=${nextIdx}`);
        loadIntoSlot(nextIdx, nextSlot);
      });
      // Preload the clip after next. During a fade the outgoing slot IS the preload target, so
      // the fade's onDone does it.
      if (!overlapFade) preloadAfterNext();
    }
  }

  /**
   * #150: (re)start the autoplay-through-card ticker from `fromMs` elapsed — 0 for a fresh
   * hold, cardHoldElapsedMs for resuming after a manual pause. ~100ms tick matches the
   * existing playhead-throttle convention elsewhere in this codebase; ticks the visible
   * needle position forward and fires continueFromCardHold once CARD_DUR_MS is reached.
   */
  function startCardHoldTicker(fromMs: number, baseFilmMs: number) {
    cardWaitingRef.current = false;
    primeCardTarget(); // #305
    cardHoldStartAtRef.current = performance.now() - fromMs;
    // #190: this card's own length (depends on how many crossfades touch it).
    // #197: hold for the card's RULER width (not its full played length): the next clip starts
    // fading in over the card's last overlap, like the render. With no transition they are equal.
    const holdDurMs = cardTimingAt(filmSeqRef.current, baseFilmMs)?.regionMs ?? CARD_PLAIN_MS;
    if (cardHoldTickerRef.current !== null) clearInterval(cardHoldTickerRef.current);
    cardHoldTickerRef.current = setInterval(() => {
      const elapsed = performance.now() - cardHoldStartAtRef.current;
      if (elapsed >= holdDurMs) {
        if (cardHoldTickerRef.current !== null) {
          clearInterval(cardHoldTickerRef.current);
          cardHoldTickerRef.current = null;
        }
        continueFromCardHold();
      } else {
        setCardHoldElapsedMs(elapsed);
      }
    }, 100);
  }

  /** Stop the ticker without resolving the hold — cardHoldElapsedMs is left as-is so a
   *  subsequent startCardHoldTicker(cardHoldElapsedMs) resumes from the same position. */
  function stopCardHoldTicker() {
    if (cardHoldTickerRef.current !== null) {
      clearInterval(cardHoldTickerRef.current);
      cardHoldTickerRef.current = null;
    }
  }

  /**
   * #185: when the film's FIRST sequence element is a card run (one or more cards
   * anchored before clip 0), pressing play from a fresh film-mode entry must HOLD
   * that run. The clip->card boundary check in `advanceFilmClip` only fires at a
   * CLIP out-point, never at film-time 0, so without this the leading card is
   * skipped straight into clip 0. Mirrors `advanceFilmClip`'s card-arming block:
   * `cardHoldAutoplayRef` set BEFORE anything that could fire a synchronous pause
   * event (#150) -- though nothing is playing yet on a fresh entry, so no <video>
   * is touched here (Gate 2: don't issue transport commands to clip 0 during the
   * leading hold). `holdCard` anchors the clock to the card's telescoped
   * `filmStartMs` (0 for a leading card) and starts the CARD_DUR_MS ticker;
   * `continueFromCardHold` then promotes into clip 0 via the same path mid-roll
   * cards already use. Returns true if it armed a hold, false if no leading run.
   */
  function startFilmFromTop(): boolean {
    const clips_ = inFilmRef.current;
    if (clips_.length === 0) return false;
    const leadingRun =
      orderedCardRuns(readPlacedCards(projectId ?? ""), clips_.map((c) => c.id)).before.get(clips_[0].id) ?? [];
    if (leadingRun.length === 0) return false;
    diagLog(`185 start-from-top leadingRun=${leadingRun.length} seqMs=${Math.round(seqClockRef.current.seqTimeMs)} activeSlot=${activeFilmSlotRef.current} t=${performance.now().toFixed(0)}`);
    cardHoldAutoplayRef.current = true;
    pendingCardAdvanceIdxRef.current = 0;
    pendingCardRunRef.current = leadingRun.slice(1); // #184: card[0] held now, rest queued
    // On fresh film-mode entry `loadIntoSlot(0,"a")` put clip 0 in slot A and its
    // lookahead preloaded clip 1 into slot B. `promoteToFilmClip(0)` at hold-end
    // swaps into the OPPOSITE slot and has NO clip-id match check -- so from the
    // default active slot "a" it would `.play()` slot B (clip 1) and clip 0 would
    // be silently skipped. Mark "b" active now so the promote targets slot A,
    // where clip 0 already sits loaded + seeked. (The mid-roll card path avoids
    // this because its pending clip IS the one the lookahead put in the opposite
    // slot; the leading card's pending clip is 0, which the lookahead never primes.)
    activeFilmSlotRef.current = "b";
    setIsPlaying(true); // the film IS playing -- the card ticker is what advances it
    holdCard(leadingRun[0]);
    return true;
  }

  /**
   * #184: arm a single card's hold — anchors the sequence clock to that card's
   * telescoped filmStartMs (read from the authoritative sequence, not re-derived),
   * shows the colour overlay, and starts the CARD_DUR_MS autoplay ticker.
   */
  function holdCard(card: PlacedCard, fadeInMs = 0) {
    const seq = filmSeqRef.current;
    const item = seq?.items.find((it) => it.kind === "card" && it.card?.id === card.id);
    const filmMs = item ? item.filmStartMs : (seq?.totalMs ?? 0);
    diagLog(`185 hold-card id=${card.id} filmMs=${Math.round(filmMs)} segIdx=${item?.segIndex ?? -1} segWidth=${item ? Math.round(item.filmEndMs - item.filmStartMs) : -1} autoplay=${cardHoldAutoplayRef.current ? 1 : 0} pendIdx=${pendingCardAdvanceIdxRef.current} runLen=${pendingCardRunRef.current.length} seqMs=${Math.round(seqClockRef.current.seqTimeMs)} t=${performance.now().toFixed(0)}`);
    lastCardFaceRef.current = { color: card.color, text: card.text, subtitle: card.subtitle };
    setCardHold({ filmMs, color: card.color, text: card.text, subtitle: card.subtitle, fadeInMs });
    anchorSeqClock(filmMs);
    startCardHoldTicker(0, filmMs);
  }

  /** #305: load the clip that follows the card into the hidden slot, while the card covers it. */
  function primeCardTarget() {
    const idx = pendingCardAdvanceIdxRef.current;
    const clip = idx === null ? undefined : inFilmRef.current[idx];
    if (idx === null || !clip) return;
    const slot: "a" | "b" = activeFilmSlotRef.current === "a" ? "b" : "a";
    const v = getFilmVideo(slot);
    if (v) primeSlot(v, clip, () => preloadIntoSlot(idx, slot));
  }

  /**
   * #305: the card is over but the next clip is not loaded yet. Keep the card up (needle parked) until
   * it is, for at most CARD_WAIT_MAX_MS. The wait lives in the card ticker ref, so pause / seek / stop
   * cancel it like the card itself. Returns false when there is nothing to wait for.
   */
  function waitForCardTarget(): boolean {
    const idx = pendingCardAdvanceIdxRef.current;
    const clip = idx === null ? undefined : inFilmRef.current[idx];
    const v = getFilmVideo(activeFilmSlotRef.current === "a" ? "b" : "a");
    if (!clip || !v) return false;
    if (slotReady(v, clip)) {
      diagLog(`card-wait trim ms=0 clip=${clip.id}`); // #312: measure real waits
      return false;
    }
    primeCardTarget();
    cardWaitingRef.current = true; // a pause keeps this set, so resume waits again
    const startedAt = performance.now();
    cardHoldAutoplayRef.current = true; // the pause button pauses the wait, like the card
    setIsPlaying(true);
    cardHoldTickerRef.current = setInterval(() => {
      const ready = slotReady(v, clip);
      if (!ready && performance.now() - startedAt < CARD_WAIT_MAX_MS) return;
      if (!ready) {
        console.warn("[trimmer] next clip not ready after card, continuing", clip.id);
        diagLog(`card-wait timeout clip=${clip.id} readyState=${v.readyState}`);
      }
      diagLog(`card-wait trim ms=${Math.round(performance.now() - startedAt)} ready=${ready} clip=${clip.id}`); // #312
      stopCardHoldTicker();
      continueFromCardHold(true);
    }, 50);
    return true;
  }

  /**
   * #150/#184: end a card hold — fired by the autoplay ticker when it elapses, or by
   * togglePlay when the user manually skips ahead from a B-lite manual-seek park.
   * If more cards remain in the current run (#184), hold the next one instead of
   * promoting. Otherwise promote into the pending clip or cleanly end film mode.
   */
  function continueFromCardHold(waited = false) {
    // A click on a card that is already waiting changes nothing (and must not restart the limit).
    if (!waited && cardWaitingRef.current && cardHoldTickerRef.current !== null) return;
    stopCardHoldTicker();
    // #184: still cards queued in this run — hold the next, don't promote yet.
    const run = pendingCardRunRef.current;
    if (run.length > 0 && cardHoldAutoplayRef.current) {
      pendingCardRunRef.current = run.slice(1);
      setCardHoldElapsedMs(0);
      holdCard(run[0]);
      return;
    }
    pendingCardRunRef.current = [];
    if (!waited && waitForCardTarget()) return; // #305
    cardWaitingRef.current = false;
    setCardHoldElapsedMs(0);
    const pendingIdx = pendingCardAdvanceIdxRef.current;
    setCardHold(null);
    pendingCardAdvanceIdxRef.current = null;
    cardHoldAutoplayRef.current = false;
    if (pendingIdx === null || pendingIdx >= inFilmRef.current.length) {
      filmModeRef.current = false;
      setIsPlaying(false);
      return;
    }
    // #197: with a transition the next clip fades in OVER the card: keep a purely visual copy of
    // the card on screen for one overlap, fading out, while the clip underneath starts.
    const cardFadeMs = clipItem(filmSeqRef.current, pendingIdx)?.fadeInMs ?? 0; // #284: this cut
    if (cardFadeMs > 0 && lastCardFaceRef.current) {
      setFadingCard({ ...lastCardFaceRef.current, ms: cardFadeMs });
      if (fadingCardTimerRef.current !== null) clearTimeout(fadingCardTimerRef.current);
      fadingCardTimerRef.current = setTimeout(() => { fadingCardTimerRef.current = null; setFadingCard(null); }, cardFadeMs + 150);
    }
    promoteToFilmClip(pendingIdx, true);
    setIsPlaying(true);
  }

  /** Called from timeupdate on the active slot when the clip boundary is reached. */
  function advanceFilmClip(viaClock = false) {
    // #150 idempotency guard: already parked on a card — a stray re-entrant tick
    // (timeupdate firing again before pause takes effect) must be a no-op, not a
    // second transition. filmPlayIdxRef is never mutated while cardHold is set, so
    // this is also true by construction — the explicit check just makes it self-evident.
    if (cardHold) return;
    // #278: the outgoing clip is frozen while a seek loads; its end must not advance anything.
    if (seekPendingRef.current) return;

    // #197: the frame loop (viaClock) normally starts the advance; a second trigger for the same
    // clip (its own timeupdate, or the error handler) must be a no-op once one has fired.
    if (!viaClock && advanceFiredIdxRef.current === filmPlayIdxRef.current) return;
    advanceFiredIdxRef.current = filmPlayIdxRef.current;
    const xfadeMs = clipItem(filmSeqRef.current, filmPlayIdxRef.current)?.fadeOutMs ?? 0; // #284
    const overlap = xfadeMs > 0;

    const nextIdx = filmPlayIdxRef.current + 1;
    diagLog(`film-advance next=${nextIdx}`);

    // #150/#184: card-aware boundary check. The RUN of cards immediately before
    // clips_[nextIdx] (or the trailing end run once nextIdx passes the last clip)
    // must each pause and hold CARD_DUR_MS in order before advancing. This sits
    // downstream of handleFilmTimeUpdate's existing `currentTimeSec >= outSec` check.
    const clips_ = inFilmRef.current;
    const placedCards = clips_.length > 0 ? readPlacedCards(projectId ?? "") : [];
    const runs = orderedCardRuns(placedCards, clips_.map((c) => c.id));
    const upcomingRun = nextIdx < clips_.length ? (runs.before.get(clips_[nextIdx].id) ?? []) : runs.end;

    if (upcomingRun.length > 0) {
      // #150 revision (live feedback): a card is a real CARD_DUR_MS clip in the render —
      // autoplay through it like any other clip instead of requiring a manual click.
      // isPlaying stays true; the countdown timer is what actually advances things.
      // cardHoldAutoplayRef MUST be set true BEFORE pause() — the native 'pause' event can
      // fire synchronously inside the pause() call itself (confirmed live, #150 double-click
      // bug), before setCardHold's state update is even queued, let alone committed. A ref
      // read is the only thing guaranteed current at that exact synchronous instant.
      cardHoldAutoplayRef.current = true;
      finishFadeEarly(); // a short clip can reach its card while the fade INTO it still runs
      if (overlap) {
        // #197: the card dissolves in over the clip's last overlap; the clip keeps playing (its
        // audio ramps down) under it, then is paused once the card is fully opaque.
        tailRampCancelRef.current?.();
        tailRampCancelRef.current = rampVolumeDown(getFilmVideo(activeFilmSlotRef.current), xfadeMs);
        if (tailPauseTimerRef.current !== null) clearTimeout(tailPauseTimerRef.current);
        tailPauseTimerRef.current = setTimeout(() => {
          tailPauseTimerRef.current = null;
          filmVideoARef.current?.pause();
          filmVideoBRef.current?.pause();
        }, xfadeMs);
      } else {
        getFilmVideo(activeFilmSlotRef.current)?.pause();
      }
      pendingCardAdvanceIdxRef.current = nextIdx; // may be >= clips_.length — trailing end run
      pendingCardRunRef.current = upcomingRun.slice(1); // #184: card[0] held now, rest queued
      holdCard(upcomingRun[0], overlap ? xfadeMs : 0);
      return;
    }

    if (nextIdx >= clips_.length) {
      filmVideoARef.current?.pause();
      filmVideoBRef.current?.pause();
      filmModeRef.current = false;
      setIsPlaying(false);
      return;
    }

    promoteToFilmClip(nextIdx);
  }

  /** Where the sequence clock is inside `clip`, in the clip's own media time. */
  function clockMediaMs(clip: Clip): number {
    const seq = filmSeqRef.current;
    const item = seq ? clipItem(seq, filmPlayIdxRef.current) : undefined;
    const inMs = clip.in_ms ?? 0;
    const into = item ? Math.max(0, seqClockRef.current.seqTimeMs - item.filmStartMs) : 0;
    return Math.max(inMs, Math.min(inMs + into, (clip.out_ms ?? clip.duration_ms) - 50));
  }

  /**
   * #305: the clip on screen raised a media error mid-play (a decode hiccup, or a bad preview copy).
   * Load it again where it was, through the ordinary seek path, so the needle waits and pause and seek
   * behave as for any seek: once from the same file, then from the source.
   */
  function recoverActiveClip(clip: Clip): boolean {
    if (!isPlayingRef.current || seekPendingRef.current || cardHold || inFilmRef.current[filmPlayIdxRef.current]?.id !== clip.id) return false;
    const now = performance.now();
    const last = mediaErrorRef.current;
    const n = last && last.clipId === clip.id && now - last.at < 10_000 ? last.n + 1 : 1;
    mediaErrorRef.current = { clipId: clip.id, at: now, n };
    if (n > 2 || (n === 2 && !clip.proxy_path)) return false; // the existing give-up rule applies
    const mediaMs = clockMediaMs(clip);
    // This element is dead until it is loaded again: a seek within the clip must not just move it.
    const failed = getFilmVideo(activeFilmSlotRef.current);
    if (failed) failed.dataset.errored = "1";
    console.warn("[film] media error on the clip on screen, reloading it where it was", clip.id, n);
    diagLog(`media-error reload clip=${clip.id} mediaMs=${Math.round(mediaMs)} attempt=${n}`);
    cancelPreviewFades();
    crossSeekToClip(filmPlayIdxRef.current, mediaMs, true, seqClockRef.current.seqTimeMs);
    if (n === 2) {
      (seekPendingRef.current as { reload: (srcUrl: string) => void } | null)?.reload(convertFileSrc(clip.local_path)); // set by the call above
      setProxyFallbackClipId(clip.id);
    }
    return true;
  }

  // #90: a Film-mode slot's <video> failed to load/play. Ported from Sound.tsx's
  // handleSlotError (#51), dual-buffer aware: the PRELOADED (inactive) slot retries
  // silently so it is ready when promoted; the ACTIVE slot recovers mid-playback and
  // surfaces a toast. If already on the source and still failing, give up gracefully
  // (advance past the clip if active) so the film never stalls.
  function handleFilmSlotError(slot: "a" | "b") {
    const v = getFilmVideo(slot);
    if (!v) return;
    const clip = inFilmRef.current.find((c) => c.id === v.dataset.clipId);
    if (!clip) return;
    const isActive = slot === activeFilmSlotRef.current;
    const gen = slotGenRef.current[slot];

    // #278: the TARGET slot of a pending seek failed. It is not a background preload: a seek that
    // never ends would leave the old clip frozen forever.
    const pend = seekPendingRef.current;
    if (pend && pend.slot === slot && pend.gen === gen) {
      if (v.dataset.usingSource === "1" || !clip.proxy_path) {
        // Source failed too: end the seek. The old clip never resumes.
        console.warn("[film] seek target failed to load, skipping clip", clip.id);
        seekPendingRef.current = null;
        slotGenRef.current[slot]++;
        isSeekingRef.current = false;
        if (isPlayingRef.current) {
          // Playing: continue through the existing skip-the-failed-clip rule, from the CLICKED clip.
          filmPlayIdxRef.current = pend.idx;
          setFilmPlayIdx(pend.idx);
          advanceFilmClip();
        } else {
          // Paused meanwhile: cancel the seek and go back to where the (frozen) old clip is.
          const seqE = filmSeqRef.current;
          const oldV = getFilmVideo(activeFilmSlotRef.current);
          if (seqE) anchorSeqClock(mediaToFilm(seqE, filmPlayIdxRef.current, (oldV?.currentTime ?? 0) * 1000));
          delete v.dataset.clipId;
          v.muted = false;
        }
        return;
      }
      // Proxy failed: restart the SAME seek load on the source file (new generation, listeners
      // re-armed), so it lands on the clicked offset and runs the reveal whatever stage failed.
      v.dataset.usingSource = "1";
      setProxyFallbackClipId(clip.id);
      pend.reload(convertFileSrc(clip.local_path));
      return;
    }

    // #42: the same for a paused seek: proxy first, then the source, then give the seek up and go back
    // to the clip still on screen, so Play works normally again.
    const ps = pausedSeekRef.current;
    if (ps && ps.slot === slot && ps.gen === gen) {
      if (v.dataset.usingSource === "1" || !clip.proxy_path) {
        console.warn("[film] paused seek target failed to load", clip.id);
        dropPausedSeek();
        const seqP = filmSeqRef.current;
        const oldP = getFilmVideo(activeFilmSlotRef.current);
        if (seqP) anchorSeqClock(mediaToFilm(seqP, filmPlayIdxRef.current, (oldP?.currentTime ?? 0) * 1000));
        return;
      }
      v.dataset.usingSource = "1";
      setProxyFallbackClipId(clip.id);
      ps.reload(convertFileSrc(clip.local_path));
      return;
    }

    // #305: one failure can report itself more than once; this element is already being replaced.
    if (v.dataset.errored === "1") return;
    if (isActive && recoverActiveClip(clip)) return;

    if (v.dataset.usingSource === "1" || !clip.proxy_path) {
      // Already on the source (or no proxy to fall back from) and still failing.
      // Double-fire guard: React can dispatch onError more than once for the same
      // failed load — only advance once per generation (see LEARNINGS.md #90/#757).
      if (isActive && isPlaying) {
        if (v.dataset.advancedGen === String(gen)) {
          console.warn("[film-error] duplicate advance skipped", slot, gen);
          return;
        }
        v.dataset.advancedGen = String(gen);
        console.warn("[film] active slot source playback failed, advancing past clip", clip.id);
        advanceFilmClip();
      }
      return;
    }

    // Proxy failed -> swap to the original source file: a preload starts at the in-point, a paused
    // clip stays where the sequence clock holds it.
    const sourceSrc = convertFileSrc(clip.local_path);
    const loadGen = slotGenRef.current[slot];
    const paused = isActive && inFilmRef.current[filmPlayIdxRef.current]?.id === clip.id;
    v.dataset.usingSource = "1";
    v.src = sourceSrc;
    v.addEventListener("loadedmetadata", () => {
      if (slotGenRef.current[slot] !== loadGen) return; // #305: a later load owns this element now
      v.currentTime = (paused ? clockMediaMs(clip) : (clip.in_ms ?? 0)) / 1000;
    }, { once: true });
    v.load();

    if (isActive) {
      setProxyFallbackClipId(clip.id);
    }
  }

  function handleFilmTimeUpdate(slot: "a" | "b", currentTimeSec: number) {
    // #42: while a trim handle is dragged the slot is parked on frames outside the saved cut
    // (e.g. past its old end): that is a preview, not playback reaching the end of the cut.
    if (trimDragRef.current) return;
    if (!filmModeRef.current || slot !== activeFilmSlotRef.current || seekPendingRef.current) return;
    const filmClip = inFilmRef.current[filmPlayIdxRef.current];
    if (!filmClip) return;
    const outSec = (filmClip.out_ms ?? filmClip.duration_ms) / 1000;
    if (currentTimeSec >= outSec) {
      // #42: a late event from a cancelled end drag (paused, past the saved end) is not playback.
      if (filmTrimOpenRef.current && !isPlayingRef.current) return;
      advanceFilmClip();
      return;
    }

    // #165: drift-correct the authoritative sequence clock against what the
    // <video> is actually presenting. `timeupdate` fires 4-66Hz which is already
    // the ~10Hz throttle reconcile wants -- no extra gate needed. Skipped while
    // parked on a card (no media to reconcile against) or mid-seek (the seeked
    // handler re-anchors). The clip path MUST keep reconciling -- it's what keeps
    // the float `performance.now()` clock honest against real playback.
    //
    // #185: also skipped while PAUSED. A fresh film-mode entry seeks clip 0's
    // <video> to its in_ms and fires a timeupdate; `mediaToFilm` maps that to clip
    // 0's telescoped `filmStartMs` -- which, when a card run precedes clip 0, is the
    // leading card's width, NOT 0. A paused reconcile then forward-snaps the needle
    // off film-time 0 before the user even presses play (confirmed live + WDIO,
    // seqMs 0 -> 1579). The clock is authoritative while paused -- there is nothing
    // to correct against, and `advanceSequenceClock` already no-ops while
    // `!isPlaying`, so this keeps the two clock writers consistent. Seeks
    // (`seekFilmTo` -> `anchorSeqClock`) and visibility returns (`onVis`) re-seat
    // the clock themselves; neither relies on this paused path.
    const seq = filmSeqRef.current;
    const v = getFilmVideo(slot);
    // `isPlayingRef` is a React-state mirror and can lag the element by a tick after
    // a `.pause()` (#150); also gate on the element's own synchronously-correct
    // `.paused` so a trailing paused-element `timeupdate` can never snap the clock
    // (Round 2.5 hardening). Both must say "playing" for reconcile to run.
    if (seq && v && isPlayingRef.current && !v.paused && !cardHoldRef.current && !isSeekingRef.current) {
      const mediaFilmMs = mediaToFilm(seq, filmPlayIdxRef.current, currentTimeSec * 1000);
      const r = reconcile(seqClockRef.current.seqTimeMs, mediaFilmMs);
      if (r.seqTimeMs !== undefined) {
        const drift185 = seqClockRef.current.seqTimeMs - mediaFilmMs;
        diagLog(`185 reconcile-snap clipIdx=${filmPlayIdxRef.current} seqMs=${Math.round(seqClockRef.current.seqTimeMs)} mediaFilmMs=${Math.round(mediaFilmMs)} drift=${Math.round(drift185)} snapTo=${Math.round(r.seqTimeMs)} cardHoldState=${cardHold ? 1 : 0} t=${performance.now().toFixed(0)}`);
        seqClockRef.current = { seqTimeMs: r.seqTimeMs, lastSampleMs: performance.now() };
        setSeqNeedle(r.seqTimeMs, "reconcile");
        if (import.meta.env.DEV) {
          const w = window as unknown as { __rc_seqSnapCount?: number };
          w.__rc_seqSnapCount = (w.__rc_seqSnapCount ?? 0) + 1;
        }
      }
      // Reconcile RETURNS 1 in the ignore/snap zones, so comparing against the
      // tracked rate (not against 1) is what resets a stranded 1.06 back to 1
      // (Round 2.5). `preservesPitch` keeps the +/-6% nudge inaudible (time-stretch,
      // not resample) -- defaults true on Chromium/WebView2 but set it explicitly.
      if (currentPlaybackRateRef.current !== r.playbackRate) {
        (v as HTMLVideoElement & { preservesPitch?: boolean }).preservesPitch = true;
        v.playbackRate = r.playbackRate;
        currentPlaybackRateRef.current = r.playbackRate;
      }
    }
  }

  /**
   * Seek the film to a specific render-time ms (called from timeline click / nav).
   * `filmMs` is telescoped render-time (matches the StickyFilmStrip ruler), so the walk
   * accumulates per-clip render widths (trimmed - xfade, last clip keeps full length).
   * The within-clip offset still maps 1:1 to playback time, so seekToMs = in_ms + offset.
   */
  /** #278: abandon a pending seek: drop its load (generation bump), stop the incoming element, and
   *  forget which clip it holds / unmute it, so a later promotion cold-loads it instead of playing it as is. */
  function dropPendingSeek() {
    dropPausedSeek();
    const prevPending = seekPendingRef.current;
    if (!prevPending) return;
    slotGenRef.current[prevPending.slot]++;
    const prevV = getFilmVideo(prevPending.slot);
    prevV?.pause();
    if (prevV) { delete prevV.dataset.clipId; prevV.muted = false; }
    seekPendingRef.current = null;
  }

  /** #42: the same for a paused seek still loading. Returns the slot it was loading into, if any. */
  function dropPausedSeek(): "a" | "b" | null {
    const ps = pausedSeekRef.current;
    pausedSeekRef.current = null;
    if (!ps || slotGenRef.current[ps.slot] !== ps.gen) return null;
    slotGenRef.current[ps.slot]++;
    const pv = getFilmVideo(ps.slot);
    pv?.pause();
    if (pv) { delete pv.dataset.clipId; pv.muted = false; }
    isSeekingRef.current = false;
    return ps.slot;
  }

  function seekFilmTo(filmMs: number, forcePlay = false, forcePause = false) {
    // #42: forcePause lands the seek paused whatever the (possibly stale) isPlaying state says --
    // used by Film-view trimming, which pauses first and must not have the seek resume playback.
    const playingNow = !forcePause && isPlaying;
    // #318: is the entry load still unrevealed? Read before the token is cleared below. No 5 s cap here
    // (unlike filmEntryLoadPending): a slow first load must still be cancelled by a later seek.
    const entryTok = filmEntryLoadRef.current;
    const entrySlot = entryTok && filmModeRef.current && slotGenRef.current[entryTok.slot] === entryTok.gen ? entryTok.slot : null;
    filmEntryLoadRef.current = null; // #315: a seek supersedes the entry load and owns play intent
    diagLog(`film-seek filmMs=${filmMs} playing=${isPlaying}`);
    // #150: forcePlay lets a caller (the end-of-film restart-from-beginning fix in
    // togglePlay) start playback even though isPlaying is currently false — the normal
    // nav/click callers never pass this and keep relying on the current play state.
    const wasPlaying = forcePlay || playingNow;
    // #165: `filmMs` is already telescoped render-time (strip domain) -- anchor the
    // sequence clock straight to it. Covers every branch below (card park, same-clip
    // seek, cross-slot seek); reconcile() corrects any sub-frame seek-landing error
    // once the <video> reports its real post-`seeked` position.
    cancelPreviewFades(); // #197: a seek ends any running crossfade and re-arms the end-of-clip advance
    // #278: a newer seek supersedes a pending one: drop its load (generation bump) and stop the
    // incoming element it was loading.
    const droppedSlot = dropPausedSeek();
    dropPendingSeek();
    anchorSeqClock(filmMs);
    resetFilmPlaybackRate();
    const clips_ = inFilmRef.current;

    // #74/#149/#284: cards interleave the film as first-class elements and every cut has its
    // own length, so walk the SAME sequence the strip ruler draws. `filmMs` is telescoped
    // card-inclusive render time; the last element catches anything past the end. Clicking a
    // card region parks the playhead + shows the colour overlay; it must NOT mis-seek a video
    // (B-lite — no autoplay-through-card here).
    const placedCards = clips_.length > 0 ? readPlacedCards(projectId ?? "") : [];
    const { items } = buildSequence(clips_, readTransitionConfig(projectId ?? ""), placedCards);
    const hit = items.find((it, k) => filmMs < it.filmEndMs || k === items.length - 1);
    if (!hit) return;

    if (hit.kind === "card" && hit.card && playingNow && !forcePlay) {
      // #278: a seek onto a card during playback plays THROUGH it (owner, 2026-12-04), like the
      // natural advance: the autoplay card-hold path, ticking from the clicked offset, then the
      // pending promotion into the next clip. cardHoldAutoplayRef BEFORE pause() (see #150).
      cardHoldAutoplayRef.current = true;
      isSeekingRef.current = false;
      filmVideoARef.current?.pause();
      filmVideoBRef.current?.pause();
      const runFromHere: PlacedCard[] = [];
      let nextClipIdx = clips_.length; // trailing end-card sentinel
      for (let k = hit.segIndex; k < items.length; k++) {
        const it = items[k];
        if (it.kind === "card" && it.card) runFromHere.push(it.card);
        else if (it.kind === "clip") { nextClipIdx = it.index; break; }
      }
      pendingCardAdvanceIdxRef.current = nextClipIdx;
      pendingCardRunRef.current = runFromHere.slice(1);
      stopCardHoldTicker();
      // #305: loads still in flight belong to where playback was; they must not reveal or move a slot.
      slotGenRef.current.a++;
      slotGenRef.current.b++;
      setCardHoldElapsedMs(Math.max(0, filmMs - hit.filmStartMs)); // #300: not the card's start for one tick
      lastCardFaceRef.current = { color: hit.card.color, text: hit.card.text, subtitle: hit.card.subtitle };
      setCardHold({ filmMs: hit.filmStartMs, color: hit.card.color, text: hit.card.text, subtitle: hit.card.subtitle });
      startCardHoldTicker(Math.max(0, filmMs - hit.filmStartMs), hit.filmStartMs);
      return;
    }
    if (hit.kind === "card" && hit.card) {
      activeFilmVideo()?.pause();
      setIsPlaying(false);
      // #150: a manual seek that lands on a card must resume the SAME way an
      // auto-advance-triggered hold does — pressing play promotes into the next clip
      // (B-lite: a manual park does NOT auto-walk the rest of the run). A trailing end
      // card has no next clip: clips_.length means "nothing to promote to."
      const nextClip = items.slice(hit.segIndex + 1).find((it) => it.kind === "clip");
      pendingCardAdvanceIdxRef.current = nextClip ? nextClip.index : clips_.length;
      pendingCardRunRef.current = [];
      stopCardHoldTicker();
      setCardHoldElapsedMs(0);
      cardHoldAutoplayRef.current = false; // manual seek — B-lite park, no countdown
      setCardHold({ filmMs, color: hit.card.color, text: hit.card.text, subtitle: hit.card.subtitle });
      cardWaitingRef.current = false;
      primeCardTarget(); // #305: parked on a card; have the next clip ready for play
      return;
    }

    const i = hit.index;
    setCardHold(null); // leaving any card region
    pendingCardAdvanceIdxRef.current = null; // #150: any pending hold/promotion is now moot
    pendingCardRunRef.current = [];
    stopCardHoldTicker();
    setCardHoldElapsedMs(0);
    cardHoldAutoplayRef.current = false;
    const offsetInClip = Math.max(0, filmMs - hit.filmStartMs);
    const seekToMs = (clips_[i].in_ms ?? 0) + offsetInClip;
    filmModeRef.current = true;
    isSeekingRef.current = true;
    if (entrySlot) {
      // #318: the entry load is still in flight. Cancel it (generation bump) so it cannot reveal
      // clip 0 over this seek, nor preload into the slot this seek loads into. Its slot was never
      // revealed, so even a click on clip 0 takes the cross-slot load below.
      slotGenRef.current[entrySlot]++;
      diagLog(`318 seek-cancels-entry slot=${entrySlot} idx=${i}`);
    }

    // #42: the slot must really hold this clip. The index alone is not proof: after the cut on screen is
    // removed, or while a leading card has the next clip ready, it names a different one.
    const activeV = getFilmVideo(activeFilmSlotRef.current);
    if (!entrySlot && filmPlayIdxRef.current === i && activeV && activeV.dataset.errored !== "1" && activeV.dataset.clipId === clips_[i].id) {
      // Same clip — just seek within it; onSeeked resets isSeekingRef.
      const v = getFilmVideo(activeFilmSlotRef.current);
      if (v) {
        v.currentTime = seekToMs / 1000;
        setCurrentMs(seekToMs); // cursor jumps to click position immediately
        // #150: mirror crossSeekToClip's shouldPlay->setIsPlaying(true) reconciliation —
        // needed when wasPlaying comes from forcePlay (restart-from-stop) rather than an
        // already-true isPlaying, so the same-clip case flips state too, not just the video.
        if (wasPlaying) v.play().then(() => setIsPlaying(true)).catch(() => {});
      }
      // #42: the cancelled load had replaced the next clip's preload: put that back.
      if (droppedSlot && droppedSlot !== activeFilmSlotRef.current && i + 1 < clips_.length) preloadIntoSlot(i + 1, droppedSlot);
    } else {
      // Different clip — Option H: cross-slot load with rVFC mediaTime gate.
      // Loads into the OPPOSITE slot while outgoing frame stays visible;
      // swap only when the new slot's compositor frame is at/near seekTo.
      // onReady resets isSeekingRef and reconciles play state.
      crossSeekToClip(i, seekToMs, wasPlaying, !forcePause && isPlayingRef.current && !forcePlay ? filmMs : undefined);
    }
  }

  /**
   * U5b item 5: prev/next film-clip nav. Reads filmPlayIdxRef (imperative — always
   * fresh) for the current index, then reuses seekFilmTo by computing the film-time
   * at the target clip's start. seekFilmTo preserves play state (wasPlaying) and
   * updates both filmPlayIdx state + ref, so the counter/disabled binding stay in sync.
   */
  function gotoFilmClip(dir: -1 | 1) {
    const list = inFilmRef.current;
    const target = filmPlayIdxRef.current + dir;
    if (target < 0 || target >= list.length) return;
    diagLog(`film-nav dir=${dir} target=${target}`);
    // Render-time start of the target clip's region — seekFilmTo consumes card-inclusive
    // telescoped render time (#71/#74/#149), so read it off the same sequence.
    const placedCards = list.length > 0 ? readPlacedCards(projectId ?? "") : [];
    seekFilmTo(clipRegionStartMs(buildSequence(list, readTransitionConfig(projectId ?? ""), placedCards), target));
  }

  // #74/#150: a card-region hold is a film-mode-only state (autoplay holds keep isPlaying
  // true throughout, so isPlaying is no longer a valid clear-trigger on its own — every
  // isPlaying transition while cardHold is set is already self-managed by togglePlay's
  // card branch and continueFromCardHold). Leaving film mode still always clears it —
  // safety net alongside the explicit clears in togglePlay/seekFilmTo/continueFromCardHold.
  useEffect(() => {
    if (viewMode !== "film") {
      setCardHold(null);
      pendingCardAdvanceIdxRef.current = null;
      pendingCardRunRef.current = []; // #184
      stopCardHoldTicker();
      setCardHoldElapsedMs(0);
      cardHoldAutoplayRef.current = false;
    }
  }, [viewMode]);

  // #150: don't let an armed autoplay-through-card ticker fire against an unmounted component.
  useEffect(() => {
    return () => {
      if (cardHoldTickerRef.current !== null) clearInterval(cardHoldTickerRef.current);
    };
  }, []);

  // #197: leaving the screen mid-fade must not leave animation frames / timers running.
  useEffect(() => () => {
    seekPendingRef.current = null; // #278
    slotFadeCancelRef.current?.();
    tailRampCancelRef.current?.();
    if (tailPauseTimerRef.current !== null) clearTimeout(tailPauseTimerRef.current);
    if (fadingCardTimerRef.current !== null) clearTimeout(fadingCardTimerRef.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // #197: stop any running slot fade / card tail-pause / fading card overlay and re-arm the
  // end-of-clip advance. Called on every discrete jump (seek, film-mode enter/exit, pause).
  // Stop a running slot-to-slot fade and settle on the already-promoted incoming slot (the
  // outgoing one is dropped). Does NOT re-arm the end-of-clip advance (see cancelPreviewFades).
  function settleFade() {
    if (!slotFadeCancelRef.current) return;
    slotFadeCancelRef.current();
    slotFadeCancelRef.current = null;
    slotFadeFinishRef.current = null;
    const keep = activeFilmSlotRef.current;
    setSlotVisible(keep);
    getFilmVideo(keep === "a" ? "b" : "a")?.pause();
  }
  // The next advance can arrive before the running fade has ended (clips about twice the overlap
  // long): finish the fade NOW -- same end state as its natural end, including the after-next
  // preload -- instead of dropping it, which lost that preload and forced a cold reload.
  function finishFadeEarly() {
    const finish = slotFadeFinishRef.current;
    if (!finish) return;
    slotFadeCancelRef.current?.();
    finish();
  }
  function cancelPreviewFades() {
    settleFade();
    tailRampCancelRef.current?.();
    tailRampCancelRef.current = null;
    advanceFiredIdxRef.current = -1;
    if (tailPauseTimerRef.current !== null) { clearTimeout(tailPauseTimerRef.current); tailPauseTimerRef.current = null; }
    if (fadingCardTimerRef.current !== null) { clearTimeout(fadingCardTimerRef.current); fadingCardTimerRef.current = null; }
    setFadingCard(null);
  }
  // The rAF loop below is a long-lived closure; give it the latest advance function.
  advanceRef.current = advanceFilmClip;

  // #165: mirrors for the sequence-clock rAF loop (no re-subscribe on every render).
  useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);
  useEffect(() => { cardHoldRef.current = cardHold !== null; }, [cardHold]);

  /**
   * #165: re-anchor the authoritative sequence clock to an exact film-time. Called
   * on every discrete position change (film-mode enter, clip promote, seek, card
   * hold -> next clip) so the free-running clock starts from ground truth rather
   * than drifting from wherever it happened to be.
   */
  function anchorSeqClock(filmMs: number) {
    const total = filmSeqRef.current?.totalMs ?? 0;
    const clamped = Math.max(0, Math.min(filmMs, total || filmMs));
    seqClockRef.current = { seqTimeMs: clamped, lastSampleMs: performance.now() };
    setSeqNeedle(clamped, "anchor");
  }

  /**
   * #165 (Round 2.5): a plain `<video>.src` reassignment does NOT reset
   * `playbackRate` -- only `load()` does. The dual-buffer engine promotes a
   * pre-loaded slot without a fresh `load()`, so a reconcile-set rate (e.g. 1.02)
   * would ride into the next clip. Reset the DOM property on BOTH slots (the
   * inactive one is what becomes active next) plus the tracking ref at every
   * re-anchor point, not just the ref.
   */
  function resetFilmPlaybackRate() {
    for (const v of [filmVideoARef.current, filmVideoBRef.current]) {
      if (!v) continue;
      (v as HTMLVideoElement & { preservesPitch?: boolean }).preservesPitch = true;
      v.playbackRate = 1;
    }
    currentPlaybackRateRef.current = 1;
  }

  // #165: single rAF sampling loop for the sequence clock while in film mode. The
  // clock only ACCRUES while playing, visible, and not parked on a card (card
  // needle math stays in filmPositionMs). rAF is only the sampling tick --
  // advanceSequenceClock does the wall-clock arithmetic and discards huge deltas
  // from a hidden tab / OS sleep (see its doc).
  useEffect(() => {
    if (viewMode !== "film") {
      if (seqRafRef.current !== null) cancelAnimationFrame(seqRafRef.current);
      seqRafRef.current = null;
      return;
    }
    const onVis = () => {
      const nowVisible = document.visibilityState === "visible";
      seqVisibleRef.current = nowVisible;
      // Returning to visible: re-seat lastSampleMs so the hidden gap is never
      // integrated, AND (Round 2.5: WebView2 throttles rAF on focus loss without
      // flipping visibilityState, so the clock may have quietly drifted) re-seat
      // seqTimeMs from the real media position if a clip is currently the active
      // element -- the picture is ground truth after a background gap.
      let seatMs = seqClockRef.current.seqTimeMs;
      const seq = filmSeqRef.current;
      const v = getFilmVideo(activeFilmSlotRef.current);
      // readyState >= HAVE_CURRENT_DATA (2): guard against a mid-promotion slot
      // whose currentTime is still 0/stale for a few frames (Round 2.5) -- that
      // would snap the clock back to the clip's film-start.
      if (nowVisible && seq && v && v.readyState >= 2 && !cardHoldRef.current && !isSeekingRef.current && !seekPendingRef.current) {
        seatMs = mediaToFilm(seq, filmPlayIdxRef.current, v.currentTime * 1000);
      }
      seqClockRef.current = { seqTimeMs: seatMs, lastSampleMs: performance.now() };
    };
    document.addEventListener("visibilitychange", onVis);
    seqVisibleRef.current = document.visibilityState === "visible";

    const tick = () => {
      const seq = filmSeqRef.current;
      if (seq) {
        // #174 fix: a clip plays its FULL media length, but its telescoped
        // sequence span is one xfade shorter. Ceil the free-running clock at the
        // ACTIVE item's telescoped end so the needle PARKS at the cut during the
        // crossfade-overlap tail instead of over-running past it (which reconcile
        // then hard-snaps backward -- the exact #164 backstep). filmEnd == totalMs
        // on the final element, so this is a no-op there.
        const activeItem = seq.items.find(
          (it) => it.kind === "clip" && it.index === filmPlayIdxRef.current,
        );
        const ceilMs = activeItem && !cardHoldRef.current ? activeItem.filmEndMs : seq.totalMs;
        seqClockRef.current = advanceSequenceClock(seqClockRef.current, performance.now(), {
          visible: seqVisibleRef.current,
          isPlaying: isPlayingRef.current && !cardHoldRef.current && !seekPendingRef.current && !filmEntryLoadPending(), // #278: hold at the click while the target loads; #315: hold the needle while the first clip loads
          totalMs: Math.min(seq.totalMs, ceilMs),
        });
        // #197: start the advance from this frame loop (~60 Hz) instead of waiting for the
        // <video>'s `timeupdate` (~4 Hz), which added up to ~250 ms of needle standstill at every
        // cut. The trigger is MEDIA-based, so a slow / cold-loading clip can never be advanced
        // early by the free-running clock: the active slot must really be playing its own clip and
        // have reached the clip's RULER end -- its trim end minus the transition overlap (equal to
        // the trim end when there is no transition). With an overlap the outgoing clip then keeps
        // playing under the fade. The video's own timeupdate/ended stays as a fallback (see
        // advanceFilmClip).
        if (
          activeItem && filmModeRef.current && isPlayingRef.current && !cardHoldRef.current && !seekPendingRef.current &&
          advanceFiredIdxRef.current !== filmPlayIdxRef.current
        ) {
          const av = getFilmVideo(activeFilmSlotRef.current);
          const ac = inFilmRef.current[filmPlayIdxRef.current];
          // The last item is only followed here in a film with no fades at all (#284: per cut).
          const followed = activeItem.filmEndMs < seq.totalMs - 1 || seq.items.every((it) => it.fadeOutMs <= 0);
          if (
            followed && !!av && !!ac && av.dataset.clipId === ac.id && !av.paused && av.readyState >= 2 &&
            av.currentTime >= (ac.out_ms ?? ac.duration_ms) / 1000 - activeItem.fadeOutMs / 1000 - 0.02
          ) {
            advanceFiredIdxRef.current = filmPlayIdxRef.current;
            advanceRef.current(true);
          }
        }
        const now = performance.now();
        if (now - seqNeedleWriteRef.current >= 50) {
          seqNeedleWriteRef.current = now;
          setSeqNeedle(seqClockRef.current.seqTimeMs, "raf");
        }
      }
      seqRafRef.current = requestAnimationFrame(tick);
    };
    seqRafRef.current = requestAnimationFrame(tick);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      if (seqRafRef.current !== null) cancelAnimationFrame(seqRafRef.current);
      seqRafRef.current = null;
    };
  }, [viewMode]);

  // #42: a Film-view trim selection never carries across a Clip/Film switch.
  useEffect(() => {
    trimDragRef.current = null;
    trimDragValRef.current = null;
    trimParkRef.current = null;
    trimSeekRef.current = { want: null, busy: false };
    setFilmTrim(null);
  }, [viewMode]);

  // #42: after a trim (or its undo or a failed save) changed the cut list, park the player just
  // before the changed join, paused, so one press of Play shows it. Runs after the render that
  // rebuilt inFilmRef / filmSeqRef from the new clips.
  useEffect(() => {
    const park = trimParkRef.current;
    trimParkRef.current = null;
    const removed = removedOnScreenRef.current;
    removedOnScreenRef.current = null;
    if (removed !== null && viewMode === "film" && filmSeqRef.current) {
      const item = clipItem(filmSeqRef.current, Math.min(removed, inFilmRef.current.length - 1));
      if (item) seekFilmTo(item.filmStartMs, false, true);
      return;
    }
    if (!park || viewMode !== "film") return;
    const idx = inFilmRef.current.findIndex((c) => c.id === park.cutId);
    const seq = filmSeqRef.current;
    if (idx < 0 || !seq) return;
    seekFilmTo(trimParkMs(seq, idx, park.side), false, true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clips]);

  // Enter/exit film mode
  useEffect(() => {
    filmModeRef.current = viewMode === "film";
    // #278: leaving (or entering) film mode drops any pending seek; the incoming slot was muted at
    // the click, so release it and forget its clip or a later promotion would play it silent.
    dropPendingSeek();
    cancelPreviewFades(); // #197
    if (viewMode === "film") {
      // Leaving clip mode: pause + hide the clip slots (clip mode is no longer active, so
      // blanking them here does not violate the never-blank-while-active rule).
      activeClipVideo()?.pause();
      hideBothClipSlots();
      setIsPlaying(false);
      activeFilmSlotRef.current = "a";
      setFilmPlayIdx(0);
      filmPlayIdxRef.current = 0;
      anchorSeqClock(0); // #165: start the sequence clock at film-time 0
      resetFilmPlaybackRate();
      if (import.meta.env.DEV) {
        (window as unknown as { __rc_seqSnapCount?: number }).__rc_seqSnapCount = 0;
      }
      {
        const seq0 = filmSeqRef.current;
        const firstItem = seq0?.items[0];
        diagLog(`185 film-enter items=${seq0?.items.length ?? 0} firstKind=${firstItem?.kind ?? "?"} firstSegWidth=${firstItem ? Math.round(firstItem.filmEndMs - firstItem.filmStartMs) : -1} clip0FilmStart=${Math.round(seq0?.items.find((it) => it.kind === "clip" && it.index === 0)?.filmStartMs ?? -1)} t=${performance.now().toFixed(0)}`);
      }
      filmEntryLoadRef.current = null; // #315
      if (inFilmRef.current.length > 0) loadIntoSlot(0, "a", undefined, false);
      else setSlotVisible("a");
    } else {
      filmEntryLoadRef.current = null; // #315
      // Entering clip mode: pause + hide film slots, then re-reveal the active clip slot.
      // The clip slots' src/decoded frame were never touched while in film mode, so the
      // last frame is still intact — reveal it (no reload, no flash). Reveal BEFORE the
      // film slots vanish so there is never a blank moment.
      filmVideoARef.current?.pause();
      filmVideoBRef.current?.pause();
      const activeClip = getClipVideo(activeClipSlotRef.current);
      if (activeClip?.src) {
        setClipSlotVisible(activeClipSlotRef.current);
      } else if (selectedClip) {
        loadClipIntoSlot(selectedClip); // never loaded yet (e.g. mounted straight into film)
      }
      setSlotVisible("none");
      setIsPlaying(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode]);

  const sourceClips = clips.filter(c => c.include === 0);
  const inFilm = clips.filter((c) => c.include === 1).sort((a, b) => a.sort_order - b.sort_order);
  filmIdsRef.current = inFilm.map((c) => c.id);
  inFilmRef.current = inFilm;
  const inFilmCount = inFilm.length;
  // #42: the cut open in Film view's trim bar, its position, and whether the player shows it now.
  const filmTrimIdx = filmTrim ? inFilm.findIndex((c) => c.id === filmTrim.cutId) : -1;
  const filmTrimCut = filmTrimIdx >= 0 ? inFilm[filmTrimIdx] : null;
  const filmTrimOnScreen = !!filmTrimCut && !cardHold && inFilm[filmPlayIdx]?.id === filmTrimCut.id;
  // While a drag has moved a point, the handle is the position: the playhead marker would only cover its label.
  const filmTrimChanged = !!filmTrimCut && (filmTrim!.inMs !== (filmTrimCut.in_ms ?? 0) || filmTrim!.outMs !== (filmTrimCut.out_ms ?? filmTrimCut.duration_ms));
  const trimUndoVisible = !!trimUndo && inFilm.some((c) => c.id === trimUndo.cutId);
  // #62: displayed runtime subtracts transition overlap (telescoped, like the render).
  const totalMs = effectiveFilmMs(inFilm, readTransitionConfig(projectId ?? ""), readPlacedCards(projectId ?? ""));

  // #74/#149: card tiles for the filmstrip. Cards are edited on Arrange and persisted to the store,
  // so Trimmer reads them via readPlacedCards (no live in-memory state here).
  const filmPlacedCards = readPlacedCards(projectId ?? "");
  const filmCardsForStrip: PositionedCard[] = filmPlacedCards.map((c) => ({
    card: { id: c.id, color: c.color, text: c.text },
    beforeClipId: c.beforeClipId,
  }));

  // #165: authoritative sequence for the film-mode clock/needle. Same inputs the
  // StickyFilmStrip ruler uses (inFilm + transition config + placed cards), so the
  // needle and the ruler cannot geometrically disagree. Stashed in a ref for the
  // rAF loop; the loop reads `filmSeqRef.current`, never this local.
  const filmSeq = buildSequence(inFilm, readTransitionConfig(projectId ?? ""), filmPlacedCards);
  filmSeqRef.current = filmSeq;

  // Film playhead: how far we are in render-time (ms), for the StickyFilmStrip cursor.
  // #165: the CLIP-playback needle is now a pure projection of the authoritative
  // sequence clock (`seqNeedleMs`) -- it no longer derives from
  // `filmPlayheadAtClip(...) + (currentMs - in_ms)`, which stepped backward ~xfadeMs
  // at every crossfade cut (#164). The CARD-region needle is unchanged: a 3s card
  // hold still rides `cardHoldElapsedMs` clamped to the telescoped card-region width
  // (that wall-clock -> telescoped remap is card-specific; the clock is paused while
  // parked on a card and re-anchored to the next clip's start when the hold ends).
  // #190: the held card's own telescoped width (depends on its position), not one shared value.
  const filmCardRegionMs = (cardHold && cardTimingAt(filmSeq, cardHold.filmMs)?.regionMs) || CARD_PLAIN_MS;
  const filmPositionMs = viewMode === "film"
    ? (cardHold
        // #150 animate the needle across the autoplay hold; #163 clamp to the card-region
        // width so it parks at the card's end (== the next clip's start) instead of
        // overshooting into the following clip while the 3s hold runs out.
        ? cardHold.filmMs + Math.min(cardHoldElapsedMs, filmCardRegionMs)
        : inFilm.length > 0
          ? seqNeedleMs
          : undefined)
    : undefined;

  // #36: in film mode, the MediaPantry highlight follows the source clip of the
  // cut under the needle -- a pure render-derived decoration, never the real
  // `selectedClip` selection state. `filmToItem` is the same authoritative
  // telescoped-clock resolver the strip ruler uses, so the highlight switches at
  // the exact crossfade boundary and is null while the needle sits inside a card
  // region (nothing in the source list is "playing" over a card). Computed in the
  // render body (not a playback callback), so `filmSeq`/`inFilm` are always fresh.
  const filmHighlightSourceId = (() => {
    if (viewMode !== "film" || filmPositionMs == null || inFilm.length === 0) return null;
    // Parked on a card (open/mid-roll/close) -- nothing in the source list is
    // "playing". Tie this to `cardHold` directly, not just the resolved item, so
    // the highlight clears on the exact render the card overlay appears.
    if (cardHold) return null;
    const it = filmToItem(filmSeq, filmPositionMs);
    if (it.kind !== "clip") return null;
    const cut = inFilm[it.index];
    if (!cut) return null;
    return sourceClips.find((sc) => sc.local_path === cut.local_path)?.id ?? null;
  })();
  const configured = useConfiguredTabs(projectId ?? "");
  const transitionVal = (() => { try { const tc = readTransitionConfig(projectId ?? ""); return tc.shuffleBetween ? "shuffle" : (tc.between !== "none" ? tc.between : null); } catch { return null; } })();
  const soundMoodVal = (() => { try { const raw = getRenderPref(`rc_sound_${projectId}`); return raw ? (JSON.parse(raw) as { mood?: string }).mood ?? null : null; } catch { return null; } })();

  const cutPaths = new Set(clips.filter(c => c.include === 1).map(c => c.local_path));
  const alreadyCutRegions = selectedClip
    ? clips
        .filter(c =>
          c.include === 1 &&
          c.local_path === selectedClip.local_path &&
          c.id !== selectedClip.id
        )
        .map(c => ({ inMs: c.in_ms ?? 0, outMs: c.out_ms ?? c.duration_ms ?? 0 }))
        .filter(r => r.outMs > r.inMs)
    : [];
  const sourceIdx = clip
    ? (clip.include === 0
        ? sourceClips.findIndex(c => c.id === clip.id)
        : sourceClips.findIndex(c => c.local_path === clip.local_path))
    : -1;
  const canGoPrev = sourceIdx > 0;
  const canGoNext = sourceIdx < sourceClips.length - 1;

  if (loading) {
    return (
      <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center">
        <span className="inline-block w-8 h-8 border-2 border-[#FF8A65] border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!clip) {
    return (
      <div className="min-h-screen bg-[#0a0a0a] text-[#e5e5e5] flex items-center justify-center">
        <div className="text-center space-y-4">
          <p className="text-[#e5e5e5]/60">No clips found.</p>
          <button
            onClick={() => navigate("/upload")}
            className="px-5 py-2.5 bg-[#FF8A65] text-[#0a0a0a] font-semibold rounded-md hover:bg-[#ff9e7a] transition-colors"
          >
            Back to Upload
          </button>
        </div>
      </div>
    );
  }

  // The file named under the player is the one on screen (Film view plays its own cut, not Clip view's).
  const playerClip = viewMode === "film" ? inFilm[filmPlayIdx] ?? clip : clip;

  const clipControls = (
    <div className="flex flex-col w-full h-full gap-3 py-2 justify-center">
      <button
        data-testid="btn-add-to-film"
        onClick={() => {
          const sourceRow = clips.find(c => c.include === 0 && c.local_path === clip.local_path);
          handleAddCutForClip(sourceRow ?? clip, inMs, outMs);
        }}
        className="w-full py-4 bg-[#FF8A65] text-[#0a0a0a] font-semibold rounded-md text-sm hover:bg-[#ff9e7a] transition-colors flex-shrink-0"
      >
        + Add to Film
      </button>
      <p className="text-sm text-[#e5e5e5] text-center leading-tight flex-shrink-0">
        {inFilmCount === 0 ? "No clips added yet" : `${inFilmCount} clip${inFilmCount !== 1 ? "s" : ""} in film`}
      </p>
      {filmActiveId && (
        <button
          onClick={() => {
            const cut = clips.find(c => c.id === filmActiveId);
            if (cut) { handleDeleteCut(cut); setFilmActiveId(null); }
          }}
          className="w-full py-2.5 border border-red-500/40 text-red-400 text-sm rounded-md hover:border-red-500/70 hover:bg-red-500/10 transition-colors flex-shrink-0"
        >
          Remove from film
        </button>
      )}
    </div>
  );

  return (
    <EditorShell
      projectId={projectId!}
      projectName={projectName}
      clipCount={inFilmCount}
      totalMs={totalMs}
      activeTab="trim"
      configured={configured}
      leftPanel={
        <MediaPantry
          clips={sourceClips}
          selectedId={
            viewMode === "film"
              ? filmHighlightSourceId
              : (clip.include === 0 ? clip.id : sourceClips.find(sc => sc.local_path === clip.local_path)?.id ?? null)
          }
          onSelect={handlePantrySelect}
          inFilmPaths={cutPaths}
          onAddClips={handleAddClips}
          onRemoveClip={handleRemovePantryClip}
          pendingAddCount={pendingAddCount}
        />
      }
      transitionValue={transitionVal}
      soundMood={soundMoodVal}
      timelineGutter={
        (filmActiveId || (viewMode === "film" && proxyFallbackClipId)) ? (
          <div className="h-full flex flex-col items-start gap-2 p-3">
            {filmActiveId && (
              <button
                type="button"
                onClick={() => {
                  const cut = clips.find(c => c.id === filmActiveId);
                  if (cut) { handleDeleteCut(cut); setFilmActiveId(null); }
                }}
                className="w-10 h-10 rounded-full border border-red-400/60 text-red-400 hover:bg-red-400/10 hover:border-red-400 flex items-center justify-center transition-all duration-200 flex-shrink-0"
                title="Remove clip from film"
              >
                <Trash2 size={18} />
              </button>
            )}
            {viewMode === "film" && proxyFallbackClipId && (
              <div className="w-full bg-white/5 border border-white/10 border-l-2 border-l-[#FF8A65] rounded-md p-3 flex items-start justify-between gap-2">
                <p className="text-sm text-[#e5e5e5]">Video may look choppy right now -- it'll smooth out on its own.</p>
                <button
                  type="button"
                  onClick={() => setProxyFallbackClipId(null)}
                  className="text-[#a3a3a3] hover:text-[#e5e5e5] flex-shrink-0 leading-none"
                  aria-label="Dismiss"
                >
                  &times;
                </button>
              </div>
            )}
          </div>
        ) : null
      }
      timelineHud={
        <StickyFilmStrip
          clips={clips}
          projectId={projectId!}
          activeId={filmActiveId}
          onDeleteClip={(clipId) => {
            const cut = clips.find(c => c.id === clipId);
            if (cut) { handleDeleteCut(cut); if (filmActiveId === clipId) setFilmActiveId(null); }
          }}
          onSelectClip={(clipId) => {
            if (viewMode === "clip") {
              const cut = clips.find(c => c.id === clipId && c.include === 1);
              if (cut) handleFilmSelect(cut);
            } else {
              selectFilmCut(clipId); // #42
            }
          }}
          onReorder={handleReorder}
          playheadMs={filmPositionMs}
          onSeek={viewMode === "film" ? seekFilmTo : undefined}
          transitionConfig={readTransitionConfig(projectId ?? "")}
          cards={filmCardsForStrip}
          onDropCut={viewMode === "clip" ? handleDropCutAtIndex : undefined}
        />
      }
    >
      {/* Center content: video area (flex-1) + clip controls column */}
      <div className="flex flex-1 min-w-0 h-full overflow-hidden">
        {/* Video + TrimBar */}
        <div className="flex flex-col flex-1 min-w-0 gap-3 px-4 py-3 overflow-hidden">
          {/* Clip / Film toggle — only visible when film has clips */}
          {inFilmCount > 0 && (
            <div className="flex self-center flex-shrink-0">
              <button
                data-testid="trim-viewmode-clip"
                onClick={() => setViewMode("clip")}
                className={`px-4 py-1 text-xs rounded-l-md border transition-colors ${
                  viewMode === "clip"
                    ? "bg-white/15 border-white/40 text-white"
                    : "border-white/20 text-[#a3a3a3] hover:text-white"
                }`}
              >
                Clip
              </button>
              <button
                data-testid="trim-viewmode-film"
                onClick={() => { setFilmPlayIdx(0); setViewMode("film"); }}
                className={`px-4 py-1 text-xs rounded-r-md border-t border-r border-b transition-colors ${
                  viewMode === "film"
                    ? "bg-white/15 border-white/40 text-white"
                    : "border-white/20 text-[#a3a3a3] hover:text-white"
                }`}
              >
                Film
              </button>
            </div>
          )}
          {/* U5b item 5b: flex row flanks the video with film prev/next. Sizing
              (flex-1 / videoHeight resize override) lives on THIS row; the inner
              container is h-full so the resize handle still measures the same height. */}
          <div
            className="flex gap-4 w-full flex-1 min-h-0"
            style={videoHeight != null ? { flex: "none", height: videoHeight } : {}}
          >
            <button
              type="button"
              data-testid={viewMode === "film" ? "trim-film-prev" : "trim-clip-prev"}
              onClick={() => viewMode === "film" ? gotoFilmClip(-1) : handleNav(-1)}
              disabled={viewMode === "film" ? filmPlayIdx <= 0 : !canGoPrev}
              className="self-center flex-shrink-0 flex items-center gap-1 border border-white/30 text-[#e5e5e5] rounded-md hover:border-white/60 hover:bg-white/5 px-3 py-2 text-sm transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ChevronLeft size={14} />
              Prev
            </button>
          <div
            ref={videoContainerRef}
            className="rounded-xl overflow-hidden bg-black relative flex-1 min-h-0 h-full"
          >
            {/* ── Clip mode video A (dual-buffer, #10) — src/opacity set imperatively ── */}
            <video
              ref={clipVideoARef}
              preload="auto"
              playsInline
              className="absolute inset-0 w-full h-full object-contain cursor-pointer"
              onClick={togglePlay}
              onPause={() => { if (viewMode === "clip" && activeClipSlotRef.current === "a") setIsPlaying(false); }}
              onPlay={() => { if (viewMode === "clip" && activeClipSlotRef.current === "a") setIsPlaying(true); }}
              onTimeUpdate={(e) => {
                if (viewMode !== "clip" || activeClipSlotRef.current !== "a") return;
                if (!isSeekingRef.current) setCurrentMs(Math.round((e.currentTarget as HTMLVideoElement).currentTime * 1000));
              }}
              onSeeked={(e) => {
                if (activeClipSlotRef.current !== "a") return;
                isSeekingRef.current = false;
                if (viewMode === "clip") setCurrentMs(Math.round((e.currentTarget as HTMLVideoElement).currentTime * 1000));
              }}
              onCanPlay={() => { if (!filmModeRef.current) setVideoCanPlay(true); }}
              onError={() => handleClipSlotError(clip)}
            />

            {/* ── Clip mode video B (dual-buffer, #10) ── */}
            <video
              ref={clipVideoBRef}
              preload="auto"
              playsInline
              className="absolute inset-0 w-full h-full object-contain cursor-pointer"
              onClick={togglePlay}
              onPause={() => { if (viewMode === "clip" && activeClipSlotRef.current === "b") setIsPlaying(false); }}
              onPlay={() => { if (viewMode === "clip" && activeClipSlotRef.current === "b") setIsPlaying(true); }}
              onTimeUpdate={(e) => {
                if (viewMode !== "clip" || activeClipSlotRef.current !== "b") return;
                if (!isSeekingRef.current) setCurrentMs(Math.round((e.currentTarget as HTMLVideoElement).currentTime * 1000));
              }}
              onSeeked={(e) => {
                if (activeClipSlotRef.current !== "b") return;
                isSeekingRef.current = false;
                if (viewMode === "clip") setCurrentMs(Math.round((e.currentTarget as HTMLVideoElement).currentTime * 1000));
              }}
              onCanPlay={() => { if (!filmModeRef.current) setVideoCanPlay(true); }}
              onError={() => handleClipSlotError(clip)}
            />

            {/* ── Film video A (dual-buffer) ── */}
            <video
              ref={filmVideoARef}
              data-testid="trim-film-video-a"
              preload="auto"
              playsInline
              className="absolute inset-0 w-full h-full object-contain cursor-pointer"
              onClick={togglePlay}
              // #150: a card hold pauses this element on purpose (nothing to show) while the
              // FILM keeps "playing" — the native pause event fires asynchronously, after
              // advanceFilmClip's card branch already returned, so it must not stomp isPlaying
              // back to false mid-autoplay. Skip while a card hold is active; togglePlay's own
              // card branch is the sole owner of isPlaying in that state.
              onPause={() => { if (activeFilmSlotRef.current === "a" && !cardHoldAutoplayRef.current && !seekPendingRef.current && !filmEntryLoadPending()) setIsPlaying(false); }}
              onPlay={() => { if (activeFilmSlotRef.current === "a" && !cardHoldAutoplayRef.current && !seekPendingRef.current && !filmEntryLoadPending()) setIsPlaying(true); }}
              onTimeUpdate={(e) => {
                if (activeFilmSlotRef.current !== "a") return;
                const sec = (e.currentTarget as HTMLVideoElement).currentTime;
                if (!isSeekingRef.current) setCurrentMs(Math.round(sec * 1000));
                handleFilmTimeUpdate("a", sec);
              }}
              onSeeked={() => { if (activeFilmSlotRef.current === "a") isSeekingRef.current = false; }}
              onError={() => handleFilmSlotError("a")}
            />

            {/* ── Film video B (dual-buffer) ── */}
            <video
              ref={filmVideoBRef}
              data-testid="trim-film-video-b"
              preload="auto"
              playsInline
              className="absolute inset-0 w-full h-full object-contain cursor-pointer"
              onClick={togglePlay}
              onPause={() => { if (activeFilmSlotRef.current === "b" && !cardHoldAutoplayRef.current && !seekPendingRef.current && !filmEntryLoadPending()) setIsPlaying(false); }}
              onPlay={() => { if (activeFilmSlotRef.current === "b" && !cardHoldAutoplayRef.current && !seekPendingRef.current && !filmEntryLoadPending()) setIsPlaying(true); }}
              onTimeUpdate={(e) => {
                if (activeFilmSlotRef.current !== "b") return;
                const sec = (e.currentTarget as HTMLVideoElement).currentTime;
                if (!isSeekingRef.current) setCurrentMs(Math.round(sec * 1000));
                handleFilmTimeUpdate("b", sec);
              }}
              onSeeked={() => { if (activeFilmSlotRef.current === "b") isSeekingRef.current = false; }}
              onError={() => handleFilmSlotError("b")}
            />

            {/* Clip mode failure states */}
            {viewMode === "clip" && sourceFailed && clip.thumbnail_data && (
              <img src={clip.thumbnail_data} alt="" className="absolute inset-0 w-full h-full object-contain" />
            )}
            {viewMode === "clip" && sourceFailed && !clip.proxy_path && (
              <div className="absolute bottom-2 right-2 flex items-center gap-1.5 bg-black/70 px-2.5 py-1.5 rounded-md pointer-events-none">
                <span className="w-3 h-3 border border-[#FF8A65] border-t-transparent rounded-full animate-spin flex-shrink-0" />
                <span className="text-[10px] text-[#e5e5e5]/80 leading-none">Generating video...</span>
              </div>
            )}
            {/* Position counter overlay — film mode shows film clip index, clip mode shows source clip index */}
            {viewMode === "film" && inFilmCount > 0 && (
              <div className="absolute top-2 left-2 bg-black/60 text-[#e5e5e5] text-xs px-2 py-0.5 rounded pointer-events-none z-10">
                {filmPlayIdx + 1} / {inFilmCount}
              </div>
            )}
            {viewMode === "clip" && sourceClips.length > 1 && (
              <div className="absolute top-2 left-2 bg-black/60 text-[#e5e5e5] text-xs px-2 py-0.5 rounded pointer-events-none z-10">
                {sourceIdx + 1} / {sourceClips.length}
              </div>
            )}
            {/* #74: card-colour hold — shown when the playhead is parked on an open/close card
                region (paused, film mode). Solid colour mirrors the strip card tile.
                Text is interim: the final preview uses card preview proxies (#76). */}
            {/* #150: shown throughout the autoplay hold too, not just while paused. */}
            {/* #197: the card dissolving OUT under the clip that just started (visual only). */}
            {viewMode === "film" && fadingCard && !cardHold && (
              <div
                data-testid="trim-card-fade"
                className="absolute inset-0 z-20 pointer-events-none flex items-center justify-center"
                style={{ background: fadingCard.color, animation: `rc-card-fade-out ${fadingCard.ms}ms linear both` }}
              >
                {(fadingCard.text || fadingCard.subtitle) && (
                  <div className="flex flex-col items-center gap-2 px-8 select-none">
                    {fadingCard.text && (
                      <p
                        className="text-center font-semibold"
                        style={{ color: cardTextColor(fadingCard.color), fontSize: "clamp(1.25rem, 3vw, 2.5rem)" }}
                      >
                        {fadingCard.text}
                      </p>
                    )}
                    {fadingCard.subtitle && (
                      <p
                        className="text-center font-normal"
                        style={{ color: cardTextColor(fadingCard.color), fontSize: "clamp(0.875rem, 1.8vw, 1.5rem)", opacity: 0.75 }}
                      >
                        {fadingCard.subtitle}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
            {viewMode === "film" && cardHold && (
              <div
                data-testid="trim-card-hold"
                className="absolute inset-0 z-20 pointer-events-none flex items-center justify-center"
                style={{
                  background: cardHold.color,
                  // #197: dissolve in over the clip tail that is still playing underneath
                  animation: cardHold.fadeInMs ? `rc-card-fade-in ${cardHold.fadeInMs}ms linear both` : undefined,
                }}
              >
                {(cardHold.text || cardHold.subtitle) && (
                  <div className="flex flex-col items-center gap-2 px-8 select-none">
                    {cardHold.text && (
                      <p
                        className="text-center font-semibold"
                        style={{
                          color: cardTextColor(cardHold.color),
                          fontSize: "clamp(1.25rem, 3vw, 2.5rem)",
                        }}
                      >
                        {cardHold.text}
                      </p>
                    )}
                    {cardHold.subtitle && (
                      <p
                        className="text-center font-normal"
                        style={{
                          color: cardTextColor(cardHold.color),
                          fontSize: "clamp(0.875rem, 1.8vw, 1.5rem)",
                          opacity: 0.75,
                        }}
                      >
                        {cardHold.subtitle}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
            <button
              type="button"
              data-testid={viewMode === "film" ? "trim-film-next" : "trim-clip-next"}
              onClick={() => viewMode === "film" ? gotoFilmClip(1) : handleNav(1)}
              disabled={viewMode === "film" ? filmPlayIdx >= inFilmCount - 1 : !canGoNext}
              className="self-center flex-shrink-0 flex items-center gap-1 border border-white/30 text-[#e5e5e5] rounded-md hover:border-white/60 hover:bg-white/5 px-3 py-2 text-sm transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Next
              <ChevronRight size={14} />
            </button>
          </div>

          <div
            className="w-full h-2 flex items-center justify-center cursor-ns-resize group flex-shrink-0"
            onPointerDown={onResizePointerDown}
            onPointerMove={onResizePointerMove}
            onPointerUp={onResizePointerUp}
          >
            <div className="w-8 h-0.5 rounded-full bg-white/20 group-hover:bg-white/50 transition-colors" />
          </div>

          <div className="flex items-center gap-3 w-full">
            <button
              data-testid="trim-playpause"
              onClick={togglePlay}
              disabled={viewMode === "clip" && !videoCanPlay}
              title={viewMode === "clip" && !videoCanPlay ? "Generating video preview, please wait..." : undefined}
              className="w-10 h-10 rounded-full bg-[#FF8A65] text-white flex items-center justify-center hover:bg-[#ff9e7a] transition-all duration-200 flex-shrink-0 disabled:opacity-30 disabled:cursor-not-allowed"
            >
              {isPlaying
                ? <Pause size={22} fill="currentColor" stroke="#0a0a0a" strokeWidth={1.5} />
                : <Play  size={22} fill="currentColor" stroke="#0a0a0a" strokeWidth={1.5} />}
            </button>
            <input
              type="range" min={0} max={1} step={0.05} value={volume}
              onChange={(e) => setVolume(Number(e.target.value))}
              className="w-20 accent-[#FF8A65]"
              title="Volume"
            />
            <span className="text-[10px] text-[#e5e5e5] ml-2 truncate">
              {playerClip.filename} &middot; {playerClip.width}x{playerClip.height}
            </span>
          </div>

          {viewMode === "clip" && (
            <div className="w-full">
              <TrimBar
                durationMs={clip.duration_ms}
                inMs={inMs}
                outMs={outMs}
                currentMs={currentMs}
                waveformData={selectedClip?.waveform_data}
                alreadyCutRegions={alreadyCutRegions}
                onInChange={handleInChange}
                onOutChange={handleOutChange}
                onCommit={saveCurrentClip}
                onSeek={handleSeek}
                onDragCutStart={() => {}}
              />
            </div>
          )}

          {/* #42: Film view -- trim the selected cut. Saves that cut only, on release. */}
          {viewMode === "film" && filmTrimCut && (
            <div className="w-full" data-testid="film-trim-panel">
              <div className="flex items-center justify-between mb-1 px-1">
                <span className="text-sm text-[#e5e5e5]" data-testid="film-trim-label">
                  Trimming cut {filmTrimIdx + 1} of {inFilmCount} &middot; {filmTrimCut.filename}
                </span>
                <button
                  type="button"
                  data-testid="film-trim-done"
                  onClick={closeFilmTrim}
                  className="text-xs px-3 py-1 border border-white/30 rounded-md text-[#e5e5e5] hover:border-white/60 hover:bg-white/5 transition-colors"
                >
                  Done
                </button>
              </div>
              <TrimBar
                durationMs={filmTrimCut.duration_ms}
                inMs={filmTrim!.inMs}
                outMs={filmTrim!.outMs}
                currentMs={currentMs}
                hidePlayhead={!filmTrimOnScreen || filmTrimChanged}
                waveformData={filmTrimCut.waveform_data ?? sourceClips.find(sc => sc.local_path === filmTrimCut.local_path)?.waveform_data}
                alreadyCutRegions={clips
                  .filter(c => c.include === 1 && c.local_path === filmTrimCut.local_path && c.id !== filmTrimCut.id)
                  .map(c => ({ inMs: c.in_ms ?? 0, outMs: c.out_ms ?? c.duration_ms }))}
                originalInMs={filmTrimCut.in_ms ?? 0}
                originalOutMs={filmTrimCut.out_ms ?? filmTrimCut.duration_ms}
                onInChange={(ms) => handleFilmTrimChange("in", ms)}
                onOutChange={(ms) => handleFilmTrimChange("out", ms)}
                onCommit={commitFilmTrim}
                onCancel={cancelFilmTrim}
                onSeek={seekWithinTrimCut}
              />
            </div>
          )}
        </div>

        {/* Prev / Next / Add to Film — right column (w-48 matches effects panel below) */}
        <div className="w-48 flex-shrink-0 flex px-3 py-4 border-l border-white/10">
          {viewMode === "film" ? (
            <div className="flex flex-col w-full h-full gap-3 py-2">
              <p className="text-sm text-[#a3a3a3] text-center">Film preview</p>
              <button
                onClick={() => seekFilmTo(0)}
                className="w-full py-4 border border-white/30 rounded-md text-sm text-[#e5e5e5] hover:border-white/60 hover:bg-white/5 transition-colors flex-shrink-0"
              >
                &#8635; Restart
              </button>
              <p className="text-sm text-[#e5e5e5] text-center flex-shrink-0">
                {inFilmCount} clip{inFilmCount !== 1 ? "s" : ""} in film
              </p>
              {trimUndoVisible && (
                <button
                  type="button"
                  data-testid="film-trim-undo"
                  onClick={undoTrim}
                  title="Available until you close RushCut"
                  className="w-full py-3 border border-white/30 rounded-md text-sm text-[#e5e5e5] hover:border-white/60 hover:bg-white/5 transition-colors flex-shrink-0"
                >
                  Undo trim
                </button>
              )}
            </div>
          ) : (
            clipControls
          )}
        </div>
      </div>

      {/* Toast — duplicate cut guard + duplicate add-clips guard. Bottom-left, under the Media
          Pantry column (#133 follow-up: centered placement sat under the trimline/timeline and
          was easy to miss; user asked to move it to the free space under the pantry instead). */}
      {toast && (
        <div className="fixed bottom-20 left-4 z-50 max-w-[13rem] px-4 py-2.5 bg-[#1a1a1a] border border-white/15 border-l-2 border-l-[#FF8A65] rounded-md shadow-lg shadow-black/50 pointer-events-none">
          <p className="text-sm text-[#e5e5e5]">{toast}</p>
        </div>
      )}

    </EditorShell>
  );
}
