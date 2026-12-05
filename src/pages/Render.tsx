import { useState, useEffect, useRef } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { Check, Play, Folder, RotateCcw, ChevronDown } from "lucide-react";
import type { ProjectWithClips, JobConfig, PipelineProgressEvent, Job } from "@/types/project";
import { EditorShell } from "@/components/EditorShell";
import { useConfiguredTabs } from "@/hooks/useConfiguredTabs";
import { projectCache } from "@/utils/projectCache";
import { buildJobConfig, readTransitionConfig, readPlacedCards } from "@/utils/buildJobConfig";
import { effectiveFilmMs } from "@/utils/filmDuration";
import { getRenderPref, setRenderPref, removeRenderPref } from "@/utils/renderStore";
import { absoluteDateTime } from "@/utils/timeAgo";
import { upgradeNoticeText } from "@/utils/upgradeNotice";
import { resLabel, durationLabel, formatFileSize } from "@/utils/jobMeta";
import { PHASES, phaseOf } from "@/utils/exportPhase";

// T5: metadata shown on the film/done view. `iso` is the render timestamp,
// `analysisDuration` is the pipeline-reported duration used only as a fallback
// when the real <video> element duration is unavailable (file missing).
type DoneMeta = { iso: string | null; res: string | null; analysisDuration: string | null };

// Basename of a Windows path, e.g. "C:\clips\processed\clips-01.mp4" -> "clips-01.mp4".
function pathBasename(p: string): string {
  return p.replace(/\\/g, "/").split("/").pop() ?? p;
}

// Directory portion of a Windows path, preserving original separators.
function pathDirname(p: string): string {
  const sep = p.includes("\\") ? "\\" : "/";
  const parts = p.split(sep);
  parts.pop();
  return parts.join(sep);
}

// Compact date+time for the stats card, e.g. "13 Jun · 15:16".
function shortDateTime(iso: string | null | undefined): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "--";
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${day} · ${time}`;
}

// Seconds -> "m:ss" (floored to match the native video control's displayed total).
function fmtDuration(sec: number): string {
  const t = Math.floor(sec);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

// T5: render situation returned by get_render_status_cmd.
type RenderStatusResult = { active_job: Job | null; latest_render: Job | null };

const STAGE_LABELS: Record<string, string> = {
  normalise:    "Normalising clips...",
  silence_trim: "Trimming silence...",
  zoom:         "Applying zoom...",
  cards:        "Adding title cards...",
  render:       "Building transitions...",
  music:        "Mixing music...",
  loudnorm:     "Loudness normalisation...",
  // #265: pipeline/render.py sends the DISPLAY TEXT "Rendering" for the whole-film encode
  // step (clips + transitions + zoom + cards in one pass), never the bare key above.
  Rendering:    "Assembling your film...",
};

// #262: backend error strings (Rust/pipeline) still say "render"; show them as "export".
// Display only: comparisons elsewhere use the raw string.
function exportWording(msg: string | null): string | null {
  if (msg == null) return msg;
  return msg
    .replace(/\bRendering\b/g, "Exporting").replace(/\brendering\b/g, "exporting")
    .replace(/\bRendered\b/g, "Exported").replace(/\brendered\b/g, "exported")
    .replace(/\bRender\b/g, "Export").replace(/\brender\b/g, "export");
}

// #191: the pipeline may send "primary | detail" in one STAGE string (no event/DB contract
// change). Split FIRST so the STAGE_LABELS lookup still sees bare keys like "zoom".
const STAGE_DETAIL_SEP = " | ";
function splitStage(raw: string): { primary: string; detail: string | null } {
  const at = raw.indexOf(STAGE_DETAIL_SEP);
  if (at < 0) return { primary: raw, detail: null };
  return { primary: raw.slice(0, at), detail: raw.slice(at + STAGE_DETAIL_SEP.length) || null };
}

// #267: circular progress. `progress-bar` marks the ring root (specs use it as the "export UI
// is up" signal); `progress-pct` holds ONLY the number (specs parse it).
function ProgressRing({ pct, pulsing, elapsed }: { pct: number; pulsing: boolean; elapsed: string }) {
  const r = 62;
  const c = 2 * Math.PI * r;
  return (
    <div
      data-testid="progress-bar"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className="relative w-[150px] h-[150px] mx-auto"
    >
      <svg width="150" height="150" viewBox="0 0 150 150" className="-rotate-90" aria-hidden="true">
        <circle cx="75" cy="75" r={r} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="9" />
        <circle
          cx="75" cy="75" r={r} fill="none" stroke="#22c55e" strokeWidth="9" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - pct / 100)}
          className={`transition-all duration-500 motion-reduce:transition-none ${pulsing ? "animate-pulse" : ""}`}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <div className="flex items-baseline">
          <span data-testid="progress-pct" className="text-[34px] font-bold leading-none text-[#e5e5e5]">{pct}</span>
          <span className="text-[34px] font-bold leading-none text-[#e5e5e5]" aria-hidden="true">%</span>
        </div>
        <span data-testid="elapsed-timer" className="text-xs text-[#a3a3a3] mt-1">{elapsed} elapsed</span>
      </div>
    </div>
  );
}

// #268: the pipeline emits the "cards" stage and the "Mixing music" label on every export. The
// display (not the pipeline contract) decides whether they describe real work: cards need at
// least one non-blank card, music needs a chosen mood. Same predicates as pipeline/render.py
// (cards_active / music_on), read from the same saved prefs buildJobConfig() sent at start.
function stageLabel(stage: string, projectId?: string): string {
  const { primary, detail } = splitStage(stage);
  if (projectId && (primary === "cards" || primary === "Mixing music" || primary === "zoom")) {
    const cfg = buildJobConfig(projectId);
    // #269: "zoom" is emitted on every export; zoom_active in pipeline/render.py = any in-film clip
    // with zoom_mode set and not "none", or the global config.zoom. The stall-timer extension reads
    // the RAW event stage, so hiding the label here does not affect it.
    if (primary === "zoom") {
      const clips = projectCache.get(projectId)?.clips ?? [];
      const zoomOn = !!cfg.zoom || clips.some((c) => c.include === 1 && c.zoom_mode && c.zoom_mode !== "none");
      if (!zoomOn) return "";
    }
    if (primary === "cards" && !cfg.cards.some((c) => (c.text ?? "").trim())) return "";
    const musicOn = !!cfg.music_mood && cfg.music_mood !== "none"
      && !(cfg.music_mood === "custom" && !cfg.custom_music_path);
    if (primary === "Mixing music" && !musicOn) {
      return "Adjusting audio levels...";
    }
  }
  // #265: exportWording() is a safety net on the PRIMARY label only. The detail line is left
  // as the pipeline sends it: what technical words belong there is #267's decision.
  const mapped = exportWording(STAGE_LABELS[primary] ?? primary) ?? primary;
  return detail ? `${mapped}${STAGE_DETAIL_SEP}${detail}` : mapped;
}

type Phase = "ready" | "starting" | "rendering" | "done" | "error";

type ProxyReadiness = {
  ready: number;
  total: number;
  blocking_clip_ids: string[];
  target_fps_int: number;
};

export default function Render() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();

  const _cached = projectCache.get(projectId ?? "");
  const _cachedIncluded = (_cached?.clips ?? []).filter(c => c.include !== 0);
  const [inFilmCount, setInFilmCount] = useState(_cachedIncluded.length);
  // #62: displayed runtime subtracts transition overlap (telescoped, like the render).
  const [totalMs, setTotalMs] = useState(() => effectiveFilmMs(_cachedIncluded, readTransitionConfig(projectId ?? ""), readPlacedCards(projectId ?? "")));
  const [phase, setPhase] = useState<Phase>("starting");
  // #236: clips whose quality improvement was skipped for lack of free storage. Derived on
  // demand (nothing stored); re-checked every time the pre-render gate is shown.
  const [upgradeNames, setUpgradeNames] = useState<string[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState("Starting up the magic...");
  // #191: click-to-expand second status line; per-view only, never persisted.
  const [detailOpen, setDetailOpen] = useState(false);
  const { primary: stagePrimary, detail: stageDetail } = splitStage(stage);
  // #267: an expanded detail belongs to the stage it was opened on; a new stage starts collapsed.
  useEffect(() => { setDetailOpen(false); }, [stagePrimary]);
  // #267: highest phase seen so far (monotonic; -1 = no stage event yet). Replaces the #142
  // "Step N of M" text (its event fields and DB columns are untouched).
  const [phaseIdx, setPhaseIdx] = useState(-1);
  const [outputPath, setOutputPath] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [projectName, setProjectName] = useState<string>(_cached?.name ?? "");

  const [has4K, setHas4K] = useState(false);
  const [outputRes, setOutputRes] = useState<"1080p" | "4k">(() => {
    try {
      const stored = getRenderPref(`rc_render_res_${projectId}`);
      return stored === "4k" ? "4k" : "1080p";
    } catch {
      return "1080p";
    }
  });
  // #13: chosen export folder. null = not yet picked (or stale/removed since
  // last use) -- Render button stays disabled until this is a validated path.
  // outputFolderRef mirrors the state synchronously (like inFilmCountRef below)
  // so startRenderNow reads the current value even when called from the same
  // async continuation that just set it (state updates aren't visible to a
  // stale closure until the next render -- the mount-effect resume path hits
  // this exact case).
  const [outputFolder, setOutputFolderState] = useState<string | null>(null);
  const outputFolderRef = useRef<string | null>(null);
  function setOutputFolder(v: string | null) {
    outputFolderRef.current = v;
    setOutputFolderState(v);
  }
  const [folderError, setFolderError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [doneMeta, setDoneMeta] = useState<DoneMeta | null>(null);
  // T5: true once the output file fails to LOAD (deleted from disk). Duration
  // captured from the actual <video> element so it matches the player exactly.
  // videoLoadedRef tracks whether loadedmetadata fired for the current src —
  // if it did, onError is a WebView2 decode crash (high-bitrate 4K), not a
  // missing file. Reset whenever outputPath changes.
  const [videoMissing, setVideoMissing] = useState(false);
  // #5: true once the 1080p in-app player crashes AFTER metadata loaded (a WebView2
  // decode failure mid-playback, not a missing file). Distinct from videoMissing so
  // we can offer an "open in system player" fallback instead of a "no longer on disk"
  // notice. Reset alongside videoLoadedRef whenever outputPath changes.
  const [playbackFailed, setPlaybackFailed] = useState(false);
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const videoLoadedRef = useRef(false);
  // #32: spam guard for the external player. cmd /c start is fire-and-forget, so each
  // click of "Open film" spawns a separate player window. A 1s debounce keyed on the
  // last-open wall-clock time collapses a double/triple-click into one launch while
  // still allowing a deliberate re-open ~1s later. Only the timestamp lives in the ref;
  // openInPlayer is a plain in-body function so it always reads the current outputPath.
  const lastOpenRef = useRef<number>(0);
  // #55: a render's output file can be deleted between sessions. `fileOnDisk` is checked
  // whenever a done-state output path is shown (load path AND fresh pipeline-done) and gates
  // the "Open film"/"Open folder" actions + the "Saved to" link. Works for 1080p AND 4K.
  // NOTE: this overlaps with the 1080p-only `videoMissing` <video> onError signal above —
  // both mean "file gone" on 1080p. Kept separate for now (videoMissing also distinguishes a
  // decode crash from a missing file); FUTURE: consolidate into one source of truth.
  const [fileOnDisk, setFileOnDisk] = useState(true);
  // #14: byte-accurate file size for the done-state stats grid. Gated on
  // fileOnDisk (not a second independent try/catch) -- both checks answer the
  // same underlying question (does this exact path exist), so a missing file
  // has one failure path, not two divergent ones.
  const [fileSizeBytes, setFileSizeBytes] = useState<number | null>(null);
  useEffect(() => {
    if (phase !== "done" || !outputPath) return;
    invoke<boolean>("file_exists_cmd", { path: outputPath })
      .then((exists) => {
        setFileOnDisk(exists);
        if (!exists) { setFileSizeBytes(null); return; }
        invoke<number>("file_size_cmd", { path: outputPath })
          .then(setFileSizeBytes)
          .catch(() => setFileSizeBytes(null));
      })
      .catch(() => setFileOnDisk(true));
  }, [phase, outputPath]);

  const videoContainerRef = useRef<HTMLDivElement>(null);
  const resizeDragRef = useRef<{ startY: number; startH: number } | null>(null);
  const [videoHeight, setVideoHeight] = useState<number | null>(null);

  const startTimeRef = useRef<number>(Date.now());
  const [elapsedLabel, setElapsedLabel] = useState("0s");
  const completedRef = useRef(false);
  const activityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // U1e: stalled-render detection. lastProgressAtRef tracks the wall-clock time of
  // the last pipeline-progress OR pipeline-stage event while rendering. A separate
  // interval flips `stalled` true when no liveness signal has arrived for 120s, so
  // the user isn't left staring at a running timer against a frozen bar.
  // NOTE: useRef re-initialises on REMOUNT (route transition back to /render/:id),
  // not just re-render -- this Date.now() default is only a safe seed; the real
  // value is corrected inside the load effect's re-attach branch (from updated_at).
  // Do not move that seed into render-body / useState init.
  const lastProgressAtRef = useRef<number>(Date.now());
  const [stalled, setStalled] = useState(false);
  // #140: fast liveness watchdog, independent of the 30s/360s `stalled` banner
  // above -- a much shorter (8s, per WinUI's documented determinate->indeterminate
  // heuristic) threshold that just pulses the bar + swaps in reassuring text, so
  // the user always sees motion during a real but silent stage (e.g. Step 2 trim
  // reading proxy files from the slow WSL /mnt/c mount). Cleared by the same
  // progress/stage listeners that already reset lastProgressAtRef.
  const [barPulsing, setBarPulsing] = useState(false);
  // #141: delays hiding the "still working" note's `invisible` class until the
  // opacity fade-out finishes, so the note fades smoothly instead of vanishing
  // the instant barPulsing flips false. Appearing needs no delay (sync true).
  const [noteVisible, setNoteVisible] = useState(false);
  useEffect(() => {
    if (barPulsing) {
      setNoteVisible(true);
      return;
    }
    const t = setTimeout(() => setNoteVisible(false), 500);
    return () => clearTimeout(t);
  }, [barPulsing]);
  // U4f: stage-aware stall threshold. The cold zoom stage emits one STAGE:zoom then
  // encodes silently (no PROGRESS) for up to ~7 min on a large project, which trips a
  // fixed 360s threshold falsely. On STAGE:zoom we extend this to 1 min/clip
  // (floor 360s, cap 600s). Reset to 360s when the render ends.
  const maxStallMsRef = useRef<number>(360_000);
  // U4f: inFilmCount mirror — the pipeline-stage listener is registered once, so a
  // bare `inFilmCount` read inside it would be a stale closure. Always read .current.
  const inFilmCountRef = useRef<number>(inFilmCount);
  useEffect(() => { inFilmCountRef.current = inFilmCount; }, [inFilmCount]);

  // Batch R: proxy-readiness gate state. Render only auto-starts once every
  // include=1 clip has a proxy that matches render.py's reuse gate; otherwise
  // we fall into the 504s full-normalise path documented in the timing log.
  const [proxyReady, setProxyReady] = useState(0);
  const [proxyTotal, setProxyTotal] = useState(0);
  const [proxyElapsedLabel, setProxyElapsedLabel] = useState("0s");
  const waitStartRef = useRef<number>(0);
  const waitStartReadyRef = useRef<number>(0);
  // U1b: stall detector — tracks last time proxyReady advanced; used to force-unblock
  // if no progress for >45s (handles 'encoding' stuck claims that survive the Rust reset).
  const stallRef = useRef<{ lastReady: number; lastAdvanceMs: number }>({ lastReady: -1, lastAdvanceMs: 0 });
  // T3: proxy wait is now the first sub-stage of the rendering progress bar
  // (no separate "awaiting-proxies" screen). The synchronisation barrier is
  // preserved -- the actual job still does not start until proxies are ready.
  const [preparing, setPreparing] = useState(false);

  const configured = useConfiguredTabs(projectId ?? "");

  const { transitionVal, openingTransitionVal, closingTransitionVal } = (() => {
    try {
      const tc = readTransitionConfig(projectId ?? "");
      return {
        transitionVal: tc.shuffleBetween ? "shuffle" : (tc.between !== "none" ? tc.between : null),
        openingTransitionVal: tc.opening !== "none" ? tc.opening : null,
        closingTransitionVal: tc.closing !== "none" ? tc.closing : null,
      };
    } catch { return { transitionVal: null, openingTransitionVal: null, closingTransitionVal: null }; }
  })();
  const soundMoodVal = (() => {
    try {
      const raw = getRenderPref(`rc_sound_${projectId}`);
      return raw ? (JSON.parse(raw) as { mood?: string }).mood ?? null : null;
    } catch { return null; }
  })();

  function handleResSelect(res: "1080p" | "4k") {
    setOutputRes(res);
    setRenderPref(`rc_render_res_${projectId}`, res);
  }

  // #13: opens the native OS folder picker, then validates + persists the
  // choice server-side. Validation (writable, on an allowed drive) happens
  // here at Browse-time, not deferred to render-start.
  async function handleBrowseFolder() {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (!selected || typeof selected !== "string") return;
      await invoke("set_output_folder_cmd", { folder: selected });
      setOutputFolder(selected);
      setFolderError(null);
    } catch (e) {
      setFolderError(String(e));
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
    const next = Math.max(200, Math.min(maxH, resizeDragRef.current.startH + delta));
    setVideoHeight(next);
  }

  function onResizePointerUp() {
    resizeDragRef.current = null;
  }

  async function startRenderNow(pid: string) {
    // #13: the Render button is disabled without a validated folder, so this
    // should never fire without one -- guard anyway rather than send an empty
    // path to start_job. Reads the ref, not the state var (see declaration).
    const outputDir = outputFolderRef.current;
    if (!outputDir) {
      setErrorMsg("Choose a folder to save your film to before exporting.");
      setPhase("error");
      return;
    }
    const config = buildJobConfig(pid);
    setPhase("starting");
    // U1d: the moment we commit to handing the job to the pipeline, drop the
    // "pending render" intent flag. start_job runs in Rust regardless of an
    // unmount, so once we're past this point the job WILL be created -- a resume
    // on the next mount must NOT submit a second one (double-submit guard).
    removeRenderPref(`rc_render_pending_${pid}`);
    try {
      const newJobId = await invoke<string>("start_job", {
        projectId: pid,
        settingsJson: JSON.stringify(config),
        outputDir,
      });
      setJobId(newJobId);
      setStage("Starting up the magic...");
      setDetailOpen(false);
      setProgress(0);
      // #267: a fresh render has seen no phase yet.
      setPhaseIdx(-1);
      // U1: seed the timer start for a brand-new render. The timer effect no
      // longer resets startTimeRef on entering "rendering" (so re-attach can
      // continue the original timer) -- fresh starts seed it here instead.
      startTimeRef.current = Date.now();
      setElapsedLabel("0s");
      // U1e: brand-new render has no prior activity -- seed the stall clock now.
      lastProgressAtRef.current = Date.now();
      // U4f: fresh render starts at the baseline threshold (extended later on STAGE:zoom).
      maxStallMsRef.current = 360_000;
      setStalled(false);
      setPhase("rendering");
    } catch (e) {
      removeRenderPref(`rc_render_pending_${pid}`);
      // #293: the free-space refusal is already a full plain sentence; do not prefix it.
      const msg = String(e);
      setErrorMsg(msg.startsWith("Not enough space to export") ? msg : `Failed to start export: ${e}`);
      setPhase("error");
    }
  }

  // Batch R: gate render on proxy readiness. Returns true once proceeding to
  // actual job submit. If clips are blocking, transitions to "awaiting-proxies"
  // and lets the polling effect drive the transition.
  async function submitJob(pid: string, is4kOverride?: boolean) {
    // U1d: the mount-effect resume path calls this before the has4K state has
    // settled, so it passes the freshly-loaded value. All other callers fire
    // after has4K is set and can rely on the closure.
    const is4k = is4kOverride ?? has4K;
    // T5: show the spinner immediately on entry. The proxy-readiness round-trip
    // (and, for a partial-proxy 4K render, the wait that follows) can take a few
    // seconds; without this the 4K gate stayed on screen and the button looked
    // stuck. The gate itself is only ever shown BEFORE submitJob is called.
    setPhase("starting");
    try {
      const status = await invoke<ProxyReadiness>("get_proxy_readiness_cmd", {
        projectId: pid,
        outputResolution: outputRes,
      });
      setProxyReady(status.ready);
      setProxyTotal(status.total);
      // Skip gate when all proxies ready.
      // Skip gate when cold AND non-4K (normalise is fast enough at 1080p).
      // For cold 4K renders, always gate: background proxies are in flight and
      // the normalise penalty (169s) dwarfs the wait time. Batch S2.
      if (status.ready >= status.total || (status.ready === 0 && !is4k)) {
        await startRenderNow(pid);
        return;
      }
      // T3: proxies still building. Fire ONE normal-priority boost then poll
      // in the background. Phase stays "starting" (spinner) — the render bar
      // only appears once startRenderNow() is called when all proxies land.
      waitStartRef.current = Date.now();
      waitStartReadyRef.current = status.ready;
      stallRef.current = { lastReady: -1, lastAdvanceMs: 0 }; // U1b: reset stall tracker
      // U1d: we are about to wait for proxies before start_job is ever called.
      // If the user navigates away now, the polling effect (the only caller of
      // start_job on this path) is torn down and the render is silently lost.
      // Persist the intent so the next mount resumes it -- diagnosed cold-path bug.
      setRenderPref(`rc_render_pending_${pid}`, "1");
      invoke("generate_proxies_cmd", { projectId: pid, lowPriority: false }).catch(console.error);
      setPreparing(true);
    } catch (e) {
      console.error("[render] readiness check failed, proceeding without gate", e);
      await startRenderNow(pid);
    }
  }

  // T5: show an already-completed render (from get_render_status_cmd or a fresh
  // pipeline-done). Duration comes from the <video> element on load; the
  // analysis value is only a fallback for the missing-file case.
  function applyLatestRender(job: Job) {
    setOutputPath(job.local_output_path);
    const res = resLabel(job);
    setDoneMeta({ iso: job.updated_at, res, analysisDuration: durationLabel(job) });
    // Sync outputRes to the actual rendered resolution so the done-state shows
    // the correct UI path (4K placeholder vs in-app <video> player).
    if (res === "4K") setOutputRes("4k");
    setVideoMissing(false);
    setPlaybackFailed(false);
    setVideoDuration(null);
    videoLoadedRef.current = false;
    setProgress(100);
    setPhase("done");
  }

  // T5: explicit "Render new version" — clears the current film view and starts
  // a brand-new render (respecting the 4K gate). Replaces the old auto-on-mount
  // behaviour so a previous render is never silently clobbered.
  async function startNewVersion() {
    if (!projectId || inFilmCount === 0) return;
    setOutputPath(null);
    setDoneMeta(null);
    setVideoMissing(false);
    setPlaybackFailed(false);
    setVideoDuration(null);
    videoLoadedRef.current = false;
    setJobId(null);
    setProgress(0);
    setStage("Starting up the magic...");
    setDetailOpen(false);
    // #267: a subsequent render starts with no phase seen.
    setPhaseIdx(-1);
    setErrorMsg(null);
    setElapsedLabel("0s");
    completedRef.current = false;
    // #13: always re-enter the "ready" gate (Save-to folder is mandatory on
    // every render, not just 4K's resolution pick).
    setPhase("ready");
  }

  // U4g: cancel the in-flight render. Kills the WSL pipeline process group and
  // cleans its working dirs (Rust); the existing pipeline-error listener then
  // flips this screen into the error phase (with "Try Again").
  async function cancelRender() {
    if (!jobId) return;
    // #261: owner-approved wording (2026-11-20); #262 made "export" the app-wide term.
    const ok = await confirm("You can export it again any time.", {
      title: "Stop exporting this video?",
      kind: "warning",
      okLabel: "Stop exporting",
      cancelLabel: "Keep exporting",
    });
    if (!ok) return;
    await invoke("cancel_render_cmd", { jobId }).catch((e) =>
      console.error("cancel_render_cmd failed:", e),
    );
  }

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;

    Promise.all([
      invoke<ProjectWithClips>("get_project", { projectId }),
      invoke<boolean>("has_4k_clips_cmd", { projectId }).catch(() => false as boolean),
      invoke<RenderStatusResult>("get_render_status_cmd", { projectId }).catch(
        () => ({ active_job: null, latest_render: null }) as RenderStatusResult,
      ),
      invoke<string | null>("get_output_folder_cmd").catch(() => null),
    ]).then(async ([data, is4K, status, savedFolder]) => {
      if (cancelled) return;

      // #13: a saved folder can go stale between sessions (removed drive,
      // revoked permission) -- re-validate on every mount rather than trust it.
      if (savedFolder) {
        try {
          await invoke("validate_output_folder_cmd", { folder: savedFolder });
          setOutputFolder(savedFolder);
        } catch (e) {
          setOutputFolder(null);
          setFolderError(`Previously used folder is no longer available: ${e}`);
        }
      }

      projectCache.set(projectId, { name: data.project.name, clips: data.clips });
      const included = data.clips.filter((c) => c.include !== 0);
      const count = included.length;
      // #62/#63: effective runtime (transition overlap subtracted + card seconds added), like the render.
      const ms = effectiveFilmMs(included, readTransitionConfig(projectId), readPlacedCards(projectId));
      setInFilmCount(count);
      setTotalMs(ms);
      setProjectName(data.project.name);
      setHas4K(is4K);

      // T5: a render already in flight -> re-attach to its live progress.
      // U1: also restore the stage label and continue the elapsed timer from
      // the job's real start, instead of resetting to "Starting up..." + 0s.
      if (status.active_job) {
        // U1d: a live job exists -> the intent is fulfilled; drop any pending flag
        // so the resume branch below never double-submits.
        removeRenderPref(`rc_render_pending_${projectId}`);
        setProgress(status.active_job.progress_pct);
        setJobId(status.active_job.id);
        // stageLabel("") returns "" (raw-string fallthrough), so || keeps a
        // human label only when stage is genuinely unknown (job started, no
        // STAGE: line emitted yet).
        setStage(stageLabel(status.active_job.current_stage ?? "", projectId) || "Starting up...");
        // #267: seed the phase from the persisted raw stage (earlier phases show done only
        // because a later stage is present).
        setPhaseIdx(phaseOf(status.active_job.current_stage ?? "") ?? -1);
        const startedAt = Date.parse(status.active_job.created_at);
        startTimeRef.current = Number.isNaN(startedAt) ? Date.now() : startedAt;
        // Show the continued elapsed value immediately (avoid a 1s "0s" flash).
        const sec = Math.max(0, Math.floor((Date.now() - startTimeRef.current) / 1000));
        setElapsedLabel(sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`);
        // U1e: seed the stall clock from the job's LAST activity, not Date.now().
        // update_job_progress + update_job_stage both bump updated_at, so this is a
        // true "last pipeline activity" timestamp -- a render that stalled before the
        // user returned then surfaces the warning on the next 30s check instead of
        // being masked for a fresh 120s. This runs inside the load effect (post-mount),
        // so it overwrites the useRef Date.now() default before the interval fires.
        const lastActivity = Date.parse(status.active_job.updated_at);
        lastProgressAtRef.current = Number.isNaN(lastActivity) ? Date.now() : lastActivity;
        setStalled(false);
        setPhase("rendering");
        return;
      }

      // U1d: the user committed to a render but navigated away during the
      // proxy-gate wait, before start_job was ever called -> no job exists
      // (diagnosed cold-path bug). Resume it instead of showing the stale done
      // state. submitJob re-checks proxy readiness + the persisted resolution,
      // so it either starts immediately (warm) or re-enters the wait (cold).
      // Checked AFTER active_job (no double-submit) but BEFORE latest_render
      // (the new render takes precedence over the previous film).
      if (getRenderPref(`rc_render_pending_${projectId}`) === "1" && count > 0) {
        await submitJob(projectId, is4K);
        return;
      }

      // T5: a completed render exists -> show it. Rendering a new version is an
      // explicit action; we never silently re-render. Works from the editor flow
      // AND Library, and survives navigating away and back.
      if (status.latest_render) {
        applyLatestRender(status.latest_render);
        return;
      }

      // No renders yet -> first-render flow.
      if (count === 0) {
        setErrorMsg("No clips in film -- go back to Trimmer and add some.");
        setPhase("error");
        return;
      }

      // #13: every render now stops at the "ready" gate (Save-to folder is
      // mandatory) -- previously non-4K projects auto-started with zero clicks.
      setPhase("ready");
    }).catch(() => {
      if (cancelled) return;
      setErrorMsg("Failed to load project -- go back and try again.");
      setPhase("error");
    });

    return () => { cancelled = true; };
  }, [projectId]);

  useEffect(() => {
    if (!jobId) return;

    completedRef.current = false;

    function resetActivityTimer() {
      if (activityTimerRef.current) clearTimeout(activityTimerRef.current);
      activityTimerRef.current = setTimeout(() => {
        if (!completedRef.current) {
          setPhase("error");
          setErrorMsg("Pipeline timed out -- check WSL2 is running");
        }
      }, 10 * 60 * 1000);
    }
    resetActivityTimer();

    const unlistenProgress = listen<PipelineProgressEvent>("pipeline-progress", (event) => {
      if (event.payload.jobId !== jobId) return;
      setProgress(event.payload.progress);
      // U1e: liveness signal -- refresh the stall clock and clear any warning.
      lastProgressAtRef.current = Date.now();
      setStalled(false);
      setBarPulsing(false);
    });

    const unlistenStage = listen<{ jobId: string; stage: string; stepIndex?: number | null; stepTotal?: number | null }>("pipeline-stage", (event) => {
      if (event.payload.jobId !== jobId) return;
      const nextLabel = stageLabel(event.payload.stage, projectId);
      // #268: "" = a stage that does no work for this film (no cards): leave the label
      // untouched.
      if (nextLabel) setStage(nextLabel);
      // #267: the phase follows the RAW stage, so a hidden no-work stage (no zoom) still
      // moves the bar on. Monotonic; an unrecognised stage leaves it unchanged.
      const ph = phaseOf(event.payload.stage);
      if (ph != null) setPhaseIdx((cur) => Math.max(cur, ph));
      resetActivityTimer();
      // U4f: the cold zoom stage encodes silently (no PROGRESS) -- extend the stall
      // threshold to 1 min/clip (floor 360s, cap 600s) so it never trips falsely.
      // Read inFilmCountRef.current (this listener is registered once -> stale closure).
      if (event.payload.stage === "zoom") {
        maxStallMsRef.current = Math.min(600_000, Math.max(360_000, inFilmCountRef.current * 60_000));
      }
      // U1e: a stage transition is also liveness -- long xfade stages emit no
      // progress for 2-3 min, so counting stage events here prevents false stalls.
      lastProgressAtRef.current = Date.now();
      setStalled(false);
      setBarPulsing(false);
    });

    const unlistenDone = listen<PipelineProgressEvent & { analysis?: string | null }>("pipeline-done", (event) => {
      if (event.payload.jobId !== jobId) return;
      completedRef.current = true;
      if (activityTimerRef.current) clearTimeout(activityTimerRef.current);
      setProgress(100);
      setOutputPath(event.payload.outputPath ?? null);
      setPhase("done");
      // U4e: AMF auto-enables for 4K (no UI toggle). Surface a silent
      // AMF -> libx264 fallback as a toast so the user knows GPU encode
      // was unavailable and the render fell back to CPU at standard quality.
      const analysis = event.payload.analysis;
      // T5: capture metadata for the freshly-finished render. Duration here is
      // the analysis fallback; the <video> element overrides it on load.
      setVideoMissing(false);
      setPlaybackFailed(false);
      setVideoDuration(null);
      videoLoadedRef.current = false;
      setDoneMeta({
        iso: new Date().toISOString(),
        res: outputRes === "4k" ? "4K" : "1080p",
        analysisDuration: durationLabel({ analysis_summary: analysis ?? null }),
      });
      if (analysis && /(^|,)amf_fallback=1(,|$)/.test(analysis)) {
        setToast("GPU encode unavailable -- exported on CPU (standard quality)");
        setTimeout(() => setToast(null), 6000);
      }
      if (projectId) {
        invoke("generate_proxies_cmd", { projectId }).catch(console.error);
      }
    });

    const unlistenError = listen<PipelineProgressEvent>("pipeline-error", (event) => {
      if (event.payload.jobId !== jobId) return;
      completedRef.current = true;
      if (activityTimerRef.current) clearTimeout(activityTimerRef.current);
      setErrorMsg(event.payload.message || "Export failed");
      setPhase("error");
    });

    return () => {
      if (activityTimerRef.current) clearTimeout(activityTimerRef.current);
      unlistenProgress.then((f) => f());
      unlistenStage.then((f) => f());
      unlistenDone.then((f) => f());
      unlistenError.then((f) => f());
    };
  }, [jobId, projectId]);

  useEffect(() => {
    if (phase !== "rendering") return;
    // U1: do NOT reset startTimeRef here. A fresh render seeds it in
    // startRenderNow; a resume seeds it from the job's created_at on re-attach.
    // Resetting here unconditionally restarted the timer at 0s on every resume.
    const interval = setInterval(() => {
      const sec = Math.floor((Date.now() - startTimeRef.current) / 1000);
      setElapsedLabel(sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`);
    }, 1000);
    // U1e: every 30s, flag a stall if no progress/stage event for >360s. This does
    // NOT change phase (the render may still be alive) -- it only surfaces a soft
    // warning. The 360s window is reset by both pipeline-progress and pipeline-stage.
    // U4: threshold raised from 120s to 360s -- a cold zoom stage runs up to 8 min
    // without emitting PROGRESS (one STAGE:zoom at start, then silent encode). With
    // the bg warm cache in place this should be <5s, but keep a generous threshold
    // for cold first-runs to avoid false stall warnings.
    const stallCheck = setInterval(() => {
      // U4f: threshold is stage-aware (extended during the cold zoom stage).
      if (Date.now() - lastProgressAtRef.current > maxStallMsRef.current) setStalled(true);
    }, 30_000);
    // #140: independent fast watchdog (8s, not stage-aware) -- deliberately
    // separate from stallCheck above, which exists for a different purpose (a
    // soft "maybe stalled, offer retry" banner at a much longer threshold).
    // This one only pulses the bar; it never implies the render might be dead.
    const pulseCheck = setInterval(() => {
      setBarPulsing(Date.now() - lastProgressAtRef.current > 8_000);
    }, 1_500);
    return () => {
      clearInterval(interval);
      clearInterval(stallCheck);
      clearInterval(pulseCheck);
      // U1e: leaving "rendering" (done/error) clears any standing stall warning.
      setStalled(false);
      setBarPulsing(false);
      // U4f: reset the stage-aware threshold back to baseline for the next render.
      maxStallMsRef.current = 360_000;
    };
  }, [phase]);

  // #236: pre-render notice. Failure is silent: it must never get in the way of rendering.
  useEffect(() => {
    if (phase !== "ready" || !projectId) {
      setUpgradeNames([]); // never show stale names when the gate comes back
      return;
    }
    let cancelled = false;
    invoke<string[]>("get_upgrade_space_notice_cmd", { projectId })
      .then((names) => { if (!cancelled) setUpgradeNames(names); })
      .catch(() => { if (!cancelled) setUpgradeNames([]); });
    return () => { cancelled = true; };
  }, [phase, projectId]);

  // Batch R+S: poll proxy readiness and listen to proxy-progress while in the
  // awaiting-proxies wait state. Elapsed timer ticks every second.
  useEffect(() => {
    if (!preparing || !projectId) return;
    let cancelled = false;

    async function check(): Promise<boolean> {
      try {
        const status = await invoke<ProxyReadiness>("get_proxy_readiness_cmd", {
          projectId: projectId!,
          outputResolution: outputRes,
        });
        if (cancelled) return true;
        setProxyReady(status.ready);
        setProxyTotal(status.total);

        if (status.ready >= status.total && status.total > 0) {
          // All proxies ready: start the render. Phase transitions from
          // "starting" (spinner) to "rendering" (progress bar) inside startRenderNow.
          setPreparing(false);
          startRenderNow(projectId!);
          return true;
        }

        // U1b stall detector: if proxyReady hasn't advanced in 45s, force-reset
        // stuck encoding claims and re-fire the boost. Covers the case where
        // a dead FFmpeg process left claims in 'encoding' that the Rust startup
        // reset didn't catch (claims were < 900s old at restart time).
        const now = Date.now();
        if (status.ready !== stallRef.current.lastReady) {
          stallRef.current = { lastReady: status.ready, lastAdvanceMs: now };
        } else if (stallRef.current.lastAdvanceMs > 0 && now - stallRef.current.lastAdvanceMs > 300_000) {
          console.warn("[render] proxy stall detected — resetting encoding claims and retrying");
          stallRef.current = { lastReady: -1, lastAdvanceMs: 0 };
          await invoke("reset_proxy_encoding_cmd", { projectId: projectId! }).catch(console.error);
          await invoke("generate_proxies_cmd", { projectId: projectId!, lowPriority: false }).catch(console.error);
        } else if (stallRef.current.lastAdvanceMs === 0) {
          stallRef.current = { lastReady: status.ready, lastAdvanceMs: now };
        }
      } catch (e) {
        console.error("[render] readiness poll failed", e);
      }
      return false;
    }

    check();
    const interval = setInterval(check, 2000);

    // Tick the elapsed label once per second so the user can see progress is happening.
    const elapsedTick = setInterval(() => {
      const sec = Math.floor((Date.now() - waitStartRef.current) / 1000);
      setProxyElapsedLabel(sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`);
    }, 1000);

    const unlistenProxy = listen<{ projectId: string; clipId: string; winPath: string }>(
      "proxy-progress",
      (event) => {
        if (event.payload.projectId !== projectId) return;
        check();
      },
    );

    return () => {
      cancelled = true;
      clearInterval(interval);
      clearInterval(elapsedTick);
      unlistenProxy.then((f) => f());
    };
  }, [preparing, projectId, outputRes]);

  const assetUrl = outputPath ? convertFileSrc(outputPath) : null;
  // T5: always the REAL output file name (e.g. "clips-01.mp4"), never the
  // project name -- the project "clips" renders to "clips-01.mp4".
  const displayName = outputPath ? pathBasename(outputPath) : null;
  // Duration prefers the live <video> element (matches the player); falls back
  // to the pipeline-reported value when the file is missing.
  const durationDisplay = videoDuration != null ? fmtDuration(videoDuration) : (doneMeta?.analysisDuration ?? null);

  // #32: debounced launch of the external system player. Shared by both the primary
  // "Open film" button and the playback-failed fallback; a single ref collapses rapid
  // clicks on either into one window. Reads outputPath fresh on every call.
  const openInPlayer = () => {
    if (!outputPath) return;
    const now = Date.now();
    if (now - lastOpenRef.current < 1000) return;
    lastOpenRef.current = now;
    invoke("open_in_player_cmd", { path: outputPath });
  };

  return (
    <EditorShell
      projectId={projectId ?? ""}
      projectName={projectName}
      clipCount={inFilmCount}
      totalMs={totalMs}
      activeTab="render"
      configured={configured}
      transitionValue={transitionVal}
      openingTransition={openingTransitionVal}
      closingTransition={closingTransitionVal}
      soundMood={soundMoodVal}
    >
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-2xl mx-auto px-6 py-10 space-y-8">

          <h1 className="text-3xl font-semibold text-[#FF8A65]">Export</h1>

          {/* Ready — Save-to folder (mandatory, #13) + Output Resolution (4K only) */}
          {phase === "ready" && (
            <div className="space-y-6">
              {upgradeNoticeText(upgradeNames) && (
                <div
                  data-testid="upgrade-space-notice"
                  className="bg-white/5 border border-white/10 border-l-2 border-l-[#FF8A65] rounded-md p-3"
                >
                  <p className="text-sm text-[#e5e5e5]">{upgradeNoticeText(upgradeNames)}</p>
                </div>
              )}
              {has4K && (
                <div className="border border-white/15 rounded-lg p-6 space-y-4">
                  <div>
                    <p className="text-xl font-medium text-[#e5e5e5]">Output Resolution</p>
                    <p className="text-sm text-[#a3a3a3] mt-0.5">
                      Your project contains 4K clips. Choose your output resolution before exporting.
                    </p>
                  </div>
                  <div className="flex gap-3">
                    {(["1080p", "4k"] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        data-testid={`chip-res-${r}`}
                        onClick={() => handleResSelect(r)}
                        className={`text-sm rounded-md px-4 py-2 border transition-all duration-200 font-medium ${
                          outputRes === r
                            ? "border-[#99B3FF] text-[#99B3FF] bg-[#99B3FF]/10"
                            : "border-white/35 text-[#e5e5e5] hover:border-white/60 hover:bg-white/5"
                        }`}
                      >
                        {r === "4k" ? "4K" : "1080p"}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="border border-white/15 rounded-lg p-6 space-y-4">
                <div>
                  <p className="text-xl font-medium text-[#e5e5e5]">Save to</p>
                  <p className="text-sm text-[#a3a3a3] mt-0.5">
                    Choose the folder your finished film will be saved to.
                  </p>
                </div>
                {outputFolder ? (
                  <div className="flex items-center gap-3">
                    <p
                      data-testid="output-folder-path"
                      className="text-base font-semibold text-[#e5e5e5] truncate flex-1"
                    >
                      {outputFolder}
                    </p>
                    <button
                      type="button"
                      data-testid="btn-browse-folder"
                      onClick={handleBrowseFolder}
                      className="text-sm text-[#a3a3a3] hover:text-[#e5e5e5] transition-colors shrink-0"
                    >
                      Change
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-testid="btn-browse-folder"
                    onClick={handleBrowseFolder}
                    className="flex items-center gap-2 w-full px-4 py-3 rounded-md border border-dashed border-white/25 text-sm text-[#a3a3a3] hover:border-white/50 hover:text-[#e5e5e5] transition-all duration-200"
                  >
                    <Folder size={16} className="shrink-0" />
                    Browse...
                  </button>
                )}
                {folderError && (
                  <p data-testid="output-folder-error" className="text-sm text-red-400">
                    {folderError}
                  </p>
                )}
              </div>

              <button
                data-testid="btn-render-film"
                disabled={!outputFolder}
                onClick={() => projectId && submitJob(projectId)}
                className="inline-flex items-center gap-2 px-6 py-3 bg-[#FF8A65] text-[#0a0a0a] font-semibold rounded-md hover:bg-[#ff9e7a] transition-all duration-200 text-base disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Export Film
              </button>
            </div>
          )}

          {/* Starting */}
          {phase === "starting" && (
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <span className="inline-block w-5 h-5 border-2 border-[#FF8A65] border-t-transparent rounded-full animate-spin flex-shrink-0" />
                <span className="text-sm text-[#a3a3a3]">
                  {preparing && proxyTotal > 0
                    ? `Optimising clips for playback... ${proxyReady}/${proxyTotal} ready`
                    : "Preparing your film..."}
                </span>
              </div>
              {preparing && proxyTotal > 0 && (
                <div className="space-y-1 pl-8">
                  <div className="h-1 bg-white/10 rounded-full overflow-hidden max-w-xs">
                    <div
                      className="h-full bg-[#FF8A65]/60 rounded-full transition-all duration-500"
                      style={{ width: `${Math.round((proxyReady / proxyTotal) * 100)}%` }}
                    />
                  </div>
                  <p className="text-xs text-[#a3a3a3]">{proxyElapsedLabel} elapsed</p>
                </div>
              )}
            </div>
          )}

          {/* Rendering */}
          {phase === "rendering" && (
            <div className="space-y-5 max-w-sm">
              {/* #267: ring = how far (largest), phase bar = which phase (secondary), card =
                  what RushCut is doing (understated). The phase follows the raw pipeline stage,
                  never the percent. A phase before the current one shows done. */}
              <ProgressRing pct={progress} pulsing={barPulsing} elapsed={elapsedLabel} />

              <div data-testid="phase-bar" className="relative grid grid-cols-3 text-center">
                <div className="absolute top-[9px] left-[16.667%] right-[16.667%] h-0.5 bg-white/10" aria-hidden="true">
                  <div
                    className="h-full bg-[#22c55e] transition-all duration-500 motion-reduce:transition-none"
                    style={{ width: `${Math.max(0, phaseIdx) * 50}%` }}
                  />
                </div>
                {PHASES.map((name, i) => {
                  const state = i < phaseIdx ? "done" : i === phaseIdx ? "current" : "pending";
                  return (
                    <div
                      key={name}
                      data-testid={`phase-step-${i}`}
                      data-state={state}
                      aria-current={state === "current" ? "step" : undefined}
                      className={`relative text-xs ${state === "current" ? "text-[#e5e5e5] font-semibold" : "text-[#a3a3a3]"}`}
                    >
                      <span
                        className={`mx-auto mb-1.5 flex w-5 h-5 items-center justify-center rounded-full border-2 ${
                          state === "done" ? "bg-[#22c55e] border-[#22c55e] text-[#0a0a0a]"
                            : state === "current" ? "bg-[#0a0a0a] border-[#22c55e]" : "bg-[#0a0a0a] border-white/20"
                        }`}
                      >
                        {state === "done" && <Check size={12} strokeWidth={3} aria-hidden="true" />}
                        {state === "current" && <span className="w-2 h-2 rounded-full bg-[#e5e5e5]" />}
                      </span>
                      {name}
                    </div>
                  );
                })}
              </div>

              {/* Status card: the #191/#265/#268/#269 text. The whole row toggles the detail,
                  but only when the pipeline sent one -- otherwise it is a plain row (nothing
                  faked). still-working-note stays mounted (opacity only) so nothing reflows (#141). */}
              <div className="rounded-[10px] border border-white/[0.07] bg-[#1a1a1a] px-4 py-3">
                {(() => {
                  const row = (
                    <>
                      <span className="min-w-0 flex-1 text-left">
                        <span data-testid="stage-label" className="block text-[15px] font-semibold text-[#e5e5e5] truncate" title={stagePrimary}>
                          {stagePrimary}
                        </span>
                        <span
                          data-testid="still-working-note"
                          aria-hidden={!barPulsing}
                          className={`block italic text-xs text-[#a3a3a3] transition-opacity duration-500 motion-reduce:transition-none ${
                            barPulsing ? "opacity-100" : "opacity-0"
                          } ${noteVisible ? "visible" : "invisible"}`}
                        >
                          Still working
                        </span>
                      </span>
                      {stageDetail && (
                        <ChevronDown className={`w-4 h-4 shrink-0 text-[#a3a3a3] transition-transform duration-200 motion-reduce:transition-none ${detailOpen ? "rotate-180" : ""}`} aria-hidden="true" />
                      )}
                    </>
                  );
                  return stageDetail ? (
                    <button
                      type="button"
                      data-testid="stage-detail-toggle"
                      aria-expanded={detailOpen}
                      aria-label={detailOpen ? "Hide status details" : "Show status details"}
                      onClick={() => setDetailOpen((o) => !o)}
                      className="flex w-full items-center gap-3 cursor-pointer"
                    >
                      {row}
                    </button>
                  ) : (
                    <div className="flex w-full items-center gap-3">{row}</div>
                  );
                })()}
                {detailOpen && stageDetail && (
                  <p data-testid="stage-detail" className="mt-2 border-t border-white/[0.07] pt-2 text-xs text-[#a3a3a3]">{stageDetail}</p>
                )}
              </div>

              {/* U4g: cancel the in-flight render. Secondary/destructive style
                  per DESIGN.md -- outlined, NOT peach (peach = positive CTA). */}
              <div className="pt-1">
                <button
                  data-testid="btn-cancel-render"
                  onClick={cancelRender}
                  className="px-5 py-2.5 border border-white/30 text-[#e5e5e5] text-base rounded-md hover:border-white/60 hover:bg-white/5 transition-all duration-200"
                >
                  Cancel export
                </button>
              </div>

              {/* U1e: soft stall warning -- shown when no liveness signal for >120s.
                  Non-blocking; the render may still be running. "Try Again" reuses
                  proxies via startNewVersion. Peach left-accent per DESIGN.md (the
                  project's warning token) -- never red (red is the error phase). */}
              {stalled && (
                <div
                  data-testid="render-stall-warning"
                  className="mt-3 flex items-center justify-between gap-4 rounded-md border border-white/10 border-l-2 border-l-[#FF8A65] bg-white/5 p-3"
                >
                  <p className="text-sm text-[#e5e5e5]">
                    This is taking longer than expected -- the export may have stalled. You can wait, or try again.
                  </p>
                  <button
                    data-testid="btn-stall-retry"
                    onClick={startNewVersion}
                    className="flex-shrink-0 text-sm text-[#FF8A65] font-medium hover:underline"
                  >
                    Try Again
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Done — V3 card design */}
          {phase === "done" && outputPath && (
            <div data-testid="render-done" className="flex flex-col gap-3">

              {/* Main info + actions card */}
              <div
                className="rounded-[14px] border border-white/[0.07] bg-[#1a1a1a] overflow-hidden grid"
                style={{ gridTemplateColumns: "1fr 1px 220px" }}
              >
                {/* Left: metadata */}
                <div className="p-7">
                  {/* Status pill */}
                  <div className="inline-flex items-center gap-1.5 text-[13px] font-semibold px-3 py-[5px] rounded-full bg-green-500/10 text-green-400 border border-green-500/20">
                    <Check size={14} strokeWidth={2.5} />
                    Export completed
                  </div>

                  {/* Film name */}
                  <div
                    data-testid="output-filename"
                    className="mt-4 text-[26px] font-bold text-white tracking-tight leading-tight"
                  >
                    {displayName}
                  </div>

                  {/* Stats grid */}
                  <div className="mt-5 grid grid-cols-2 gap-x-4">
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#4a4946] mb-[3px]">Format</div>
                      <div className="text-[17px] font-bold text-[#e8e6e2] tracking-tight leading-tight">
                        {outputRes === "4k" ? "4K UHD" : "1080p HD"}
                      </div>
                      <div className="text-[13px] text-[#7a7874]">
                        {outputRes === "4k" ? "3840 x 2160" : "1920 x 1080"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#4a4946] mb-[3px]">Runtime</div>
                      <div className="text-[17px] font-bold text-[#e8e6e2] tracking-tight leading-tight">
                        {durationDisplay ?? "--"}
                      </div>
                    </div>
                    <div className="mt-[10px]">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#4a4946] mb-[3px]">Exported</div>
                      <div className="text-[15px] font-bold text-[#e8e6e2] tracking-tight leading-tight">
                        {doneMeta?.iso ? shortDateTime(doneMeta.iso) : "--"}
                      </div>
                    </div>
                    <div className="mt-[10px]">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#4a4946] mb-[3px]">File size</div>
                      <div data-testid="output-filesize" className="text-[15px] font-bold text-[#e8e6e2] tracking-tight leading-tight">
                        {fileSizeBytes != null ? formatFileSize(fileSizeBytes) : "--"}
                      </div>
                    </div>
                  </div>

                  {/* Saved-to row */}
                  <div className="mt-[18px] flex items-center gap-2 text-[13px] text-[#5a5956]">
                    <Folder size={14} strokeWidth={2} className="text-[#4a4946] flex-shrink-0" />
                    <span>Saved to</span>
                    {/* #55: clickable only while the file exists; plain text once it's gone. */}
                    {fileOnDisk ? (
                      <button
                        onClick={() => invoke("open_folder_cmd", { folder: pathDirname(outputPath) })}
                        className="text-[#7a7874] font-medium hover:text-[#c8c5c0] transition-colors overflow-hidden text-ellipsis whitespace-nowrap max-w-[28ch]"
                      >
                        {pathDirname(outputPath)}
                      </button>
                    ) : (
                      <span className="text-[#7a7874] font-medium overflow-hidden text-ellipsis whitespace-nowrap max-w-[28ch]">
                        {pathDirname(outputPath)}
                      </span>
                    )}
                  </div>
                </div>

                {/* Vertical divider */}
                <div className="bg-white/[0.07]" />

                {/* Right: actions */}
                <div className="px-5 py-6 flex flex-col justify-center gap-2.5">
                  {/* #55: hide the "Open" actions when the file is gone — they would fail. */}
                  {fileOnDisk && (
                    <>
                      <button
                        data-testid="btn-open-in-player"
                        onClick={openInPlayer}
                        className="w-full flex items-center justify-start gap-1.5 px-[18px] py-[10px] bg-[#FF8A65] text-[#0a0a0a] font-semibold text-[14px] rounded-lg hover:bg-[#ff9e7a] transition-all duration-150 text-left"
                      >
                        <Play size={15} fill="currentColor" stroke="none" className="flex-shrink-0" />
                        Open film
                      </button>
                      <button
                        data-testid="btn-open-in-explorer"
                        onClick={() => invoke("open_folder_cmd", { folder: pathDirname(outputPath) })}
                        className="w-full flex items-center justify-start gap-1.5 px-[18px] py-[10px] border border-white/[0.14] text-[#c8c5c0] text-[14px] font-semibold rounded-lg hover:bg-white/[0.06] hover:border-white/[0.22] transition-all duration-150 text-left"
                      >
                        <Folder size={15} strokeWidth={2} className="text-[#8a8883] flex-shrink-0" />
                        Open folder
                      </button>
                    </>
                  )}
                  <button
                    data-testid="btn-render-new"
                    onClick={startNewVersion}
                    className="w-full flex items-center justify-start gap-1.5 px-[18px] py-[10px] border border-white/[0.14] text-[#c8c5c0] text-[14px] font-semibold rounded-lg hover:bg-white/[0.06] hover:border-white/[0.22] transition-all duration-150 text-left"
                  >
                    <RotateCcw size={15} strokeWidth={2} className="text-[#8a8883] flex-shrink-0" />
                    Export another version
                  </button>
                </div>
              </div>

              {/* 1080p: in-app preview panel (below the info card) */}
              {outputRes !== "4k" && fileOnDisk && !videoMissing && !playbackFailed && (
                <div className="rounded-[14px] border border-white/[0.07] bg-[#1a1a1a] overflow-hidden">
                  <div
                    ref={videoContainerRef}
                    className="relative w-full"
                    style={videoHeight != null ? { height: videoHeight } : { maxHeight: "480px" }}
                  >
                    <video
                      data-testid="video-player"
                      src={assetUrl ?? undefined}
                      controls
                      autoPlay={false}
                      onLoadedMetadata={(e) => { videoLoadedRef.current = true; setVideoDuration(e.currentTarget.duration); }}
                      onError={() => {
                        // #5: metadata never loaded -> file gone; loaded then errored
                        // -> WebView2 decode crash, offer the system-player fallback.
                        if (!videoLoadedRef.current) setVideoMissing(true);
                        else setPlaybackFailed(true);
                      }}
                      className="w-full h-full object-contain bg-black"
                    />
                  </div>
                  <div
                    className="h-2 w-full cursor-ns-resize"
                    onPointerDown={onResizePointerDown}
                    onPointerMove={onResizePointerMove}
                    onPointerUp={onResizePointerUp}
                  />
                  <div className="px-4 py-3 flex items-center justify-between border-t border-white/[0.06]">
                    <span className="text-[13px] text-[#7a7874]">
                      <strong className="text-[#b0aeab] font-medium">{displayName}</strong>
                      {durationDisplay ? ` · ${durationDisplay}` : ""}
                      {" · 1080p"}
                    </span>
                    <span className="text-[11px] font-semibold uppercase tracking-wider px-2 py-[3px] rounded-full bg-[rgba(90,144,112,0.12)] text-[#5a9070] border border-[rgba(90,144,112,0.2)]">
                      In-app preview
                    </span>
                  </div>
                </div>
              )}

              {/* #55: missing-file notice — shown for ANY resolution once fileOnDisk is false
                  (4K has no <video> element, so it relies entirely on the existence check).
                  The 1080p videoMissing path is kept as a fallback for the onError case. */}
              {(!fileOnDisk || (outputRes !== "4k" && videoMissing)) && (
                <div data-testid="render-missing" className="rounded-lg border border-white/10 bg-white/5 p-4">
                  <p className="text-sm text-[#a3a3a3]">This export is no longer on disk. Export a new version to recreate it.</p>
                </div>
              )}

              {/* #5: 1080p in-app playback crashed after load -> system-player fallback */}
              {outputRes !== "4k" && !videoMissing && playbackFailed && (
                <div
                  data-testid="render-playback-failed"
                  className="rounded-md border border-white/10 border-l-2 border-l-[#FF8A65] bg-white/5 p-3 flex items-center justify-between gap-4"
                >
                  <p className="text-sm text-[#e5e5e5]">
                    In-app preview couldn't play this file. Open it in your system player instead.
                  </p>
                  <button
                    data-testid="btn-playback-open-player"
                    onClick={openInPlayer}
                    className="flex-shrink-0 px-5 py-2.5 border border-white/30 text-[#e5e5e5] text-base rounded-md hover:border-white/60 hover:bg-white/5 transition-all duration-200"
                  >
                    Open in system player
                  </button>
                </div>
              )}

              {/* render-meta: off-screen element for E2E compat */}
              {doneMeta && (
                <p data-testid="render-meta" className="sr-only">
                  {absoluteDateTime(doneMeta.iso)}
                  {doneMeta.res ? ` · ${doneMeta.res}` : ""}
                  {durationDisplay ? ` · ${durationDisplay}` : ""}
                </p>
              )}

            </div>
          )}

          {/* Error */}
          {phase === "error" && (
            <div className="rounded-lg bg-red-900/20 border border-red-500/30 p-4 space-y-3">
              <p className="text-red-300 text-sm font-medium">{exportWording(errorMsg)}</p>
              {errorMsg === "Render cancelled" ? (
                <p className="text-sm text-[#a3a3a3]">
                  No changes were made. Select Try Again to restart the export, or go back to make changes.
                </p>
              ) : inFilmCount > 0 ? (
                <p className="text-sm text-[#a3a3a3]">
                  Your edits and optimised clips are safe -- Try Again just re-runs the export and reuses them.
                </p>
              ) : null}
              <div className="flex items-center gap-3">
                {inFilmCount > 0 && (
                  <button
                    onClick={startNewVersion}
                    className="px-5 py-2.5 border border-white/30 text-[#e5e5e5] text-base rounded-md hover:border-white/60 hover:bg-white/5 transition-all duration-200"
                  >
                    Try Again
                  </button>
                )}
                <button
                  data-testid="btn-my-projects"
                  onClick={() => navigate("/library")}
                  className="px-5 py-2.5 border border-white/30 text-[#e5e5e5] text-base rounded-md hover:border-white/60 hover:bg-white/5 transition-all duration-200"
                >
                  My Projects
                </button>
              </div>
            </div>
          )}

        </div>
      </div>

      {/* AMF fallback toast (above bottom tab bar) */}
      {toast && (
        <div
          data-testid="toast-amf-fallback"
          className="fixed bottom-16 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 bg-[#1a1a1a] border border-white/15 border-l-2 border-l-[#FF8A65] rounded-md shadow-lg pointer-events-none"
        >
          <p className="text-sm text-[#e5e5e5] whitespace-nowrap">{toast}</p>
        </div>
      )}
    </EditorShell>
  );
}
