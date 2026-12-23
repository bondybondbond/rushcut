/**
 * #278 -- seeking the film timeline DURING PLAYBACK, on BOTH Sound Master and Trim Film.
 * Runs under wdio.qa.conf.ts (isolated QA instance).
 *
 * Before the fix a cross-clip seek left the OLD <video> playing and acting as the active clip for
 * ~1-1.3 s while the clicked clip loaded, so the needle, picture and next-clip logic followed the
 * old clip (needle jumping back and forth on Sound, snapping to a clip start on Trim).
 *
 * Every case samples the needle (`data-film-ms`) and the visible <video> (`data-clip-id`,
 * `currentTime`, paused) every 20 ms inside the page (no WebDriver round-trip jitter), then checks
 * the recording in Node. Seed: 6 cuts x 5 s, crossfade, one mid-roll card (before cut 3).
 *
 * Cases (per screen): forward seek, backward seek, seek ~250 ms before the old clip's end (2),
 * rapid re-seek (5b), seek inside a crossfade overlap (5c), same-clip seek and pause-during-load (3),
 * seek onto a card plays through (4), music follows the click (5, Sound only, real <audio>),
 * a clicked clip that cannot load ends the seek (5d).
 *
 * Run:  pnpm test:e2e:qa:seek   (needs >= 6 clips of >= 6 s in C:\clips\samples)
 */
import { trackTestProject } from "./helpers/testProjects";
import { seedRenderPrefs } from "./helpers/renderPrefs";

type Screen = "sound" | "trimmer";
type Row = { t: number; film: number; clip: string; mediaMs: number; paused: boolean; playingVideos: number; audioPaused: boolean | null; audioMs: number; onScreen: string[] };
type Mark = { mark: string; t: number };
type Rec = Row | Mark;

const BACK_TOL_MS = 40;
const AHEAD_SLACK_MS = 250;
const REVEAL_TIMEOUT_MS = 6000;
// Real music is a short-seek audio file. QA has no music library, so by default the longest clip in
// C:\clips\samples stands in as the "custom" track; its audio element needs ~0.6 s to start after a seek, which
// is not the app's lag. Set RC_SEEK_MUSIC to a >= 40 s mp3 for the strict 250 ms music check.
const MUSIC_FILE = process.env.RC_SEEK_MUSIC ?? "";
const MUSIC_TOL_MS = MUSIC_FILE ? 250 : 1200;

async function reachAppRoute() {
  await browser.waitUntil(
    async () => {
      try { return /\/(upload|library|editor|trimmer|arrange|sound)\b/.test(await browser.getUrl()); } catch { return false; }
    },
    { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" },
  );
  await browser.pause(400);
}

type Inv = (c: string, a?: unknown) => Promise<unknown>;

/** Seed a project. `fakeIndex` replaces that source clip with a file that does not exist (5d). */
async function seed(name: string, fakeIndex: number | null, cutCount: number, music: string): Promise<{ id: string; cuts: string[]; musicPath: string } | null> {
  const made = await browser.execute(async (nm: string, fake: number | null, n: number, music: string) => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: Inv } }).__TAURI_INTERNALS__;
    const metas = (await invoke("scan_folder", { folderPath: "C:\\clips\\samples" })) as Array<Record<string, unknown>>;
    const good = (metas ?? []).filter((m) => Number(m.duration_ms) >= 6000);
    if (good.length < n) return null;
    const picked = good.slice(0, n).map((m, i) => ({
      filename: fake === i ? "__missing_278.mp4" : m.filename,
      local_path: fake === i ? "C:\\clips\\__missing_278.mp4" : m.local_path,
      size_bytes: m.size_bytes, duration_ms: m.duration_ms, width: m.width, height: m.height,
      has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null,
    }));
    const pid = (await invoke("create_project", { name: nm, clips: picked })) as string;
    const data = (await invoke("get_project", { projectId: pid })) as { clips: Array<{ id: string; include: number; sort_order: number; filename: string }> };
    const src = data.clips.filter((c) => c.include === 0).sort((a, b) => a.sort_order - b.sort_order || (a.id < b.id ? -1 : 1));
    // keep the seeded order: sort sources by the order we passed them in
    const order = picked.map((p) => p.filename);
    src.sort((a, b) => order.indexOf(a.filename) - order.indexOf(b.filename));
    const cuts: string[] = [];
    for (const s of src) {
      const cut = (await invoke("add_clip_cut_cmd", { projectId: pid, sourceClipId: s.id, inMs: 500, outMs: 5500 })) as { id: string };
      cuts.push(cut.id);
    }
    await invoke("reorder_clips_cmd", { clipIds: cuts });
    const longest = [...(metas ?? [])].sort((a, b) => Number(b.duration_ms) - Number(a.duration_ms))[0];
    return { id: pid, cuts, musicPath: music || String(longest.local_path) };
  }, name, fakeIndex, cutCount, music);
  return made as { id: string; cuts: string[]; musicPath: string } | null;
}

async function warmProxies(id: string) {
  await browser.execute(async (pid: string) => {
    try {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: Inv } }).__TAURI_INTERNALS__;
      await invoke("generate_proxies_cmd", { projectId: pid, lowPriority: false });
    } catch { /* non-fatal */ }
  }, id);
  // #310: wait for the proxies themselves, not a fixed time: without them the screen plays source files
  await browser.waitUntil(async () => (await browser.execute(async (pid: string) => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: Inv } }).__TAURI_INTERNALS__;
    const d = (await invoke("get_project", { projectId: pid })) as { clips: Array<{ include: number; proxy_path: string | null }> };
    return d.clips.filter((c) => c.include === 1).every((c) => !!c.proxy_path);
  }, id)) as boolean, { timeout: 180_000, interval: 3000, timeoutMsg: "proxies never became ready" });
}

async function gotoRoute(projectId: string, route: string) {
  await browser.execute((id: string, r: string) => {
    window.history.pushState({}, "", `/${r}/${id}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  }, projectId, route);
  await browser.waitUntil(async () => (await browser.getUrl()).includes(`/${route}/`), { timeout: 10_000, interval: 200 });
  await browser.pause(1200);
}

/** Fresh mount of the screen (bounce through the other route), film mode / Master tab on, NOT playing. */
async function openScreen(projectId: string, screen: Screen) {
  await gotoRoute(projectId, screen === "sound" ? "trimmer" : "sound");
  await gotoRoute(projectId, screen);
  if (screen === "sound") {
    const tab = await $('[data-testid="music-tab-mixer"]');
    await tab.waitForExist({ timeout: 10_000 });
    await tab.click();
    await browser.pause(1000);
  } else {
    const fb = await $('[data-testid="trim-viewmode-film"]');
    await fb.waitForExist({ timeout: 15_000 });
    await fb.click();
    await browser.pause(1500);
  }
}

const playBtnId = (s: Screen) => (s === "sound" ? "master-playpause" : "trim-playpause");

async function pressPlayPause(screen: Screen) {
  await (await $(`[data-testid="${playBtnId(screen)}"]`)).click();
}

async function startPlayback(screen: Screen, settleMs = 1500) {
  await waitStripReady();
  await pressPlayPause(screen);
  await browser.pause(settleMs);
}

async function startRecorder() {
  await browser.execute(() => {
    const w = window as unknown as { __rec?: unknown[]; __recI?: number };
    if (w.__recI) clearInterval(w.__recI);
    w.__rec = [];
    // #310: print real video errors, so a stalled case can be read from the log
    const g = window as unknown as { __mediaWatch?: boolean };
    if (!g.__mediaWatch) {
      g.__mediaWatch = true;
      document.addEventListener("error", (e) => {
        const v = e.target as HTMLVideoElement;
        if (v?.tagName !== "VIDEO" || !v.error) return;
        ((window as unknown as { __mediaErrors?: string[] }).__mediaErrors ??= []).push(
          `code=${v.error.code} msg=${v.error.message} clip=${v.dataset.clipId} source=${v.dataset.usingSource} t=${v.currentTime.toFixed(2)}`);
      }, true);
    }
    w.__recI = window.setInterval(() => {
      const head = document.querySelector('[data-testid="filmstrip-playhead"]');
      const vids = Array.from(document.querySelectorAll("video")).filter((v) => v.src);
      const vis = vids.filter((v) => v.style.opacity === "1");
      const v = vis[0];
      const audio = Array.from(document.querySelectorAll("audio")).find((a) => !!a.getAttribute("src") || !!a.currentSrc);
      (w.__rec as unknown[]).push({
        t: performance.now(),
        film: Number(head?.getAttribute("data-film-ms") ?? NaN),
        clip: v ? (v.dataset.clipId ?? "?") : "-",
        mediaMs: v ? Math.round(v.currentTime * 1000) : -1,
        paused: v ? v.paused : true,
        playingVideos: vids.filter((x) => !x.paused).length,
        audioPaused: audio ? audio.paused : null,
        audioMs: audio ? Math.round(audio.currentTime * 1000) : -1,
        // every clip with any picture on screen: two during a crossfade
        onScreen: vids.filter((x) => Number(x.style.opacity || "0") > 0).map((x) => x.dataset.clipId ?? "?"),
      });
    }, 20);
  });
}

async function mark(label: string) {
  await browser.execute((l: string) => {
    ((window as unknown as { __rec: unknown[] }).__rec).push({ mark: l, t: performance.now() });
  }, label);
}

async function readRec(): Promise<Rec[]> {
  return (await browser.execute(() => (window as unknown as { __rec: unknown[] }).__rec)) as Rec[];
}

async function stopRecorder() {
  await browser.execute(() => {
    const w = window as unknown as { __recI?: number };
    if (w.__recI) clearInterval(w.__recI);
  });
}

/**
 * Click the strip track at fraction f of the film plus 5 s (a real click event on the track). Measured
 * from the tiles, not the scroll width: the blank space after the last clip is not always there (#42).
 * All strip clicks here land on the time ruler (18px down): it seeks on every screen. Lower down a
 * person hits a tile, and bare strip space in Film view deselects instead of seeking (#42).
 */
async function waitStripReady() {
  // The strip must be laid out (thumbnails loaded) before a fraction of it means anything: a click
  // on a still-narrow strip lands at the film start. Wait until its width is large and unchanged.
  let lastW = -1;
  await browser.waitUntil(async () => {
    const w = await browser.execute(() => {
      const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement | null;
      return track && track.firstElementChild ? (track.firstElementChild as HTMLElement).scrollWidth : 0;
    });
    const ok = w > 300 && w === lastW;
    lastW = w;
    return ok;
  }, { timeout: 15_000, interval: 250, timeoutMsg: "filmstrip never laid out" });
}

async function clickFrac(f: number, label?: string) {
  await browser.execute((frac: number, lbl: string | null) => {
    const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
    const inner = track.firstElementChild as HTMLElement;
    const r = track.getBoundingClientRect();
    const tiles = inner.querySelectorAll('[data-testid="filmstrip-clip"]');
    const last = tiles[tiles.length - 1] as HTMLElement;
    const lr = last.getBoundingClientRect();
    const pad = (lr.width / Number(last.dataset.stampMs)) * 5000;
    const contentX = (lr.right - r.left + track.scrollLeft + pad) * frac;
    track.scrollLeft = Math.max(0, contentX - r.width / 2);
    const x = Math.round(r.left + contentX - track.scrollLeft);
    const y = Math.round(r.top + 18);
    if (lbl) ((window as unknown as { __rec: unknown[] }).__rec).push({ mark: lbl, t: performance.now() });
    track.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y }));
  }, f, label ?? null);
}

/** Click the middle of the (single) card tile on the strip. */
async function clickCard(label?: string) {
  await browser.execute((lbl: string | null) => {
    const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
    const card = document.querySelector('[data-testid^="filmstrip-card-"]') as HTMLElement;
    const tr = track.getBoundingClientRect();
    let cr = card.getBoundingClientRect();
    if (cr.left < tr.left || cr.right > tr.right) {
      track.scrollLeft += cr.left - tr.left - tr.width / 2 + cr.width / 2;
      cr = card.getBoundingClientRect();
    }
    const x = Math.round(cr.left + cr.width / 2);
    const y = Math.round(tr.top + 18);
    if (lbl) ((window as unknown as { __rec: unknown[] }).__rec).push({ mark: lbl, t: performance.now() });
    track.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y }));
  }, label ?? null);
}

/** Click `deltaMs` ahead of the current needle, staying in the same clip. */
async function clickAheadOfNeedle(deltaMs: number, label?: string) {
  await browser.execute((d: number, lbl: string | null) => {
    const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
    const head = document.querySelector('[data-testid="filmstrip-playhead"]') as HTMLElement;
    const ms = Number(head.getAttribute("data-film-ms"));
    const tr = track.getBoundingClientRect();
    const hr = head.getBoundingClientRect();
    const pxPerMs = (hr.left - tr.left + track.scrollLeft) / Math.max(1, ms);
    const x = Math.round(hr.left + pxPerMs * d);
    if (lbl) ((window as unknown as { __rec: unknown[] }).__rec).push({ mark: lbl, t: performance.now() });
    track.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: Math.round(tr.top + 18) }));
  }, deltaMs, label ?? null);
}

/** In-page wait until the visible clip is at/after `mediaMs`, then click at fraction f. Returns false on timeout. */
async function clickWhenClipAt(mediaMs: number, f: number): Promise<boolean> {
  return (await browser.executeAsync((ms: number, frac: number, done: (ok: boolean) => void) => {
    const t0 = performance.now();
    const iv = setInterval(() => {
      const v = Array.from(document.querySelectorAll("video")).find((x) => x.src && x.style.opacity === "1" && !x.paused);
      if (v && v.currentTime * 1000 >= ms) {
        clearInterval(iv);
        const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
        const inner = track.firstElementChild as HTMLElement;
        const r = track.getBoundingClientRect();
        const tiles = inner.querySelectorAll('[data-testid="filmstrip-clip"]');
        const last = tiles[tiles.length - 1] as HTMLElement;
        const lr = last.getBoundingClientRect();
        const pad = (lr.width / Number(last.dataset.stampMs)) * 5000;
        const contentX = (lr.right - r.left + track.scrollLeft + pad) * frac;
        track.scrollLeft = Math.max(0, contentX - r.width / 2);
        const x = Math.round(r.left + contentX - track.scrollLeft);
        track.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: Math.round(r.top + 18) }));
        const rec = (window as unknown as { __rec: unknown[] }).__rec;
        rec.push({ mark: "click", t: performance.now() });
        done(true);
      } else if (performance.now() - t0 > 15000) { clearInterval(iv); done(false); }
    }, 5);
  }, mediaMs, f)) as boolean;
}

/** In-page wait until two videos play at once (a crossfade overlap is running), then click at f. */
async function clickDuringOverlap(f: number): Promise<boolean> {
  return (await browser.executeAsync((frac: number, done: (ok: boolean) => void) => {
    const t0 = performance.now();
    const iv = setInterval(() => {
      const playing = Array.from(document.querySelectorAll("video")).filter((x) => x.src && !x.paused && x.readyState >= 2);
      if (playing.length >= 2) {
        clearInterval(iv);
        const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
        const inner = track.firstElementChild as HTMLElement;
        const r = track.getBoundingClientRect();
        const tiles = inner.querySelectorAll('[data-testid="filmstrip-clip"]');
        const last = tiles[tiles.length - 1] as HTMLElement;
        const lr = last.getBoundingClientRect();
        const pad = (lr.width / Number(last.dataset.stampMs)) * 5000;
        const contentX = (lr.right - r.left + track.scrollLeft + pad) * frac;
        track.scrollLeft = Math.max(0, contentX - r.width / 2);
        const x = Math.round(r.left + contentX - track.scrollLeft);
        track.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: Math.round(r.top + 18) }));
        (window as unknown as { __rec: unknown[] }).__rec.push({ mark: "click", t: performance.now() });
        done(true);
      } else if (performance.now() - t0 > 20000) { clearInterval(iv); done(false); }
    }, 5);
  }, f)) as boolean;
}

// ---------------------------------------------------------------------------------------------
// Analysis (Node side)
// ---------------------------------------------------------------------------------------------

const isRow = (r: Rec): r is Row => (r as Row).film !== undefined;
function rowsAfter(rec: Rec[], label: string, nth = 0): Row[] {
  let seen = -1;
  const idx = rec.findIndex((r) => { if (!isRow(r) && r.mark === label) { seen++; return seen === nth; } return false; });
  if (idx < 0) throw new Error(`mark ${label}#${nth} not found`);
  return rec.slice(idx + 1).filter(isRow).filter((r) => !Number.isNaN(r.film));
}
function markT(rec: Rec[], label: string, nth = 0): number {
  const hit = rec.filter((r) => !isRow(r) && r.mark === label)[nth] as Mark | undefined;
  if (!hit) throw new Error(`mark ${label}#${nth} not found`);
  return hit.t;
}

/** Compact trace (100 ms resolution) so a failing case can be read from the log. */
function trace(label: string, rec: Rec[], clickLabel = "click") {
  const t0 = markT(rec, clickLabel);
  let last = -1e9;
  const lines: string[] = [];
  for (const r of rec.filter(isRow)) {
    if (r.t < t0 - 100 || r.t - last < 100) continue;
    last = r.t;
    lines.push(`${(r.t - t0).toFixed(0)}:f${r.film}:${r.clip.slice(0, 4)}:m${r.mediaMs}${r.paused ? "P" : "p"}${r.audioPaused === null ? "" : `:a${r.audioMs}${r.audioPaused ? "P" : "p"}`}`);
  }
  console.log(`[film-seek-trace] ${label}
${lines.join(" ")}`);
}

/** Same measurement as checkNeedleSteps, log only. */
function checkSteps(label: string, rows: Row[]) {
  let worstBack = 0;
  let worstAhead = -1e9;
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i].film - rows[i - 1].film;
    worstBack = Math.max(worstBack, -d);
    worstAhead = Math.max(worstAhead, d - (rows[i].t - rows[i - 1].t));
  }
  console.log(`[film-seek] ${label}: worstBack=${worstBack.toFixed(0)}ms worstAheadOverWall=${worstAhead.toFixed(0)}ms`);
}

/** Needle monotonicity per criterion 1: never back > 40 ms, never ahead > wall + 250 ms. */
function checkNeedleSteps(label: string, rows: Row[]) {
  let worstBack = 0;
  let worstAhead = -1e9;
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i].film - rows[i - 1].film;
    const wall = rows[i].t - rows[i - 1].t;
    if (-d > worstBack) worstBack = -d;
    if (d - wall > worstAhead) worstAhead = d - wall;
  }
  console.log(`[film-seek] ${label}: rows=${rows.length} worstBack=${worstBack.toFixed(0)}ms worstAheadOverWall=${worstAhead.toFixed(0)}ms`);
  expect(worstBack).toBeLessThanOrEqual(BACK_TOL_MS);
  expect(worstAhead).toBeLessThanOrEqual(AHEAD_SLACK_MS);
}

interface SeekAnalysis { target: number; revealT: number | null; revealIdx: number; before: Row; held: Set<string>; rows: Row[] }

/**
 * Analyse one seek: `rows` = every row after the click. The needle at click+120 ms is the click
 * position T. The reveal is the first row showing a clip that had no picture on screen at the click
 * (#310: during a crossfade two clips are on screen, and the click leaves the incoming one held).
 */
function analyseSeek(rec: Rec[], clickLabel: string, nth = 0): SeekAnalysis {
  const all = rowsAfter(rec, clickLabel, nth);
  const tClick = markT(rec, clickLabel, nth);
  const beforeRows = rec.filter(isRow).filter((r) => r.t < tClick && !Number.isNaN(r.film));
  const before = beforeRows[beforeRows.length - 1];
  const settled = all.filter((r) => r.t >= tClick + 120);
  const target = settled[0].film;
  const held = new Set(before.onScreen);
  const revealIdx = settled.findIndex((r) => !held.has(r.clip) && r.clip !== "-");
  return { target, revealT: revealIdx >= 0 ? settled[revealIdx].t - tClick : null, revealIdx, before, held, rows: settled };
}

/** Criterion 1 body, shared by forward / backward / overlap / pre-end cases. */
function assertSeekLands(label: string, rec: Rec[], opts: { music: boolean }) {
  trace(label, rec);
  const a = analyseSeek(rec, "click");
  console.log(`[film-seek] ${label}: before=${a.before.film} target=${a.target} revealAfter=${a.revealT?.toFixed(0)}ms`);
  // needle shows the click position at once (it moved a long way from where playback was)
  expect(Math.abs(a.target - a.before.film)).toBeGreaterThan(2500);
  // the clicked clip appeared, within a sane time
  expect(a.revealT).not.toBeNull();
  expect(a.revealT!).toBeLessThan(REVEAL_TIMEOUT_MS);
  // while loading: the old clip is frozen (not playing), the needle holds at the click
  const pending = a.rows.slice(0, a.revealIdx);
  for (const r of pending) {
    // one held picture, one that was already on screen, and it does not change while loading
    expect(a.held.has(r.clip)).toBe(true);
    expect(r.clip).toBe(pending[0].clip);
    expect(Math.abs(r.film - a.target)).toBeLessThanOrEqual(BACK_TOL_MS + 110);
  }
  if (pending.length > 5) {
    expect(pending[pending.length - 1].mediaMs - pending[2].mediaMs).toBeLessThanOrEqual(60);
  }
  // the whole post-click recording obeys the step rules, and lands at the click (+/- 250 ms)
  checkNeedleSteps(label, a.rows);
  const reveal = a.rows[a.revealIdx];
  expect(Math.abs(reveal.film - a.target)).toBeLessThanOrEqual(AHEAD_SLACK_MS);
  // playback keeps running: needle and picture advance after the reveal
  const later = a.rows.filter((r) => r.t >= reveal.t + 1500).slice(0, 1)[0];
  expect(later).toBeDefined();
  expect(later.film - reveal.film).toBeGreaterThan(700);
  expect(later.paused).toBe(false);
  if (opts.music) assertMusic(label, a);
}

/** Criterion 5, on the real music <audio>: silent during the load, then within 250 ms of the needle. */
function assertMusic(label: string, a: SeekAnalysis) {
  const pending = a.rows.slice(0, a.revealIdx);
  const audioRows = a.rows.filter((r) => r.audioPaused !== null);
  if (audioRows.length === 0) { console.log(`[film-seek] ${label}: no music <audio> in the page, music check skipped`); return; }
  // not running during the load (ignore the first 150 ms: the pause lands just after the click)
  for (const r of pending.filter((x) => x.t >= pending[0].t + 150)) expect(r.audioPaused).toBe(true);
  const revealT = a.rows[a.revealIdx].t;
  const window3 = a.rows.filter((r) => r.t >= revealT + 300 && r.t <= revealT + 1500); // stops before a crossfade seam, where the needle parks by design
  let worst = 0;
  for (const r of window3) worst = Math.max(worst, Math.abs(r.audioMs - r.film));
  console.log(`[film-seek] ${label}: music worst |audio - needle| = ${worst}ms over ${window3.length} rows (tol ${MUSIC_TOL_MS})`);
  expect(worst).toBeLessThanOrEqual(MUSIC_TOL_MS);
}

// ---------------------------------------------------------------------------------------------

describe("#278 seek during playback (film timeline)", () => {
  let project: { id: string; cuts: string[]; musicPath: string } | null = null;
  let broken: { id: string; cuts: string[]; musicPath: string } | null = null;

  before(async () => {
    await reachAppRoute();
    project = await seed("Film-seek E2E", null, 6, MUSIC_FILE);
    if (!project) throw new Error("C:\\clips\\samples needs >= 6 clips of >= 6 s to run this spec");
    trackTestProject(project.id);
    await seedRenderPrefs(project.id, {
      transition: { between: "crossfade", opening: "none", closing: "none", shuffleBetween: false },
      cards: [{ id: "e2e-seek-card", text: "MID ROLL", subtitle: "", color: "#1a1a2e", animation: "none", beforeClipId: project.cuts[3] }],
      // the longest local clip as the "custom" music (longer than the film, so no loop wrap), so the
      // real <audio> element exists and plays in QA
      sound: { mood: "custom", customPath: project.musicPath, volume: "balanced", musicFadeOut: "none", musicLoop: true },
    });
    await warmProxies(project.id);

    // 5d project: cut 2 points at a source file that does not exist (and has no proxy)
    broken = await seed("Film-seek E2E broken", 2, 5, MUSIC_FILE);
    if (broken) {
      trackTestProject(broken.id);
      await seedRenderPrefs(broken.id, {
        transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false },
        cards: [],
        sound: { mood: "none", volume: "balanced", musicFadeOut: "none", musicLoop: true },
      });
    }
  });

  for (const screen of ["sound", "trimmer"] as Screen[]) {
    const music = screen === "sound";

    describe(`${screen === "sound" ? "Sound Master" : "Trim Film"}`, () => {
      beforeEach(async () => {
        await openScreen(project!.id, screen);
        await startRecorder();
      });
      afterEach(async function () {
        const errs = await browser.execute(() => {
          const g = window as unknown as { __mediaErrors?: string[] };
          const out = g.__mediaErrors ?? [];
          g.__mediaErrors = [];
          return out;
        });
        for (const e of errs) console.log(`[media-error] ${screen} "${this.currentTest?.title}": ${e}`);
        await stopRecorder();
        // stop playback so the next case starts clean
        try { await pressPlayPause(screen); } catch { /* ignore */ }
      });

      it("forward cross-clip seek during playback lands at the click and keeps playing", async () => {
        await startPlayback(screen, 2000);
        await clickFrac(0.5, "click"); // ~15 s into a ~25 s film
        await browser.pause(5500);
        assertSeekLands(`${screen} forward`, await readRec(), { music });
      });

      it("backward cross-clip seek during playback lands at the click and keeps playing", async () => {
        await startPlayback(screen, 1500);
        await clickFrac(0.55, "pre"); // first move ahead, let it land
        await browser.pause(4500);
        await clickFrac(0.12, "click");
        await browser.pause(5500);
        assertSeekLands(`${screen} backward`, await readRec(), { music });
      });

      it("old clip reaching its end while the seek loads changes nothing (seek ~250 ms before the end)", async () => {
        await startPlayback(screen, 300);
        const ok = await clickWhenClipAt(5250, 0.5); // clip 0 trims out at 5.5 s
        expect(ok).toBe(true);
        await browser.pause(5500);
        const rec = await readRec();
        const a = analyseSeek(rec, "click");
        const seen = new Set(a.rows.filter((r) => r.t < markT(rec, "click") + 1800 && r.clip !== "-" && !a.held.has(r.clip)).map((r) => r.clip));
        console.log(`[film-seek] ${screen} pre-end: new clips seen after click = ${seen.size}, target=${a.target}`);
        // apart from what was on screen at the click, only the clicked clip ever shows
        expect(seen.size).toBeLessThanOrEqual(1);
        // and until it shows, the picture is one held frame: a clip already fading in must not carry on
        const pending = a.rows.slice(0, a.revealIdx).filter((r) => r.t >= markT(rec, "click") + 150);
        for (const r of pending) {
          expect(a.held.has(r.clip)).toBe(true);
          expect(r.clip).toBe(pending[0].clip);
          expect(r.paused).toBe(true);
        }
        if (pending.length > 5) expect(pending[pending.length - 1].mediaMs - pending[0].mediaMs).toBeLessThanOrEqual(60);
        expect(a.target).toBeGreaterThan(12000);
        checkNeedleSteps(`${screen} pre-end`, a.rows);
        expect(a.revealT).not.toBeNull();
        const reveal = a.rows[a.revealIdx];
        expect(Math.abs(reveal.film - a.target)).toBeLessThanOrEqual(AHEAD_SLACK_MS);
      });

      it("rapid re-seek: the last click wins and nothing from the first target shows", async () => {
        await startPlayback(screen, 1800);
        await clickFrac(0.3, "pre");   // first target (a middle clip)
        await browser.pause(10);
        await clickFrac(0.55, "click");  // second target, before the first appeared
        await browser.pause(5500);
        const rec = await readRec();
        trace(`${screen} rapid`, rec);
        const a = analyseSeek(rec, "click");
        const heldAtPre = new Set(rec.filter(isRow).filter((r) => r.t < markT(rec, "pre")).slice(-1)[0].onScreen);
        const newClips = new Set(rowsAfter(rec, "pre").filter((r) => r.t >= markT(rec, "pre") + 300 && r.t < markT(rec, "click") + 1800 && r.clip !== "-" && !heldAtPre.has(r.clip)).map((r) => r.clip));
        console.log(`[film-seek] ${screen} rapid: new clips shown after the first click = ${newClips.size}`);
        // apart from what was already on screen, only the final clip: the first click's clip never appeared
        expect(newClips.size).toBeLessThanOrEqual(1);
        expect(a.revealT).not.toBeNull();
        expect(Math.abs(a.target - a.before.film)).toBeGreaterThan(1000);
        const reveal = a.rows[a.revealIdx];
        expect(Math.abs(reveal.film - a.target)).toBeLessThanOrEqual(AHEAD_SLACK_MS);
        checkNeedleSteps(`${screen} rapid`, a.rows);
        if (music) {
          const settled = a.rows.filter((r) => r.t >= reveal.t + 700 && r.t <= reveal.t + 1500 && r.audioPaused !== null);
          for (const r of settled) expect(Math.abs(r.audioMs - r.film)).toBeLessThanOrEqual(MUSIC_TOL_MS + 75); // two chained seeks: measured 70-270 ms
        }
      });

      it("a seek issued during a crossfade overlap lands at the click and keeps playing (5c)", async () => {
        await startPlayback(screen, 300);
        const ok = await clickDuringOverlap(0.5);
        expect(ok).toBe(true);
        await browser.pause(5500);
        assertSeekLands(`${screen} overlap`, await readRec(), { music });
      });

      it("same-clip seek keeps working; pausing during a pending seek stays paused", async () => {
        await startPlayback(screen, 1200);
        await clickAheadOfNeedle(1200, "click");
        await browser.pause(2500);
        let rec = await readRec();
        trace(`${screen} same-clip`, rec);
        // (first 1.8 s only: the next clip's crossfade starts fading in after that)
        const same = analyseSeek(rec, "click");
        same.rows = same.rows.filter((r) => r.t < markT(rec, "click") + 1800);
        same.revealIdx = same.rows.findIndex((r) => r.clip !== same.before.clip && r.clip !== "-");
        console.log(`[film-seek] ${screen} same-clip: before=${same.before.film} target=${same.target} clipChanged=${same.revealIdx >= 0}`);
        expect(same.revealIdx).toBe(-1); // no clip change
        expect(same.target - same.before.film).toBeGreaterThan(700);
        checkNeedleSteps(`${screen} same-clip`, same.rows);
        expect(same.rows[same.rows.length - 1].film - same.target).toBeGreaterThan(900); // still playing

        // pause during a pending cross-clip seek
        await clickFrac(0.5, "click2");
        await browser.pause(150);
        await pressPlayPause(screen); // pause while the clicked clip is loading
        await mark("paused");
        await browser.pause(3000);
        rec = await readRec();
        const afterPause = rowsAfter(rec, "paused").filter((r) => r.t >= markT(rec, "paused") + 300);
        const first = afterPause[0];
        const last = afterPause[afterPause.length - 1];
        console.log(`[film-seek] ${screen} pause-in-load: needle ${first.film} -> ${last.film}, playingVideos=${last.playingVideos}`);
        expect(Math.abs(last.film - first.film)).toBeLessThanOrEqual(60);
        for (const r of afterPause) {
          expect(r.playingVideos).toBe(0);
          if (r.audioPaused !== null) expect(r.audioPaused).toBe(true);
        }
        // resuming plays on from the click
        await pressPlayPause(screen);
        await browser.pause(4500);
        rec = await readRec();
        const resumed = rowsAfter(rec, "paused").filter((r) => r.t >= markT(rec, "paused") + 3500);
        expect(resumed[resumed.length - 1].film - last.film).toBeGreaterThan(500);
        expect(resumed[resumed.length - 1].paused).toBe(false);
      });

      it("baseline (log only): natural play through the card, needle seam", async () => {
        await startPlayback(screen, 300);
        await clickFrac(0.3, "click"); // ~9 s: just before the card
        await browser.pause(10500);
        const rec = await readRec();
        const a = analyseSeek(rec, "click");
        checkSteps(`${screen} natural card baseline`, a.rows);
      });

      it("a seek onto the card during playback plays through it into the next clip (4)", async () => {
        await startPlayback(screen, 1500);
        await clickCard("click");
        await browser.pause(9000);
        const rec = await readRec();
        trace(`${screen} card`, rec);
        const a = analyseSeek(rec, "click");
        const rows = a.rows;
        console.log(`[film-seek] ${screen} card: before=${a.before.film} target=${a.target} end=${rows[rows.length - 1].film}`);
        const stamps = await browser.execute(() =>
          Array.from(document.querySelectorAll('[data-testid^="filmstrip-card-"], [data-testid="filmstrip-clip"]')).map((e) => `${e.getAttribute("data-testid")}:${e.getAttribute("data-stamp-ms")}`));
        console.log(`[film-seek] ${screen} card stamps: ${stamps.join(" ")}`);
        // from the moment the clip after the card is on screen the needle obeys the step rules
        const afterCard = rows.filter((r) => r.clip === project!.cuts[3]);
        expect(afterCard.length).toBeGreaterThan(10);
        // Needle seams around a card (card -> clip re-anchor) are the existing card-hold behaviour,
        // not part of #278 (see the natural-play baseline case below): logged, not asserted.
        // plays through: the needle keeps advancing for the whole recording, past the card
        expect(rows[rows.length - 1].film - a.target).toBeGreaterThan(4000);
        // and the clip after the card (cut 3) ends up on screen, playing
        expect(afterCard.some((r) => !r.paused)).toBe(true);
        expect(rows[rows.length - 1].paused).toBe(false);
      });
    });
  }

  it("Trim Film: leaving Film mode right after a seek click leaves no film slot muted (review finding)", async () => {
    await openScreen(project!.id, "trimmer");
    await startPlayback("trimmer", 1500);
    await clickFrac(0.5);
    // leave Film mode while the clicked clip is still loading, then come back
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(600);
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(1500);
    const stuck = await browser.execute(() =>
      Array.from(document.querySelectorAll("video")).filter((v) => (v as HTMLVideoElement).dataset.clipId && (v as HTMLVideoElement).muted).length);
    expect(stuck).toBe(0);
    await startPlayback("trimmer", 1500);
    const muted = await browser.execute(() =>
      Array.from(document.querySelectorAll("video")).filter((v) => !(v as HTMLVideoElement).paused && (v as HTMLVideoElement).muted).length);
    expect(muted).toBe(0);
    try { await pressPlayPause("trimmer"); } catch { /* ignore */ }
  });

  for (const screen of ["sound", "trimmer"] as Screen[]) {
    it(`${screen === "sound" ? "Sound Master" : "Trim Film"}: a clicked clip that cannot load ends the seek (5d)`, async () => {
      if (!broken) throw new Error("broken project was not seeded");
      await openScreen(broken.id, screen);
      await startRecorder();
      await startPlayback(screen, 1800);
      // cut 2 of 5 sits around the middle of the strip
      await clickFrac(0.45, "click");
      await browser.pause(8000);
      const rec = await readRec();
      await stopRecorder();
      const a = analyseSeek(rec, "click");
      const last = a.rows[a.rows.length - 1];
      console.log(`[film-seek] ${screen} unloadable: target=${a.target} end=${last.film} clipEnd=${last.clip}`);
      // the needle is not stuck waiting at the click: it moves on past the broken clip
      expect(last.film).toBeGreaterThan(a.target + 1500);
      // the old clip (cut 0) never resumed after the click: it stays paused whenever it is shown
      const oldRows = a.rows.filter((r) => r.clip === broken!.cuts[0] && r.t > markT(rec, "click") + 300);
      for (const r of oldRows) expect(r.paused).toBe(true);
      // playback carried on from the clip after the broken one (cut 3) or stopped at the end
      const sawNext = a.rows.some((r) => r.clip === broken!.cuts[3] || r.clip === broken!.cuts[4]);
      expect(sawNext).toBe(true);
      try { await pressPlayPause(screen); } catch { /* ignore */ }
    });
  }

  // #315: Play pressed while the first clip is still loading on entering Film view must stick.
  describe("#315 Play during the first load (Trim Film)", () => {
    type Delay = "seeked" | "frame";
    /** Slow the first load in the page: delay every <video> `seeked` listener, or the first-frame callbacks. */
    async function installDelay(kind: Delay, ms: number) {
      await browser.execute((k: string, d: number) => {
        const w = window as unknown as { __rcDelayOff?: () => void };
        w.__rcDelayOff?.();
        if (k === "seeked") {
          const orig = EventTarget.prototype.addEventListener;
          EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
            if (type === "seeked" && this instanceof HTMLVideoElement && l) {
              const fn = typeof l === "function" ? l : (e: Event) => l.handleEvent(e);
              return orig.call(this, type, (e: Event) => { window.setTimeout(() => fn.call(this, e), d); }, o);
            }
            return orig.call(this, type, l, o);
          } as typeof EventTarget.prototype.addEventListener;
          w.__rcDelayOff = () => { EventTarget.prototype.addEventListener = orig; w.__rcDelayOff = undefined; };
        } else {
          const proto = HTMLVideoElement.prototype as unknown as { requestVideoFrameCallback: (cb: FrameRequestCallback) => number };
          const orig = proto.requestVideoFrameCallback;
          proto.requestVideoFrameCallback = function (this: HTMLVideoElement, cb: FrameRequestCallback) {
            return orig.call(this, ((...a: unknown[]) => window.setTimeout(() => (cb as (...x: unknown[]) => void)(...a), d)) as unknown as FrameRequestCallback);
          };
          w.__rcDelayOff = () => { proto.requestVideoFrameCallback = orig; w.__rcDelayOff = undefined; };
        }
      }, kind, ms);
    }
    async function removeDelay() {
      await browser.execute(() => { (window as unknown as { __rcDelayOff?: () => void }).__rcDelayOff?.(); });
    }
    /** Fresh Trim mount, delay installed, Film clicked, Play pressed `pressAfterMs` later (still loading). */
    async function enterFilmAndPress(kind: Delay, delayMs: number, pressAfterMs: number, press = true) {
      await gotoRoute(project!.id, "sound");
      await gotoRoute(project!.id, "trimmer");
      const fb = await $('[data-testid="trim-viewmode-film"]');
      await fb.waitForExist({ timeout: 15_000 });
      await startRecorder();
      await installDelay(kind, delayMs);
      await mark("film");
      await fb.click();
      await browser.pause(pressAfterMs);
      await mark("play");
      if (press) await pressPlayPause("trimmer");
    }
    afterEach(async function () {
      const errs = await browser.execute(() => {
        const g = window as unknown as { __mediaErrors?: string[] };
        const out = g.__mediaErrors ?? [];
        g.__mediaErrors = [];
        return out;
      });
      for (const e of errs) console.log(`[media-error] trimmer "${this.currentTest?.title}": ${e}`);
      await removeDelay();
      await stopRecorder();
    });

    for (const kind of ["seeked", "frame"] as Delay[]) {
      it(`Play pressed while the first clip loads keeps playing (slow ${kind})`, async () => {
        await enterFilmAndPress(kind, 1500, 300);
        await browser.pause(5000);
        const rec = await readRec();
        const rows = rowsAfter(rec, "play");
        const last = rows[rows.length - 1];
        console.log(`[315] ${kind}: end film=${last.film} paused=${last.paused} clip=${last.clip} playing=${last.playingVideos}`);
        expect(last.paused).toBe(false);
        expect(last.film).toBeGreaterThan(2000);
        // the needle agrees with the picture at the start (cuts start at in_ms=500)
        const start = rows.find((r) => r.clip !== "-" && !r.paused);
        expect(start).toBeTruthy();
        console.log(`[315] ${kind}: start film=${start!.film} mediaMs=${start!.mediaMs}`);
        // Start point is checked on the slow-seek case only: the slow-frame case holds every frame callback
        // 1.5 s, so the hidden muted gate runs that far into the clip first (gate overrun, not #315; real
        // gates take ~50 ms). That case logs the offset instead.
        if (kind === "seeked") {
          expect(Math.abs(start!.film - (start!.mediaMs - 500))).toBeLessThanOrEqual(200);
          expect(start!.mediaMs).toBeLessThan(500 + 600);
        }
        try { await pressPlayPause("trimmer"); } catch { /* ignore */ }
      });
    }

    it("Play then Pause during the first load stays paused", async () => {
      await enterFilmAndPress("seeked", 1500, 300);
      await browser.pause(400);
      await mark("pause");
      await pressPlayPause("trimmer");
      await browser.pause(4000);
      const rec = await readRec();
      const rows = rowsAfter(rec, "play");
      const last = rows[rows.length - 1];
      console.log(`[315] play-pause: end film=${last.film} paused=${last.paused} playing=${last.playingVideos}`);
      expect(last.paused).toBe(true);
      expect(last.playingVideos).toBe(0);
      expect(last.film).toBeLessThan(800);
    });

    // #318: a click during the first load must play from the click; the entry load must not reveal or preload over it.
    it("a seek during the first load takes over; the entry load does not reveal over it", async () => {
      await enterFilmAndPress("seeked", 1500, 300);
      await browser.pause(200);
      await clickFrac(0.5, "click");
      await browser.pause(5000);
      const rec = await readRec();
      const a = analyseSeek(rec, "click");
      const last = a.rows[a.rows.length - 1];
      console.log(`[315] seek-during-load: target=${a.target} end=${last.film} clip=${last.clip}`);
      expect(last.paused).toBe(false);
      expect(last.film).toBeGreaterThan(a.target + 1500);
      const tClick = markT(rec, "click");
      const over = a.rows.filter((r) => r.t > tClick + 1000 && r.clip === project!.cuts[0]);
      expect(over.length).toBe(0);
      try { await pressPlayPause("trimmer"); } catch { /* ignore */ }
    });

    // #318: same, without Play: the click must end paused at the click with the clicked clip's frame, never clip 0.
    it("#318 a paused seek during the first load shows the clicked clip, not clip 0", async () => {
      await enterFilmAndPress("seeked", 1500, 300, false);
      await browser.pause(200);
      await clickFrac(0.5, "click");
      await browser.pause(4000);
      const rec = await readRec();
      const a = analyseSeek(rec, "click");
      const last = a.rows[a.rows.length - 1];
      console.log(`[318] paused-seek: target=${a.target} end=${last.film} clip=${last.clip} paused=${last.paused} playing=${last.playingVideos}`);
      expect(last.paused).toBe(true);
      expect(last.playingVideos).toBe(0);
      expect(Math.abs(last.film - a.target)).toBeLessThanOrEqual(300);
      expect(last.clip).not.toBe("-");
      expect(last.clip).not.toBe(project!.cuts[0]);
      const tClick = markT(rec, "click");
      const over = a.rows.filter((r) => r.t > tClick + 1000 && r.onScreen.includes(project!.cuts[0]));
      expect(over.length).toBe(0);
    });

    // #318 review: a first load slower than 5 s (cold proxy, 4K source) is still cancelled by a click after 5 s.
    // Paused on purpose: the hook also slows the seek's own load past the 6 s play-handover watchdog.
    it("#318 a click after 5 s of a slow first load still takes over", async () => {
      await enterFilmAndPress("seeked", 7000, 300, false);
      await browser.pause(5300);
      await clickFrac(0.5, "click");
      await browser.pause(9500);
      const rec = await readRec();
      const a = analyseSeek(rec, "click");
      const last = a.rows[a.rows.length - 1];
      const clickAfter = markT(rec, "click") - markT(rec, "film");
      console.log(`[318] slow-entry-seek: clickAfter=${clickAfter.toFixed(0)}ms target=${a.target} end=${last.film} clip=${last.clip} paused=${last.paused}`);
      // the click must really land after the 5 s mark and inside the 7 s slowed first load
      expect(clickAfter).toBeGreaterThan(5000);
      expect(clickAfter).toBeLessThan(6500);
      expect(last.paused).toBe(true);
      expect(Math.abs(last.film - a.target)).toBeLessThanOrEqual(300);
      expect(last.clip).not.toBe("-");
      expect(last.clip).not.toBe(project!.cuts[0]);
      const tClick = markT(rec, "click");
      const over = a.rows.filter((r) => r.t > tClick + 1000 && r.onScreen.includes(project!.cuts[0]));
      expect(over.length).toBe(0);
    });

    // #318: a click on clip 0 itself during the first load (the clip that is loading) plays from the click.
    it("#318 a seek into clip 0 during the first load plays from the click", async () => {
      await enterFilmAndPress("seeked", 1500, 300);
      await browser.pause(200);
      await clickFrac(0.05, "click");
      await browser.pause(5000);
      const rec = await readRec();
      const a = analyseSeek(rec, "click");
      const last = a.rows[a.rows.length - 1];
      const start = a.rows.find((r) => r.clip === project!.cuts[0] && !r.paused);
      console.log(`[318] clip0-seek: target=${a.target} end=${last.film} paused=${last.paused} startMedia=${start?.mediaMs} startFilm=${start?.film}`);
      expect(a.target).toBeGreaterThan(800); // the click really moved into clip 0, away from its start
      expect(last.paused).toBe(false);
      expect(last.film).toBeGreaterThan(a.target + 1500);
      // playback starts at the click, not at clip 0's in-point (cuts start at in_ms=500)
      expect(start).toBeTruthy();
      expect(Math.abs(start!.mediaMs - (500 + a.target))).toBeLessThanOrEqual(400);
      try { await pressPlayPause("trimmer"); } catch { /* ignore */ }
    });

    describe("leading title card", () => {
      before(async () => {
        await seedRenderPrefs(project!.id, {
          transition: { between: "crossfade", opening: "none", closing: "none", shuffleBetween: false },
          cards: [{ id: "e2e-315-lead", text: "LEAD", subtitle: "", color: "#1a1a2e", animation: "none", beforeClipId: project!.cuts[0] }],
          sound: { mood: "custom", customPath: project!.musicPath, volume: "balanced", musicFadeOut: "none", musicLoop: true },
        });
      });
      after(async () => {
        await seedRenderPrefs(project!.id, {
          transition: { between: "crossfade", opening: "none", closing: "none", shuffleBetween: false },
          cards: [{ id: "e2e-seek-card", text: "MID ROLL", subtitle: "", color: "#1a1a2e", animation: "none", beforeClipId: project!.cuts[3] }],
          sound: { mood: "custom", customPath: project!.musicPath, volume: "balanced", musicFadeOut: "none", musicLoop: true },
        });
      });

      it("Play during the first load plays clip 0 after the card, never skipping it", async () => {
        await enterFilmAndPress("seeked", 1500, 300);
        await browser.waitUntil(
          async () => browser.execute(() => !!document.querySelector('[data-testid="trim-card-hold"]')),
          { timeout: 2000, interval: 50, timeoutMsg: "#315: leading card never held after Play during the load" });
        await browser.pause(600);
        const heldPaused = await browser.execute(() =>
          ["trim-film-video-a", "trim-film-video-b"].map((id) => (document.querySelector(`[data-testid="${id}"]`) as HTMLVideoElement | null)?.paused ?? true));
        for (const p of heldPaused) expect(p).toBe(true);
        await browser.pause(8400);
        const rec = await readRec();
        const rows = rowsAfter(rec, "play");
        const firstPlaying0 = rows.findIndex((r) => r.clip === project!.cuts[0] && !r.paused);
        console.log(`[315] lead card: firstPlaying0=${firstPlaying0} of ${rows.length}`);
        expect(firstPlaying0).toBeGreaterThanOrEqual(0);
        const firstClip1 = rows.findIndex((r) => r.clip === project!.cuts[1]);
        if (firstClip1 >= 0) expect(firstClip1).toBeGreaterThan(firstPlaying0);
        try { await pressPlayPause("trimmer"); } catch { /* ignore */ }
      });

      it("Pause during the card hold stops everything and the needle", async () => {
        await enterFilmAndPress("seeked", 1500, 300);
        await browser.pause(700);
        await pressPlayPause("trimmer");
        await browser.pause(3000);
        const rec = await readRec();
        const rows = rowsAfter(rec, "play");
        const last = rows[rows.length - 1];
        expect(last.playingVideos).toBe(0);
        const win = rows.filter((r) => r.t >= last.t - 2000);
        const films = win.map((r) => r.film);
        console.log(`[315] lead card pause: needle window ${Math.min(...films)}..${Math.max(...films)}`);
        expect(Math.max(...films) - Math.min(...films)).toBeLessThan(100);
      });
    });
  });
});
