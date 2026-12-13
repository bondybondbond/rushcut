/**
 * #305 / #300 -- the hand-over around a title card, on Sound Master and Trim Film.
 * Runs under wdio.qa.conf.ts (isolated QA instance).
 *
 * Every 20 ms, inside the page: the needle (`data-film-ms`), which <video> is visible (clip id,
 * media time, paused) and whether a card overlay covers it. Checked per case:
 *   - after the card the clips show in film order, each once, none skipped (#305);
 *   - each clip first appears near its in-point (never a stale position from an earlier run);
 *   - the picture never disagrees with the needle by more than SEAM_TOL_MS;
 *   - the needle never steps back more than 40 ms or leaps ahead of wall time (#300).
 *
 * Seed: 5 cuts (first one short with a late in-point, like the reported film), a card before cut 0
 * (leading) and one before cut 3 (mid-roll). No transition, so "which clip is on screen" is exact;
 * one extra case per screen runs with a crossfade and checks order only.
 *
 * Run:  pnpm exec wdio run wdio.qa.conf.ts --spec e2e/qa-isolation.spec.ts --spec e2e/card-seam.spec.ts
 * (needs >= 5 clips of >= 8 s in C:\clips)
 */
import { trackTestProject } from "./helpers/testProjects";
import { seedRenderPrefs } from "./helpers/renderPrefs";
import { startScreencast, frameSignatures, distance, isFlat } from "./helpers/screencast";

type Screen = "sound" | "trimmer";
type Row = { t: number; film: number; clip: string; mediaMs: number; paused: boolean; card: boolean; audioPaused: boolean | null };
type Mark = { mark: string; t: number };
type Rec = Row | Mark;
type Inv = (c: string, a?: unknown) => Promise<unknown>;

const BACK_TOL_MS = 40;
const AHEAD_SLACK_MS = 250;
const FLASH_DIST = 8; // mean grey-level difference: the same picture, give or take JPEG and a few frames of motion
/** A crossfade puts the incoming clip on screen up to one overlap before the needle reaches it. */
const SEAM_TOL_MS = 700;
const CUTS: Array<[number, number]> = [[4956, 7256], [500, 3500], [500, 3500], [500, 3500], [500, 3500]];
const CARD_A = "seam-card-lead";
const CARD_B = "seam-card-mid";
const CARD_MS = 3000;

let project: { id: string; cuts: string[]; musicPath: string } | null = null;

const transitionOf = (between: "none" | "crossfade") => ({ between, opening: "none", closing: "none", shuffleBetween: false });

async function reachAppRoute() {
  await browser.waitUntil(
    async () => {
      try { return /\/(upload|library|editor|trimmer|arrange|sound)\b/.test(await browser.getUrl()); } catch { return false; }
    },
    { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" },
  );
  await browser.pause(400);
}

async function seed() {
  const made = await browser.execute(async (ranges: Array<[number, number]>) => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: Inv } }).__TAURI_INTERNALS__;
    const metas = (await invoke("scan_folder", { folderPath: "C:\\clips" })) as Array<Record<string, unknown>>;
    const picked = (metas ?? []).filter((m) => Number(m.duration_ms) >= 8000).slice(0, ranges.length).map((m) => ({
      filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
      width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null,
    }));
    if (picked.length < ranges.length) return null;
    const pid = (await invoke("create_project", { name: "Card-seam E2E", clips: picked })) as string;
    const data = (await invoke("get_project", { projectId: pid })) as { clips: Array<{ id: string; include: number; filename: string }> };
    const order = picked.map((p) => p.filename);
    const src = data.clips.filter((c) => c.include === 0).sort((a, b) => order.indexOf(a.filename) - order.indexOf(b.filename));
    const cuts: string[] = [];
    for (let i = 0; i < src.length; i++) {
      const cut = (await invoke("add_clip_cut_cmd", { projectId: pid, sourceClipId: src[i].id, inMs: ranges[i][0], outMs: ranges[i][1] })) as { id: string };
      cuts.push(cut.id);
    }
    await invoke("reorder_clips_cmd", { clipIds: cuts });
    const longest = [...(metas ?? [])].sort((a, b) => Number(b.duration_ms) - Number(a.duration_ms))[0];
    return { id: pid, cuts, musicPath: String(longest.local_path) };
  }, CUTS);
  return made as { id: string; cuts: string[]; musicPath: string } | null;
}

async function gotoRoute(projectId: string, route: string) {
  await browser.execute((id: string, r: string) => {
    window.history.pushState({}, "", `/${r}/${id}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  }, projectId, route);
  await browser.waitUntil(async () => (await browser.getUrl()).includes(`/${route}/`), { timeout: 10_000, interval: 200 });
  await browser.pause(1200);
}

async function waitStripReady() {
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

/** Fresh mount of the screen (bounce through the other route), film mode / Master tab on, NOT playing. */
async function openScreen(screen: Screen) {
  await gotoRoute(project!.id, screen === "sound" ? "trimmer" : "sound");
  await gotoRoute(project!.id, screen);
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
  await waitStripReady();
}

async function playPause(screen: Screen) {
  await (await $(`[data-testid="${screen === "sound" ? "master-playpause" : "trim-playpause"}"]`)).click();
}

async function startRecorder() {
  await browser.execute(() => {
    // #310: record every real video error (the planted `new Event("error")` ones carry no v.error).
    function watchMediaErrors() {
      const g = window as unknown as { __mediaWatch?: boolean };
      if (g.__mediaWatch) return;
      g.__mediaWatch = true;
      document.addEventListener("error", (e) => {
        const v = e.target as HTMLVideoElement;
        if (v?.tagName !== "VIDEO" || !v.error) return;
        console.warn("media-error", v.error.code, v.error.message);
        ((window as unknown as { __mediaErrors?: string[] }).__mediaErrors ??= []).push(
          `code=${v.error.code} msg=${v.error.message} clip=${v.dataset.clipId} source=${v.dataset.usingSource} t=${v.currentTime.toFixed(2)} ready=${v.readyState}`);
      }, true);
    }
    const w = window as unknown as { __rec?: unknown[]; __recI?: number };
    if (w.__recI) clearInterval(w.__recI);
    w.__rec = [];
    watchMediaErrors();
    w.__recI = window.setInterval(() => {
      const head = document.querySelector('[data-testid="filmstrip-playhead"]');
      const vids = Array.from(document.querySelectorAll("video")).filter((v) => v.src);
      const v = vids.filter((x) => Number(x.style.opacity || "0") > 0)
        .sort((a, b) => Number(b.style.opacity) - Number(a.style.opacity))[0];
      const overlay = !!document.querySelector('[data-testid="film-card-hold"], [data-testid="trim-card-hold"]');
      (w.__rec as unknown[]).push({
        t: performance.now(),
        film: Number(head?.getAttribute("data-film-ms") ?? NaN),
        clip: v ? (v.dataset.clipId ?? "?") : "-",
        mediaMs: v ? Math.round(v.currentTime * 1000) : -1,
        paused: v ? v.paused : true,
        card: overlay,
        audioPaused: Array.from(document.querySelectorAll("audio")).find((a) => !!a.currentSrc)?.paused ?? null,
      });
    }, 20);
  });
}

async function mark(label: string) {
  await browser.execute((l: string) => {
    ((window as unknown as { __rec: unknown[] }).__rec).push({ mark: l, t: performance.now() });
  }, label);
}

const readRec = async () => (await browser.execute(() => (window as unknown as { __rec: unknown[] }).__rec)) as Rec[];

/** Real click event on the card tile, `frac` of the way across it. */
async function clickCard(cardId: string, frac: number, label = "", plant = false) {
  await browser.execute((id: string, f: number, mk: string, pl: boolean) => {
    const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
    const card = document.querySelector(`[data-testid="filmstrip-card-${id}"]`) as HTMLElement;
    const tr = track.getBoundingClientRect();
    let cr = card.getBoundingClientRect();
    if (cr.left < tr.left || cr.right > tr.right) {
      track.scrollLeft += cr.left - tr.left - tr.width / 2 + cr.width / 2;
      cr = card.getBoundingClientRect();
    }
    // #310 control: a copy of the outgoing picture, taken BEFORE the click (after it the visible
    // element may already hold the next clip), shown over everything for 120 ms once the card goes.
    let flash: HTMLCanvasElement | null = null;
    if (pl) {
      const before = Array.from(document.querySelectorAll("video")).find((x) => x.src && x.style.opacity === "1") as HTMLVideoElement;
      flash = document.createElement("canvas");
      flash.width = before.videoWidth; flash.height = before.videoHeight;
      flash.getContext("2d")!.drawImage(before, 0, 0);
      const r = before.getBoundingClientRect();
      flash.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;object-fit:contain;z-index:999;display:none;background:#000`;
      document.body.appendChild(flash);
    }
    track.dispatchEvent(new MouseEvent("click", {
      bubbles: true, clientX: Math.round(cr.left + cr.width * f), clientY: Math.round(tr.top + tr.height * 0.7),
    }));
    if (mk) (window as unknown as { __rec: unknown[] }).__rec.push({ mark: mk, t: performance.now() });
    if (flash) {
      const c = flash;
      let had = false;
      const iv = window.setInterval(() => {
        if (document.querySelector('[data-testid="film-card-hold"], [data-testid="trim-card-hold"]')) had = true;
        else if (had) {
          window.clearInterval(iv);
          c.style.display = "block";
          window.setTimeout(() => c.remove(), 120);
        }
      }, 10);
    }
  }, cardId, frac, label, plant);
}

/** Resolve (in page) as soon as the card overlay has gone, then run `then` immediately. */
async function pauseAsCardEnds(screen: Screen, delayMs: number) {
  await browser.executeAsync((testId: string, delay: number, done: (ok: boolean) => void) => {
    const t0 = performance.now();
    let seen = false;
    const iv = setInterval(() => {
      const overlay = !!document.querySelector('[data-testid="film-card-hold"], [data-testid="trim-card-hold"]');
      if (overlay) seen = true;
      else if (seen) {
        clearInterval(iv);
        window.setTimeout(() => {
          (document.querySelector(`[data-testid="${testId}"]`) as HTMLElement).click();
          (window as unknown as { __rec: unknown[] }).__rec.push({ mark: "paused", t: performance.now() });
          done(true);
        }, delay);
      }
      if (performance.now() - t0 > 20000) { clearInterval(iv); done(false); }
    }, 5);
  }, screen === "sound" ? "master-playpause" : "trim-playpause", delayMs);
}

/** Film-time start of each clip. No transition, so the ruler is simply cards (3 s) and trims in a row. */
const STARTS = (() => {
  const out: number[] = [];
  let t = 0;
  CUTS.forEach(([inMs, outMs], i) => {
    if (i === 0 || i === 3) t += CARD_MS;
    out.push(t);
    t += outMs - inMs;
  });
  return out;
})();
const clipStarts = async (): Promise<number[]> => STARTS;

const isRow = (r: Rec): r is Row => (r as Row).film !== undefined;

function rowsAfter(rec: Rec[], label: string): Row[] {
  const idx = rec.findIndex((r) => !isRow(r) && r.mark === label);
  if (idx < 0) throw new Error(`mark ${label} not found`);
  return rec.slice(idx + 1).filter(isRow).filter((r) => !Number.isNaN(r.film));
}

const fromFirstCard = (rows: Row[]) => rows.slice(Math.max(0, rows.findIndex((r) => r.card)));

/** How long the card stayed up, from the first card row to the last one before it first went away. */
function cardShownMs(rows: Row[]): number {
  const from = rows.findIndex((r) => r.card);
  let to = from;
  while (to + 1 < rows.length && rows[to + 1].card) to++;
  return rows[to].t - rows[from].t;
}

/** Make both film elements report "not loaded" for `ms`, as a slow disk or a cold file would. */
async function fakeSlowLoad(ms: number) {
  await browser.execute((d: number) => {
    const vids = Array.from(document.querySelectorAll("video"));
    for (const v of vids) Object.defineProperty(v, "readyState", { configurable: true, get: () => 0 });
    window.setTimeout(() => { for (const v of vids) delete (v as unknown as { readyState?: number }).readyState; }, d);
  }, ms);
}

function trace(label: string, rows: Row[]) {
  let last = -1e9;
  const out: string[] = [];
  const t0 = rows[0]?.t ?? 0;
  for (const r of rows) {
    if (r.t - last < 150) continue;
    last = r.t;
    const i = project!.cuts.indexOf(r.clip);
    out.push(`${(r.t - t0).toFixed(0)}:f${r.film}:${r.card ? "CARD" : `c${i}@${r.mediaMs}${r.paused ? "P" : ""}`}`);
  }
  console.log(`[card-seam-trace] ${label}\n${out.join(" ")}`);
}

interface Result { order: number[]; badEntry: string[]; worstMismatchMs: number; worstBack: number; worstAhead: number }

/** Analyse the rows after a card click / play: what showed, in which order, against the needle. */
function analyse(rows: Row[], starts: number[]): Result {
  const order: number[] = [];
  const badEntry: string[] = [];
  let worstMismatchMs = 0;
  let worstBack = 0;
  let worstAhead = -1e9;
  let mismatchSince: number | null = null;
  for (let k = 0; k < rows.length; k++) {
    const r = rows[k];
    if (k > 0) {
      const d = r.film - rows[k - 1].film;
      worstBack = Math.max(worstBack, -d);
      worstAhead = Math.max(worstAhead, d - (r.t - rows[k - 1].t));
    }
    const i = project!.cuts.indexOf(r.clip);
    if (r.card || i < 0) { mismatchSince = null; continue; }
    if (order[order.length - 1] !== i) {
      order.push(i);
      const offset = r.mediaMs - CUTS[i][0];
      if (offset < -150 || offset > 700) badEntry.push(`c${i} first shown at ${r.mediaMs} (in ${CUTS[i][0]})`);
    }
    const from = starts[i] - SEAM_TOL_MS;
    const to = (i + 1 < starts.length ? starts[i + 1] : Number.MAX_SAFE_INTEGER) + SEAM_TOL_MS;
    if (r.film < from || r.film > to) {
      mismatchSince = mismatchSince ?? r.t;
      worstMismatchMs = Math.max(worstMismatchMs, r.t - mismatchSince + 20);
    } else mismatchSince = null;
  }
  return { order, badEntry, worstMismatchMs, worstBack, worstAhead };
}

/** Film order, each once, from clip `first`, at least `n` clips. */
function expectInOrder(label: string, res: Result, first: number, n: number) {
  console.log(`[card-seam] ${label}: order=${res.order.join(",")} badEntry=[${res.badEntry.join("; ")}] mismatch=${res.worstMismatchMs.toFixed(0)}ms worstBack=${res.worstBack.toFixed(0)}ms worstAhead=${res.worstAhead.toFixed(0)}ms`);
  expect(res.order.length).toBeGreaterThanOrEqual(n);
  expect(res.order.slice(0, n)).toEqual(Array.from({ length: n }, (_, k) => first + k));
  expect(res.badEntry).toEqual([]);
  expect(res.worstMismatchMs).toBeLessThanOrEqual(100);
}

function expectSmoothNeedle(res: Result) {
  expect(res.worstBack).toBeLessThanOrEqual(BACK_TOL_MS);
  expect(res.worstAhead).toBeLessThanOrEqual(AHEAD_SLACK_MS);
}

describe("#305/#300 the hand-over around a title card", () => {
  before(async () => {
    await reachAppRoute();
    project = await seed();
    if (!project) throw new Error("C:\\clips needs >= 5 clips of >= 8 s to run this spec");
    trackTestProject(project.id);
    await seedRenderPrefs(project.id, {
      transition: transitionOf("none"),
      cards: [
        { id: CARD_A, text: "OPENING", subtitle: "", color: "#1a1a2e", animation: "none", beforeClipId: project.cuts[0] },
        { id: CARD_B, text: "MID ROLL", subtitle: "", color: "#2e1a1a", animation: "none", beforeClipId: project.cuts[3] },
      ],
      sound: { mood: "custom", customPath: project.musicPath, volume: "balanced", musicFadeOut: "none", musicLoop: true },
    });
    await browser.execute(async (pid: string) => {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: Inv } }).__TAURI_INTERNALS__;
      try { await invoke("generate_proxies_cmd", { projectId: pid, lowPriority: false }); } catch { /* non-fatal */ }
    }, project.id);
    // play from proxies, as a real project does
    await browser.waitUntil(async () => (await browser.execute(async (pid: string) => {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: Inv } }).__TAURI_INTERNALS__;
      const d = (await invoke("get_project", { projectId: pid })) as { clips: Array<{ include: number; proxy_path: string | null }> };
      return d.clips.filter((c) => c.include === 1).every((c) => !!c.proxy_path);
    }, project!.id)) as boolean, { timeout: 180_000, interval: 3000, timeoutMsg: "proxies never became ready" });
  });

  for (const screen of ["sound", "trimmer"] as Screen[]) {
    describe(screen === "sound" ? "Sound Master" : "Trim Film", () => {
      beforeEach(async () => {
        await openScreen(screen);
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
        try {
          if (await browser.execute(() => Array.from(document.querySelectorAll("video")).some((v) => !v.paused))) await playPause(screen);
        } catch { /* ignore */ }
      });

      it("first play from the top: the opening card hands over to clip 1 then clip 2", async () => {
        const starts = await clipStarts();
        // A fresh mount sits at film-time 0, before the opening card: this is the real from-the-top
        // path, not the parked-card one.
        await browser.pause(300);
        const before = (await readRec()).filter(isRow);
        expect(before[before.length - 1].film).toBeLessThan(250);
        expect(before[before.length - 1].card).toBe(false);
        await mark("go");
        await playPause(screen);
        await browser.pause(9000);
        const rows = fromFirstCard(rowsAfter(await readRec(), "go"));
        trace(`${screen} from-top`, rows);
        const res = analyse(rows, starts);
        expectInOrder(`${screen} from-top`, res, 0, 3);
        expectSmoothNeedle(res);
        const shownMs = cardShownMs(rows);
        console.log(`[card-seam] ${screen} opening card shown for ${shownMs.toFixed(0)}ms (set ${CARD_MS})`);
        expect(Math.abs(shownMs - CARD_MS)).toBeLessThanOrEqual(200);
      });

      for (const warm of [2200, 4600, 8200]) {
        it(`click onto the opening card after ${warm} ms of play: clips in order, needle steady`, async () => {
          const starts = await clipStarts();
          await playPause(screen);
          await browser.pause(3000 + warm); // past the opening card, then `warm` into the clips
          await clickCard(CARD_A, 0.5, "go");
          await browser.pause(9000);
          const rows = fromFirstCard(rowsAfter(await readRec(), "go")); // the click itself jumps back
          trace(`${screen} card-click ${warm}`, rows);
          const res = analyse(rows, starts);
          // the old clip may show for a moment behind the card overlay: judge from the first card row
          const fromCard = rows.slice(Math.max(0, rows.findIndex((r) => r.card)));
          const after = analyse(fromCard, starts);
          expectInOrder(`${screen} card-click ${warm}`, after, 0, 3);
          console.log(`[card-seam] ${screen} card-click ${warm}: card shown ${cardShownMs(rows).toFixed(0)}ms (half of ${CARD_MS})`);
          expect(Math.abs(cardShownMs(rows) - CARD_MS / 2)).toBeLessThanOrEqual(250);
          expectSmoothNeedle(res);
        });
      }

      it("pause as the opening card ends, resume: still clip 1 then clip 2", async () => {
        const starts = await clipStarts();
        await playPause(screen);
        await browser.pause(3000 + 8200); // leave both <video> elements holding later clips
        await clickCard(CARD_A, 0.5, "go");
        await pauseAsCardEnds(screen, screen === "trimmer" ? 400 : 0);
        await browser.pause(1500);
        await playPause(screen);
        await browser.pause(7000);
        const rec = await readRec();
        const rows = rowsAfter(rec, "paused");
        trace(`${screen} pause-at-card-end`, rows);
        const res = analyse(rows, starts);
        expectInOrder(`${screen} pause-at-card-end`, res, 0, 3);
        expectSmoothNeedle(res);
      });

      it("click at the very end of the opening card: the card waits for clip 1, no stale picture", async () => {
        const starts = await clipStarts();
        await playPause(screen);
        await browser.pause(3000 + 8200);
        await clickCard(CARD_A, 0.98, "go");
        await browser.pause(8000);
        const rows = fromFirstCard(rowsAfter(await readRec(), "go"));
        trace(`${screen} card-end click`, rows);
        const res = analyse(rows.slice(Math.max(0, rows.findIndex((r) => r.card))), starts);
        expectInOrder(`${screen} card-end click`, res, 0, 3);
        expectSmoothNeedle(analyse(rows, starts));
      });

      /** Play into the clips, then click half way through the opening card with loading held back. */
      async function clickCardWithSlowLoad(slowMs: number) {
        await playPause(screen);
        await browser.pause(3000 + 8200);
        await clickCard(CARD_A, 0.5, "go");
        await fakeSlowLoad(slowMs);
      }

      it("slow next clip: the card, needle and music wait for it, then clips in order", async () => {
        await clickCardWithSlowLoad(2700); // card has 1.5 s left, so about 1.2 s of waiting
        await browser.pause(7000);
        const rows = fromFirstCard(rowsAfter(await readRec(), "go"));
        const t0 = rows[0].t;
        const waiting = rows.filter((r) => r.t > t0 + 1800 && r.t < t0 + 2500);
        console.log(`[card-seam] ${screen} slow: card shown ${cardShownMs(rows).toFixed(0)}ms, needle while waiting ${waiting[0].film} -> ${waiting[waiting.length - 1].film}`);
        expect(cardShownMs(rows)).toBeGreaterThan(2300);
        expect(cardShownMs(rows)).toBeLessThan(3200);
        expect(Math.abs(waiting[waiting.length - 1].film - waiting[0].film)).toBeLessThanOrEqual(BACK_TOL_MS);
        for (const r of waiting) expect(r.card).toBe(true);
        if (screen === "sound") for (const r of waiting) expect(r.audioPaused).toBe(true);
        const res = analyse(rows, await clipStarts());
        expectInOrder(`${screen} slow`, res, 0, 2);
        expectSmoothNeedle(res);
      });

      it("next clip never ready: the card ends after about 2 s and the old clip is never shown", async () => {
        await clickCardWithSlowLoad(6000);
        await browser.pause(8000);
        const rows = fromFirstCard(rowsAfter(await readRec(), "go"));
        const gone = rows.find((r) => !r.card)!;
        const old = rows.filter((r) => !r.card && r.clip !== "-" && r.t < gone.t + 1500 && r.clip !== project!.cuts[0]);
        console.log(`[card-seam] ${screen} never-ready: card shown ${cardShownMs(rows).toFixed(0)}ms, other-clip rows after it = ${old.length}`);
        expect(cardShownMs(rows)).toBeGreaterThan(3200);
        expect(cardShownMs(rows)).toBeLessThan(3900);
        expect(old.length).toBe(0);
      });

      it("pause during the wait: stays paused past the limit, resume continues with clip 1", async () => {
        await clickCardWithSlowLoad(6000);
        await browser.pause(2000); // the card ended at 1.5 s: now waiting
        const atPause = await browser.execute(() => !!document.querySelector('[data-testid="film-card-hold"], [data-testid="trim-card-hold"]'));
        expect(atPause).toBe(true);
        await playPause(screen);
        await mark("paused");
        await browser.pause(4600); // past the 2 s limit and past the slow load
        const still = rowsAfter(await readRec(), "paused").slice(5);
        console.log(`[card-seam] ${screen} pause-in-wait: card=${still[still.length - 1].card} needle ${still[0].film} -> ${still[still.length - 1].film}`);
        for (const r of still) { expect(r.card).toBe(true); if (r.audioPaused !== null) expect(r.audioPaused).toBe(true); }
        expect(Math.abs(still[still.length - 1].film - still[0].film)).toBeLessThanOrEqual(BACK_TOL_MS);
        await mark("resume");
        await playPause(screen);
        await browser.pause(6000);
        const rows = rowsAfter(await readRec(), "resume");
        trace(`${screen} pause-in-wait resumed`, rows);
        expect(cardShownMs(rows)).toBeLessThan(800); // not the whole card again
        const res = analyse(rows, await clipStarts());
        expectInOrder(`${screen} pause-in-wait resumed`, res, 0, 2);
        expectSmoothNeedle(res);
      });

      if (screen === "trimmer") {
        it("parked on the card, play then pause during the wait: resume does not replay the card", async () => {
          await clickCard(CARD_A, 0.5); // paused: a manual park
          await browser.pause(1500);
          await fakeSlowLoad(1800);
          await playPause(screen); // skips the card, waits for clip 1
          await browser.pause(500);
          await playPause(screen); // pause
          await browser.pause(300);
          await mark("resume");
          await playPause(screen);
          await browser.pause(5000);
          const rows = rowsAfter(await readRec(), "resume");
          console.log(`[card-seam] trimmer park-wait: card still up ${cardShownMs(rows).toFixed(0)}ms after resume`);
          expect(cardShownMs(rows)).toBeLessThan(1500);
          const res = analyse(rows, await clipStarts());
          expectInOrder("trimmer park-wait", res, 0, 1);
          // Play on a parked card skips the rest of it (B-lite), so the needle steps forward
          // over that once. Never backwards; smooth again once the card has gone.
          expect(res.worstBack).toBeLessThanOrEqual(BACK_TOL_MS);
          const after = rows.slice(rows.reduce((last, r, i) => (r.card ? i : last), -1) + 1);
          expect(after.length).toBeGreaterThan(20);
          expectSmoothNeedle(analyse(after, await clipStarts()));
        });
      }

      // The WebView sometimes raises a decode error mid-clip; the app then loads the clip again.
      // Raised on demand here, on a chosen element, with an optional click in the same turn (while
      // the reload is certainly still pending).
      async function failVideo(which: "onScreen" | "hidden", label: string, then?: { button: string } | { seekAheadMs: number }) {
        return (await browser.execute((w: string, mk: string, t: { button?: string; seekAheadMs?: number } | null) => {
          const v = Array.from(document.querySelectorAll("video"))
            .find((x) => x.src && (x.style.opacity === "1") === (w === "onScreen")) as HTMLVideoElement;
          const media = v.currentTime * 1000;
          const head = document.querySelector('[data-testid="filmstrip-playhead"]') as HTMLElement;
          const film = Number(head.getAttribute("data-film-ms"));
          (window as unknown as { __rec: unknown[] }).__rec.push({ mark: mk, t: performance.now() });
          v.dispatchEvent(new Event("error"));
          if (t?.button) (document.querySelector(`[data-testid="${t.button}"]`) as HTMLElement).click();
          if (t?.seekAheadMs) {
            const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
            const tr = track.getBoundingClientRect();
            const hr = head.getBoundingClientRect();
            const pxPerMs = (hr.left - tr.left + track.scrollLeft) / film;
            track.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: Math.round(hr.left + pxPerMs * t.seekAheadMs), clientY: Math.round(tr.top + tr.height * 0.7) }));
          }
          return { media, film };
        }, which, label, then ?? null)) as { media: number; film: number };
      }

      async function playInto(clipIdx: number, ms: number) {
        const starts = await clipStarts();
        await playPause(screen);
        await browser.waitUntil(async () => (await browser.execute(() =>
          Number(document.querySelector('[data-testid="filmstrip-playhead"]')?.getAttribute("data-film-ms")))) >= starts[clipIdx] + ms,
          { timeout: 20_000, interval: 50 });
      }

      const worstBackOf = async (label: string) => analyse(rowsAfter(await readRec(), label), await clipStarts()).worstBack;
      const playingClip1 = (rows: Row[]) => rows.find((r) => r.clip === project!.cuts[1] && !r.paused && r.mediaMs > 0);
      const toggle = () => ({ button: screen === "sound" ? "master-playpause" : "trim-playpause" });

      it("the preview video fails mid-clip: it carries on from there, the needle never steps back", async () => {
        await playInto(1, 1500);
        const at = await failVideo("onScreen", "fail");
        await browser.pause(5000);
        const rows = rowsAfter(await readRec(), "fail");
        const res = analyse(rows, await clipStarts());
        const resumed = playingClip1(rows);
        console.log(`[card-seam] ${screen} video-error: at=${at.media.toFixed(0)}ms resumed=${resumed?.mediaMs}ms order=${res.order.join(",")} worstBack=${res.worstBack.toFixed(0)}ms`);
        expect(resumed!.mediaMs).toBeGreaterThanOrEqual(at.media - 200);
        expect(res.order.slice(0, 2)).toEqual([1, 2]);
        expect(res.worstBack).toBeLessThanOrEqual(BACK_TOL_MS);
      });

      it("video fails, pause while it reloads: stays paused, resume carries on", async () => {
        await playInto(1, 1000);
        const at = await failVideo("onScreen", "fail", toggle());
        await browser.pause(2000);
        const still = rowsAfter(await readRec(), "fail").slice(10);
        const playing = await browser.execute(() => Array.from(document.querySelectorAll("video")).filter((v) => !v.paused).length);
        console.log(`[card-seam] ${screen} error-pause: playing videos=${playing} needle ${still[0].film} -> ${still[still.length - 1].film}`);
        expect(playing).toBe(0);
        expect(Math.abs(still[still.length - 1].film - still[0].film)).toBeLessThanOrEqual(BACK_TOL_MS);
        await mark("resume");
        await playPause(screen);
        await browser.pause(3000);
        const rows = rowsAfter(await readRec(), "resume");
        expect(playingClip1(rows)!.mediaMs).toBeGreaterThanOrEqual(at.media - 200);
        expect(await worstBackOf("fail")).toBeLessThanOrEqual(BACK_TOL_MS);
      });

      it("video fails, seek ahead in the same clip while it reloads: the click wins", async () => {
        await playInto(1, 500);
        const at = await failVideo("onScreen", "fail", { seekAheadMs: 1500 });
        await browser.pause(3000);
        const rows = rowsAfter(await readRec(), "fail");
        const first = playingClip1(rows)!;
        console.log(`[card-seam] ${screen} error-seek: media at=${at.media.toFixed(0)} first shown=${first.mediaMs} worstBack=${(await worstBackOf("fail")).toFixed(0)}ms`);
        expect(first.mediaMs).toBeGreaterThanOrEqual(at.media + 1200);
        expect(await worstBackOf("fail")).toBeLessThanOrEqual(BACK_TOL_MS);
      });

      it("the same failed video reports its error again while reloading: nothing else happens", async () => {
        await playInto(1, 800);
        // the app is known to get more than one error event for one failure
        const at = (await browser.execute(() => {
          const v = Array.from(document.querySelectorAll("video")).find((x) => x.src && x.style.opacity === "1") as HTMLVideoElement;
          const src = v.src;
          (window as unknown as { __rec: unknown[] }).__rec.push({ mark: "fail", t: performance.now() });
          v.dispatchEvent(new Event("error"));
          v.dispatchEvent(new Event("error"));
          return { media: v.currentTime * 1000, untouched: v.src === src };
        })) as { media: number; untouched: boolean };
        await browser.pause(6000); // long enough to reach the next clip after a slow reload
        const rows = rowsAfter(await readRec(), "fail");
        const res = analyse(rows, await clipStarts());
        console.log(`[card-seam] ${screen} error-repeat: failed element untouched=${at.untouched} resumed=${playingClip1(rows)?.mediaMs} order=${res.order.join(",")} worstBack=${res.worstBack.toFixed(0)}ms`);
        expect(at.untouched).toBe(true);
        expect(playingClip1(rows)!.mediaMs).toBeGreaterThanOrEqual(at.media - 200);
        expect(res.order.slice(0, 2)).toEqual([1, 2]);
        expect(res.worstBack).toBeLessThanOrEqual(BACK_TOL_MS);
      });

      it("video fails twice: the second reload uses the source file and still carries on", async () => {
        await playInto(1, 300);
        await failVideo("onScreen", "fail");
        // the second failure must hit the reloaded clip, so wait until it is playing again
        await browser.pause(200);
        await browser.waitUntil(async () => !!playingClip1(rowsAfter(await readRec(), "fail")), { timeout: 10_000, interval: 100 });
        await browser.pause(300);
        const at = await failVideo("onScreen", "fail2");
        await browser.pause(700); // before the clip ends and its element is reused
        const source = await browser.execute((id: string) => Array.from(document.querySelectorAll("video"))
          .some((v) => v.dataset.clipId === id && v.dataset.usingSource === "1"), project!.cuts[1]);
        await browser.pause(5000); // the source file is larger: its load took 1.6 s in one run
        const rows = rowsAfter(await readRec(), "fail2");
        const resumed = playingClip1(rows);
        console.log(`[card-seam] ${screen} error-twice: source=${source} at=${at.media.toFixed(0)} resumed=${resumed?.mediaMs}`);
        const pictures = await browser.execute(() => Array.from(document.querySelectorAll("video")).filter((v) => v.dataset.clipId)
          .map((v) => `source=${v.dataset.usingSource} shown=${v.style.opacity} paused=${v.paused} t=${v.currentTime.toFixed(2)} picture=${v.videoWidth}x${v.videoHeight}`).join(" | "));
        console.log(`[card-seam] ${screen} error-twice elements: ${pictures}`);
        expect(source).toBe(true);
        expect(resumed!.mediaMs).toBeGreaterThanOrEqual(at.media - 200);
        expect(await worstBackOf("fail")).toBeLessThanOrEqual(BACK_TOL_MS);
      });

      it("the hidden, preloaded video fails: the next clip still starts at its own start", async () => {
        await playInto(1, 800);
        await failVideo("hidden", "fail");
        await browser.pause(4500);
        const res = analyse(rowsAfter(await readRec(), "fail"), await clipStarts());
        console.log(`[card-seam] ${screen} preload-error: order=${res.order.join(",")} badEntry=[${res.badEntry.join("; ")}]`);
        expect(res.order.slice(0, 2)).toEqual([1, 2]);
        // clip 1 is already running when the recording starts; every later clip must start at its start
        expect(res.badEntry.filter((b) => !b.startsWith("c1 "))).toEqual([]);
        expect(res.worstBack).toBeLessThanOrEqual(BACK_TOL_MS);
      });

      // Element state cannot show a flash of the previous picture; the drawn frames can.
      // `plant` puts one there on purpose, to prove the check sees it.
      for (const plant of [true, false]) {
        it(`drawn frames around a card: the previous picture never comes back${plant ? " (control: a planted flash is caught)" : ""}`, async () => {
          const starts = await clipStarts();
          let flashes = 0;
          let checked = 0;
          for (let run = 0; run < (plant ? 1 : 3); run++) {
            if (run > 0) await openScreen(screen);
            await playPause(screen);
            await browser.waitUntil(async () => (await browser.execute(() =>
              Number(document.querySelector('[data-testid="filmstrip-playhead"]')?.getAttribute("data-film-ms")))) >= starts[2] + 1000,
              { timeout: 20_000, interval: 50 });
            // one continuous recording: the old picture is what was drawn right up to the click
            const cast = await startScreencast();
            await browser.pause(600);
            const atClick = cast.count();
            await clickCard(CARD_A, 0.5, "", plant);
            await browser.pause(3500);
            const sigs = await frameSignatures(await cast.stop());
            const old = sigs.slice(0, atClick).filter((x) => !isFlat(x));
            expect(old.length).toBeGreaterThan(3);
            const firstCard = sigs.findIndex((x, k) => k >= atClick && isFlat(x));
            expect(firstCard).toBeGreaterThanOrEqual(0);
            const pictures = sigs.slice(firstCard).filter((x) => !isFlat(x));
            const nearest = pictures.map((x) => Math.min(...old.map((o) => distance(x, o))));
            checked += pictures.length;
            flashes += nearest.filter((d) => d < FLASH_DIST).length;
            console.log(`[card-seam] ${screen} frames: drawn=${sigs.length} pictures after card=${pictures.length} closest to old=${Math.min(...nearest).toFixed(1)}`);
          }
          console.log(`[card-seam] ${screen} frames${plant ? " planted" : ""}: checked=${checked} old-picture frames=${flashes}`);
          expect(checked).toBeGreaterThan(plant ? 5 : 20);
          if (plant) expect(flashes).toBeGreaterThan(0);
          else expect(flashes).toBe(0);
        });
      }

      it("with a crossfade, a click onto the opening card still shows clips in order", async () => {
        await seedRenderPrefs(project!.id, { transition: transitionOf("crossfade") });
        try {
          await openScreen(screen);
          await startRecorder();
          const starts = await clipStarts();
          await playPause(screen);
          await browser.pause(8000);
          await clickCard(CARD_A, 0.5, "go");
          await browser.pause(8000);
          const rows = fromFirstCard(rowsAfter(await readRec(), "go"));
          trace(`${screen} crossfade`, rows);
          const res = analyse(rows.slice(Math.max(0, rows.findIndex((r) => r.card))), starts);
          console.log(`[card-seam] ${screen} crossfade: order=${res.order.join(",")} worstBack=${analyse(rows, starts).worstBack.toFixed(0)}ms`);
          expect(res.order.slice(0, 3)).toEqual([0, 1, 2]);
          expectSmoothNeedle(analyse(rows, starts));
        } finally {
          await seedRenderPrefs(project!.id, { transition: transitionOf("none") });
        }
      });

      it("click onto the mid-roll card during playback: needle stays at the click, clip 4 follows", async () => {
        const starts = await clipStarts();
        await playPause(screen);
        await browser.pause(4500);
        await clickCard(CARD_B, 0.5, "go");
        await browser.pause(7000);
        const rows = fromFirstCard(rowsAfter(await readRec(), "go"));
        trace(`${screen} mid-card`, rows);
        const res = analyse(rows, starts);
        const after = analyse(rows.slice(Math.max(0, rows.findIndex((r) => r.card))), starts);
        expectInOrder(`${screen} mid-card`, after, 3, 2);
        expectSmoothNeedle(res);
      });
    });
  }
});
