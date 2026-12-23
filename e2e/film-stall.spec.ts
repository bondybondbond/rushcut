/**
 * #197 -- the needle must not stand still at clip / card boundaries during natural playback.
 *
 * Scenario (same seed as film-mode.spec.ts): clip A --crossfade--> clip B --> [mid-roll card]
 * --> clip C, each clip cut to 4 s. With a crossfade the ruler gives every item one overlap
 * (1.5 s) less than its played length; before the #197 fix the needle was parked for that 1.5 s
 * at every cut and at the end of the card.
 *
 * Measures the LONGEST interval in which `data-film-ms` did not advance while playing (the
 * trailing plateau after the film ends is excluded), plus how long the run took from first
 * movement to the end, and compares it to the film length on the ruler.
 *
 * Run: pnpm test:e2e:qa:stall
 */
import { trackTestProject } from "./helpers/testProjects";
import { seedRenderPrefs } from "./helpers/renderPrefs";

// #197: the stall being fixed was 1.8-2.0 s (the transition overlap parked the needle). What is
// left is the video decoder starting the next clip. On Sound Master the FIRST cut of a run waits for
// a confirmed frame of a clip whose preload only started when the current clip appeared: 65-280 ms
// with 4 s clips, up to ~700 ms with 2.5 s clips (less lead time) or a cold decoder; the pre-fix code
// showed 0.5-0.7 s there even with no transition. Trimmer starts the fade at once (56-150 ms).
// 900 ms keeps any return of the old 1.8-2.0 s standstill failing, with room for that cold start;
// WebDriver sampling adds ~50-100 ms. Pre-warming the decoder is NOT done here (engine change).
const STALL_MAX_MS = 900;
// Every cut AFTER the first is ordinary playback (the next clip had a full clip of lead time to
// preload): held to the ~150 ms target plus ~100-200 ms of WebDriver sampling noise.
const LATER_CUT_MAX_MS = 350;
// Needle movement smaller than this between two samples counts as "standing still".
const MOVE_EPS_MS = 4;
// Played wall-clock time may differ from the film length on the ruler by at most this.
const RUN_VS_FILM_MAX_MS = 1200; // up to ~3 cold gate waits in the 2.5 s film (pre-fix: +4.8 s)

interface Sample { t: number; filmMs: number }

async function reachAppRoute() {
  await browser.waitUntil(
    async () => {
      try { return /\/(upload|library|editor|trimmer|arrange|sound)\b/.test(await browser.getUrl()); } catch { return false; }
    },
    { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" },
  );
  await browser.pause(400);
}

async function seedProject(transition: "crossfade" | "dip_to_black" | "none", cutMs = 4000): Promise<string | null> {
  const projectId = await browser.execute(async (name: string) => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const metas = (await invoke("scan_folder", { folderPath: "C:\\clips\\samples" })) as Array<Record<string, unknown>>;
    if (!metas || metas.length < 3) return null;
    const clips = metas.slice(0, 3).map((m) => ({
      filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
      width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null,
    }));
    return (await invoke("create_project", { name, clips })) as string;
  }, `Stall E2E ${transition} ${cutMs}`);
  if (!projectId) return null;

  const cutIds = await browser.execute(async (id: string, outMs: number) => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const data = (await invoke("get_project", { projectId: id })) as { clips: Array<{ id: string; include: number; sort_order: number }> };
    const sources = data.clips.filter((c) => c.include === 0).sort((a, b) => a.sort_order - b.sort_order);
    const ids: string[] = [];
    for (const src of sources.slice(0, 3)) {
      const cut = (await invoke("add_clip_cut_cmd", { projectId: id, sourceClipId: src.id, inMs: 0, outMs })) as { id: string };
      ids.push(cut.id);
    }
    // stable order (see e2e.md: tied sort_order after add_clip_cut_cmd)
    await invoke("reorder_clips_cmd", { clipIds: ids });
    return ids;
  }, projectId, cutMs);

  await seedRenderPrefs(projectId, {
    transition: { between: transition, opening: "none", closing: "none", shuffleBetween: false },
    cards: [{ id: "e2e-mid-card", text: "MID ROLL", subtitle: "", color: "#1a1a2e", animation: "none", beforeClipId: cutIds[2] ?? null }],
    sound: { mood: "none", volume: "balanced", musicFadeOut: "2s", musicLoop: false },
  });
  // Warm proxies (best effort) so clip playback is steady.
  await browser.execute(async (id: string) => {
    try {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
      await invoke("generate_proxies_cmd", { projectId: id, lowPriority: false });
    } catch { /* non-fatal */ }
  }, projectId);
  await browser.pause(3000);
  return projectId;
}

async function gotoRoute(projectId: string, route: "trimmer" | "sound") {
  await browser.execute((id: string, r: string) => {
    window.history.pushState({}, "", `/${r}/${id}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  }, projectId, route);
  await browser.waitUntil(async () => (await browser.getUrl()).includes(`/${route}/`), { timeout: 10_000, interval: 200 });
  await browser.pause(1200);
}

/** Sample the needle until it has stopped for 2.5 s after moving, or `maxMs` elapses. */
async function sampleUntilEnd(maxMs: number): Promise<Sample[]> {
  const out: Sample[] = [];
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    const s = await browser.execute(() => {
      const raw = document.querySelector('[data-testid="filmstrip-playhead"]')?.getAttribute("data-film-ms");
      return { t: performance.now(), filmMs: raw == null ? NaN : Number(raw) };
    });
    if (!Number.isNaN(s.filmMs)) out.push(s);
    await browser.pause(30);
  }
  return out;
}

/**
 * Needle standstill episodes between steady state and the film's end, split into the FIRST cut
 * (cold: the next clip was only just preloaded / the decoder is cold) and every LATER cut (ordinary
 * playback). `firstCutFilmMs` = where the first clip ends on the ruler.
 */
function analyse(label: string, s: Sample[], firstCutFilmMs: number) {
  // Measure from steady state: the first ~1 s is clip load + the clock's initial re-sync to the
  // video, which has nothing to do with boundaries.
  const first = s.findIndex((x) => x.filmMs >= 1200);
  expect(first).toBeGreaterThan(0);
  // drop the trailing plateau after the film ended
  let last = s.length - 1;
  while (last > first && Math.abs(s[last].filmMs - s[last - 1].filmMs) <= MOVE_EPS_MS) last--;
  // standstill episodes (>= 100 ms): start position + duration
  const episodes: Array<{ at: number; ms: number }> = [];
  let stillSince = s[first].t, stillAt = s[first].filmMs, ref = s[first].filmMs;
  const close = (endT: number) => { const d = endT - stillSince; if (d >= 100) episodes.push({ at: stillAt, ms: d }); };
  for (let i = first + 1; i <= last; i++) {
    if (Math.abs(s[i].filmMs - ref) > MOVE_EPS_MS) { close(s[i].t); ref = s[i].filmMs; stillSince = s[i].t; stillAt = s[i].filmMs; }
  }
  close(s[last].t);
  const isFirstCut = (e: { at: number }) => Math.abs(e.at - firstCutFilmMs) <= 300;
  const firstCutStill = Math.max(0, ...episodes.filter(isFirstCut).map((e) => e.ms));
  const laterStill = Math.max(0, ...episodes.filter((e) => !isFirstCut(e)).map((e) => e.ms));
  const laterAt = episodes.filter((e) => !isFirstCut(e)).sort((x, y) => y.ms - x.ms)[0]?.at ?? 0;
  const runMs = s[last].t - s[first].t;
  const filmSpan = s[last].filmMs - s[first].filmMs;
  console.log(
    `[film-stall] ${label}: firstCutStill=${firstCutStill.toFixed(0)}ms laterStill=${laterStill.toFixed(0)}ms (at film=${laterAt.toFixed(0)}) ` +
      `run=${runMs.toFixed(0)}ms filmSpan=${filmSpan.toFixed(0)}ms gap=${(runMs - filmSpan).toFixed(0)}ms samples=${s.length}`,
  );
  return { firstCutStill, laterStill, runMs, filmSpan };
}

// "short" = 2.5 s cuts: the crossfade clamps to half the shortest clip (1.25 s), so every clip is
// only 2 x the overlap long -- the case where the next clip's preload has the least lead time.
const VARIANTS = [
  { transition: "crossfade", cutMs: 4000, label: "crossfade" },
  { transition: "dip_to_black", cutMs: 4000, label: "dip_to_black" },
  { transition: "none", cutMs: 4000, label: "none" },
  { transition: "crossfade", cutMs: 2500, label: "crossfade-short" },
] as const;

for (const { transition, cutMs, label } of VARIANTS) {
  // Where clip 0 ends on the ruler: its cut length minus the transition overlap (clamped to half a clip).
  const firstCutFilmMs = transition === "none" ? cutMs : cutMs - Math.min(1500, cutMs / 2);
  describe(`#197 needle stalls at clip/card boundaries (${label})`, () => {
    let projectId: string | null = null;

    before(async () => {
      await reachAppRoute();
      projectId = await seedProject(transition, cutMs);
      trackTestProject(projectId);
      if (!projectId) throw new Error("C:\\clips\\samples needs >=3 video files to run this spec");
    });

    it(`Trimmer film mode: ordinary cuts <= ${LATER_CUT_MAX_MS}ms, first cut <= ${STALL_MAX_MS}ms, run length matches the film`, async () => {
      // Genuine remount (same-route pushState inherits the previous test's live state).
      await gotoRoute(projectId!, "sound");
      await gotoRoute(projectId!, "trimmer");
      const filmBtn = await $('[data-testid="trim-viewmode-film"]');
      await filmBtn.waitForExist({ timeout: 15_000 });
      await filmBtn.click();
      await browser.pause(1500);
      await (await $('[data-testid="trim-playpause"]')).click();
      const r = analyse(`Trimmer/${label}`, await sampleUntilEnd(22_000), firstCutFilmMs);
      expect(r.firstCutStill).toBeLessThanOrEqual(STALL_MAX_MS);
      expect(r.laterStill).toBeLessThanOrEqual(LATER_CUT_MAX_MS);
      expect(Math.abs(r.runMs - r.filmSpan)).toBeLessThanOrEqual(RUN_VS_FILM_MAX_MS);
    });

    it(`Sound Master: ordinary cuts <= ${LATER_CUT_MAX_MS}ms, first cut <= ${STALL_MAX_MS}ms, run length matches the film`, async () => {
      await gotoRoute(projectId!, "trimmer");
      await gotoRoute(projectId!, "sound");
      const masterTab = await $('[data-testid="music-tab-mixer"]');
      await masterTab.waitForExist({ timeout: 10_000 });
      await masterTab.click();
      await browser.pause(800);
      const playBtn = await $('[data-testid="master-playpause"]');
      await playBtn.waitForExist({ timeout: 10_000 });
      await playBtn.click();
      const r = analyse(`Sound/${label}`, await sampleUntilEnd(22_000), firstCutFilmMs);
      if (process.env.STALL_TIMELINE) {
        const st = await browser.execute(() => ({
          card: !!document.body.textContent?.includes("MID ROLL"),
          errs: ((window as unknown as { __errs?: string[] }).__errs ?? []).slice(0, 5),
        }));
        console.log(`[film-stall] state after run: ${JSON.stringify(st)}`);
      }
      expect(r.firstCutStill).toBeLessThanOrEqual(STALL_MAX_MS);
      expect(r.laterStill).toBeLessThanOrEqual(LATER_CUT_MAX_MS);
      expect(Math.abs(r.runMs - r.filmSpan)).toBeLessThanOrEqual(RUN_VS_FILM_MAX_MS);
    });

    if (transition === "crossfade") {
      // Reviewer finding (#197): pausing in the middle of a crossfade must stop EVERYTHING -- both
      // slots paused, the surviving clip fully visible, at audible volume, no stray stacking.
      for (const where of ["trimmer", "sound"] as const) {
        it(`${where}: pausing mid-crossfade leaves one visible, audible, paused clip`, async () => {
          if (where === "trimmer") {
            await gotoRoute(projectId!, "sound");
            await gotoRoute(projectId!, "trimmer");
            const filmBtn = await $('[data-testid="trim-viewmode-film"]');
            await filmBtn.waitForExist({ timeout: 15_000 });
            await filmBtn.click();
            await browser.pause(1500);
            await (await $('[data-testid="trim-playpause"]')).click();
          } else {
            await gotoRoute(projectId!, "trimmer");
            await gotoRoute(projectId!, "sound");
            const masterTab = await $('[data-testid="music-tab-mixer"]');
            await masterTab.waitForExist({ timeout: 10_000 });
            await masterTab.click();
            await browser.pause(800);
            await (await $('[data-testid="master-playpause"]')).click();
          }
          // Prove a fade is really running (incoming slot stacked on top via z-index) right before pausing.
          const fadeProbe = () => browser.execute((w: string) => {
            const vids = Array.from(document.querySelectorAll(w === "trimmer" ? '[data-testid^="trim-film-video-"]' : "video")) as HTMLVideoElement[];
            const film = w === "trimmer" ? vids : vids.filter((v) => v.dataset.clipId);
            return { stacked: film.some((v) => v.style.zIndex === "2"), playing: film.filter((v) => !v.paused).length };
          }, where);
          await browser.waitUntil(async () => { const f = await fadeProbe(); return f.stacked && f.playing === 2; },
            { timeout: 20_000, interval: 30, timeoutMsg: "no running crossfade (two playing slots, one stacked) to pause in" });
          await (await $(where === "trimmer" ? '[data-testid="trim-playpause"]' : '[data-testid="master-playpause"]')).click();
          await browser.pause(400);
          const st = await browser.execute((w: string) => {
            const vids = Array.from(document.querySelectorAll(w === "trimmer" ? '[data-testid^="trim-film-video-"]' : "video")) as HTMLVideoElement[];
            const film = w === "trimmer" ? vids : vids.filter((v) => v.dataset.clipId);
            return film.map((v) => ({ paused: v.paused, opacity: Number(v.style.opacity || "1"), z: v.style.zIndex, vol: v.volume }));
          }, where);
          console.log(`[film-stall] pause-mid-fade ${where}: ${JSON.stringify(st)}`);
          expect(st.length).toBeGreaterThanOrEqual(2);
          expect(st.every((v) => v.paused)).toBe(true);
          expect(st.every((v) => v.z === "")).toBe(true);
          // exactly one slot visible (opacity 1) and it is audible
          const visible = st.filter((v) => v.opacity > 0.99);
          expect(visible.length).toBe(1);
          expect(visible[0].vol).toBeGreaterThan(0.15);
        });
      }
    }
  });
}
