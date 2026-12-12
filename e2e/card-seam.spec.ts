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

type Screen = "sound" | "trimmer";
type Row = { t: number; film: number; clip: string; mediaMs: number; paused: boolean; card: boolean; audioPaused: boolean | null };
type Mark = { mark: string; t: number };
type Rec = Row | Mark;
type Inv = (c: string, a?: unknown) => Promise<unknown>;

const BACK_TOL_MS = 40;
const AHEAD_SLACK_MS = 250;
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
    const w = window as unknown as { __rec?: unknown[]; __recI?: number };
    if (w.__recI) clearInterval(w.__recI);
    w.__rec = [];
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
async function clickCard(cardId: string, frac: number, label = "") {
  await browser.execute((id: string, f: number, mk: string) => {
    const track = document.querySelector('[data-testid="sticky-filmstrip"] > div') as HTMLElement;
    const card = document.querySelector(`[data-testid="filmstrip-card-${id}"]`) as HTMLElement;
    const tr = track.getBoundingClientRect();
    let cr = card.getBoundingClientRect();
    if (cr.left < tr.left || cr.right > tr.right) {
      track.scrollLeft += cr.left - tr.left - tr.width / 2 + cr.width / 2;
      cr = card.getBoundingClientRect();
    }
    track.dispatchEvent(new MouseEvent("click", {
      bubbles: true, clientX: Math.round(cr.left + cr.width * f), clientY: Math.round(tr.top + tr.height * 0.7),
    }));
    if (mk) (window as unknown as { __rec: unknown[] }).__rec.push({ mark: mk, t: performance.now() });
  }, cardId, frac, label);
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
      afterEach(async () => {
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
