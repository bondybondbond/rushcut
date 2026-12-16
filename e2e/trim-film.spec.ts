/**
 * Trim-film spec (#42 stage 2): trimming the selected cut from Trim's Film view.
 * Runs in the isolated QA app: pnpm test:e2e:qa:trimfilm
 * Requires C:\clips\ to hold at least 3 clips of 9 s or more.
 *
 * Film: cut A, cut B (zoom + focal point + volume), cut C, each 5 s, no transition.
 * Drags use real WebDriver pointer actions on the trim bar handles.
 */
import { trackTestProject } from "./helpers/testProjects";
import { seedRenderPrefs, readRenderPref } from "./helpers/renderPrefs";

const FIELDS = ["in_ms", "out_ms", "zoom_mode", "focal_x", "focal_y", "include", "clip_volume", "sort_order"];
const TOL_MS = 200; // one handle pixel is ~30-60 ms on these clips; a seek lands within a frame or two

async function invokeCmd(cmd: string, args: Record<string, unknown>): Promise<any> {
  return browser.execute(async (c: string, a: Record<string, unknown>) => {
    const { invoke } = (window as any).__TAURI_INTERNALS__;
    return invoke(c, a);
  }, cmd, args);
}

async function rows(projectId: string): Promise<Record<string, any>> {
  const p: any = await invokeCmd("get_project", { projectId });
  const out: Record<string, any> = {};
  for (const c of p.clips) out[c.id] = c;
  return out;
}

const pick = (r: any) => Object.fromEntries(FIELDS.map((f) => [f, r[f]]));

async function filmMs(): Promise<number> {
  return Number(await (await $('[data-testid="filmstrip-playhead"]')).getAttribute("data-film-ms"));
}

async function filmVideos(): Promise<Array<{ id: string; paused: boolean; t: number; visible: boolean }>> {
  return browser.execute(() =>
    ["a", "b"].map((s) => {
      const v = document.querySelector(`[data-testid="trim-film-video-${s}"]`) as HTMLVideoElement;
      return { id: v.dataset.clipId ?? "", paused: v.paused, t: v.currentTime * 1000, visible: v.style.opacity !== "0" };
    }),
  );
}

/** Viewport x of a source time on the trim bar track, and the track's y. */
async function trackPoint(ms: number, durationMs: number): Promise<{ x: number; y: number }> {
  return browser.execute((m: number, d: number) => {
    const bar = document.querySelector('[data-testid="film-trim-panel"] [data-testid="trim-bar"]')!;
    const track = bar.querySelector(".relative.h-10") as HTMLElement;
    const r = track.getBoundingClientRect();
    // Past either end: aim just outside the track (still inside the window) so the clamp is exercised.
    const raw = r.left + (m / d) * r.width;
    const x = Math.min(Math.max(raw, r.left - 20, 1), r.right + 20, window.innerWidth - 2);
    return { x: Math.round(x), y: Math.round(r.top + r.height / 2) };
  }, ms, durationMs);
}

/** Press on a handle and move it to `toMs`. Leaves the button down unless `release`. */
async function dragHandle(side: "in" | "out", toMs: number, durationMs: number, release = true) {
  const handle = await $(`[data-testid="film-trim-panel"] [data-testid="trim-handle-${side}"]`);
  const to = await trackPoint(toMs, durationMs);
  const act = browser
    .action("pointer", { parameters: { pointerType: "mouse" } })
    .move({ origin: handle })
    .down()
    .move({ x: to.x, y: to.y, origin: "viewport", duration: 400 })
    .pause(150);
  if (release) {
    await act.up().perform();
  } else {
    await act.perform(true);
  }
}

describe("Trim a cut in Film view (#42)", () => {
  let projectId = "";
  let A = "", B = "", C = "";
  let dur = 0; // cut B's source length
  let soundBefore: string | null = null;
  let thumbBeforeTrim = "";

  before(async () => {
    await browser.waitUntil(async () => {
      try { return /\/(upload|library|trimmer|arrange|sound)\b/.test(await browser.getUrl()); } catch { return false; }
    }, { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" });
    await browser.pause(400);

    const id: string | null = await browser.execute(async () => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      const metas: any[] = await invoke("scan_folder", { folderPath: "C:\\clips" });
      const use = metas.filter((m) => m.duration_ms >= 9000).slice(0, 3);
      if (use.length < 3) return null;
      return invoke("create_project", { name: "Trim Film E2E", clips: use.map((m: any) => ({
        filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
        width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null })) });
    });
    trackTestProject(id);
    if (!id) throw new Error("need 3 clips of 9 s or more in C:\\clips");
    projectId = id;

    const ids: string[] = await browser.execute(async (pid: string) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      const p: any = await invoke("get_project", { projectId: pid });
      const src = p.clips.filter((c: any) => c.include === 0)
        .sort((x: any, y: any) => x.sort_order - y.sort_order || String(x.id).localeCompare(String(y.id)));
      const cuts: string[] = [];
      for (const s of src) cuts.push((await invoke("add_clip_cut_cmd", { projectId: pid, sourceClipId: s.id, inMs: 1000, outMs: 6000 })).id);
      // Stable order (e2e.md: tied sort_order after add_clip_cut_cmd).
      await invoke("reorder_clips_cmd", { clipIds: [...src.map((s: any) => s.id), ...cuts] });
      await invoke("update_clip_review_cmd", { clipId: cuts[1], inMs: 1000, outMs: 6000, focalX: 0.3, focalY: 0.7, zoomMode: "medium", include: 1 });
      await invoke("update_clip_volume_cmd", { clipId: cuts[1], clipVolume: 0.5 });
      try { await invoke("generate_proxies_cmd", { projectId: pid, lowPriority: false }); } catch { /* best effort */ }
      return cuts;
    }, projectId);
    [A, B, C] = ids;

    await seedRenderPrefs(projectId, {
      transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false },
      sound: { mood: "cinematic", volume: "balanced", musicFadeOut: "2s", musicLoop: true },
    });
    soundBefore = await readRenderPref(projectId, "sound");

    await browser.waitUntil(async () => {
      const r = await rows(projectId);
      return [A, B, C].every((c) => r[c].proxy_status === "done" && r[c].proxy_path);
    }, { timeout: 360_000, interval: 3000, timeoutMsg: "proxies never became ready" });
    dur = (await rows(projectId))[B].duration_ms;

    await browser.execute((pid: string) => {
      window.history.pushState({}, "", `/trimmer/${pid}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, projectId);
    const filmBtn = await $('[data-testid="trim-viewmode-film"]');
    await filmBtn.waitForExist({ timeout: 20_000 });
    await filmBtn.click();
    await browser.pause(2500);
  });

  it("clicking a cut pauses, moves the player to it and opens its trim bar", async () => {
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.pause(1200);
    const tiles = await $$('[data-testid="filmstrip-clip"]');
    await tiles[1].click();
    const panel = await $('[data-testid="film-trim-panel"]');
    await panel.waitForExist({ timeout: 5_000 });
    expect(await (await $('[data-testid="film-trim-label"]')).getText()).toContain("cut 2 of 3");
    await browser.pause(1500);
    const ms = await filmMs();
    expect(Math.abs(ms - 5000)).toBeLessThan(400);
    for (const v of await filmVideos()) expect(v.paused).toBe(true);
  });

  it("dragging the start shows the new first frame, then saves that cut only and parks before the join", async () => {
    const before = await rows(projectId);
    thumbBeforeTrim = before[B].thumbnail_data ?? "";
    const tileW0 = (await (await $$('[data-testid="filmstrip-clip"]'))[1].getSize()).width;

    await dragHandle("in", 2000, dur, false);
    await browser.pause(1200);
    // Mid-drag: preview on the new start, footage being removed shaded, nothing saved yet.
    const shown = (await filmVideos()).find((v) => v.id === B && v.visible);
    expect(shown).toBeDefined();
    expect(Math.abs(shown!.t - 2000)).toBeLessThan(TOL_MS);
    expect(await (await $('[data-testid="trim-removed-in"]')).isExisting()).toBe(true);
    expect(await (await $('[data-testid="trim-delta-in"]')).getText()).toContain("-1.0 s");
    expect((await rows(projectId))[B].in_ms).toBe(1000);
    await browser.releaseActions();

    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - 2000) < TOL_MS,
      { timeout: 5_000, timeoutMsg: "start change never saved" });
    const after = await rows(projectId);
    expect(after[B].out_ms).toBe(6000);
    expect(after[B].zoom_mode).toBe("medium");
    expect(after[B].focal_x).toBeCloseTo(0.3, 5);
    expect(after[B].focal_y).toBeCloseTo(0.7, 5);
    expect(after[B].include).toBe(1);
    expect(after[B].clip_volume).toBeCloseTo(0.5, 5);
    expect(after[B].sort_order).toBe(before[B].sort_order);
    for (const id of Object.keys(before).filter((k) => k !== B)) expect(pick(after[id])).toEqual(pick(before[id]));

    // Strip re-laid (B shorter), order unchanged.
    await browser.pause(800);
    const tiles = await $$('[data-testid="filmstrip-clip"]');
    expect((await tiles[1].getSize()).width).toBeLessThan(tileW0);
    // Parked 2 s before the A|B join (A is 5 s), paused.
    expect(Math.abs((await filmMs()) - 3000)).toBeLessThan(400);
    for (const v of await filmVideos()) expect(v.paused).toBe(true);
  });

  it("after release, Play shows the changed join", async () => {
    const newIn = (await rows(projectId))[B].in_ms;
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(async () => (await filmMs()) > 5600, { timeout: 8_000, timeoutMsg: "playback never crossed the A|B join" });
    const playing = (await filmVideos()).find((v) => v.visible && !v.paused);
    expect(playing?.id).toBe(B);
    // B plays from its NEW start: media time is new in + time since the join.
    const ms = await filmMs();
    expect(Math.abs(playing!.t - (newIn + (ms - 5000)))).toBeLessThan(500);
    await (await $('[data-testid="trim-playpause"]')).click();
  });

  it("the cut's tile picture is refreshed after a start change", async () => {
    await browser.waitUntil(async () => ((await rows(projectId))[B].thumbnail_data ?? "") !== thumbBeforeTrim,
      { timeout: 20_000, timeoutMsg: "cut thumbnail never changed after the start moved" });
    expect(((await rows(projectId))[B].thumbnail_data ?? "").startsWith("data:image/jpeg")).toBe(true);
  });

  it("a later media pass (as when leaving Trim) keeps the trimmed cut's own picture", async () => {
    await invokeCmd("generate_proxies_cmd", { projectId, allClips: true });
    // The pass only takes pictures for rows that need one (none, old full-size, or a cut still
    // wearing its source's); this is a wait long enough for it to finish either way.
    await browser.pause(25_000);
    const r = await rows(projectId);
    const afterPass = r[B].thumbnail_data;
    const source: any = Object.values(r).find((c: any) => c.include === 0 && c.local_path === r[B].local_path);
    // The old pass gave a cut the same picture as its source clip (1 s into the file).
    expect(afterPass).not.toBe(source.thumbnail_data);
    // It must be the cut's own first frame: identical to a fresh capture at its current start.
    await invokeCmd("regenerate_thumbnail_at_cmd", { projectId, clipId: B, localPath: r[B].local_path, atMs: r[B].in_ms ?? 0 });
    await browser.pause(5_000);
    expect((await rows(projectId))[B].thumbnail_data).toBe(afterPass);
  });

  it("Undo trim restores both previous points once", async () => {
    const undo = await $('[data-testid="film-trim-undo"]');
    await undo.waitForExist({ timeout: 3_000 });
    expect(await undo.getAttribute("title")).toContain("until you close RushCut");
    await undo.click();
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms === 1000, { timeout: 5_000, timeoutMsg: "undo did not restore" });
    expect((await rows(projectId))[B].out_ms).toBe(6000);
    await browser.pause(800);
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
    expect(Math.abs((await filmMs()) - 3000)).toBeLessThan(400);
  });

  it("Escape during a drag puts the old points back without saving", async () => {
    await dragHandle("out", 4500, dur, false);
    await browser.pause(600);
    expect(await (await $('[data-testid="trim-delta-out"]')).isExisting()).toBe(true);
    await browser.keys("Escape");
    await browser.releaseActions();
    await browser.pause(800);
    expect((await rows(projectId))[B].out_ms).toBe(6000);
    expect(await (await $('[data-testid="trim-delta-out"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
  });

  it("cannot go past the source footage or below 0.5 s", async () => {
    await dragHandle("out", dur + 5000, dur); // past the source end
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms === null, { timeout: 5_000, timeoutMsg: "end did not stop at the source end" });
    await dragHandle("in", dur + 5000, dur); // start dragged past the end
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms !== 1000, { timeout: 5_000 });
    const r = (await rows(projectId))[B];
    expect((r.out_ms ?? r.duration_ms) - r.in_ms).toBe(500);
    // The 0.5 s cut plays in the preview: from the park point Play runs A -> B (0.5 s) -> C.
    await browser.pause(1000);
    await (await $('[data-testid="trim-playpause"]')).click();
    const seen = new Set<string>();
    const t0 = Date.now();
    while (Date.now() - t0 < 7000) {
      for (const v of await filmVideos()) if (v.visible && !v.paused) seen.add(v.id);
      if ((await filmMs()) > 5800) break;
    }
    await (await $('[data-testid="trim-playpause"]')).click();
    expect(await filmMs()).toBeGreaterThan(5500);
    expect(seen.has(C)).toBe(true);
    await dragHandle("in", -5000, dur); // before the source start
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms === null, { timeout: 5_000, timeoutMsg: "start did not stop at 0" });
  });

  it("leaving and returning keeps the trim and the undo step; Clip view does not overwrite it", async () => {
    await dragHandle("in", 2500, dur);
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - 2500) < TOL_MS, { timeout: 5_000 });
    const saved = pick((await rows(projectId))[B]);

    // Clip view: switching between source clips saves the trim bar there; the cut must not change.
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
    const tiles = await $$('[data-testid="pantry-tile"]');
    await tiles[0].click();
    await browser.pause(800);
    await tiles[1].click();
    await browser.pause(800);
    expect(pick((await rows(projectId))[B])).toEqual(saved);

    // Arrange and back, by the real tab bar.
    await (await $('[data-testid="tab-arrange"]')).click();
    await browser.waitUntil(async () => (await browser.getUrl()).includes("/arrange/"), { timeout: 10_000 });
    await browser.pause(800);
    await (await $('[data-testid="tab-trim"]')).click();
    await browser.waitUntil(async () => (await browser.getUrl()).includes("/trimmer/"), { timeout: 10_000 });
    const filmBtn = await $('[data-testid="trim-viewmode-film"]');
    await filmBtn.waitForExist({ timeout: 10_000 });
    await filmBtn.click();
    await browser.pause(1500);
    expect(pick((await rows(projectId))[B])).toEqual(saved);
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(true);
    // The undo step still works after the return (start was 0 before this trim), then trim again.
    await (await $('[data-testid="film-trim-undo"]')).click();
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms === null, { timeout: 5_000, timeoutMsg: "undo after returning did not restore" });
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
    await browser.pause(1200);
    await dragHandle("in", 2500, dur);
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - 2500) < TOL_MS, { timeout: 5_000 });
    await browser.pause(1200);
    // Strip shows the new length: select B, its trim bar opens on the saved start.
    const strip = await $$('[data-testid="filmstrip-clip"]');
    await strip[1].click();
    await (await $('[data-testid="film-trim-panel"]')).waitForExist({ timeout: 5_000 });
    expect(await (await $('[data-testid="trim-delta-in"]')).isExisting()).toBe(false);
  });

  it("an end change parks before the outgoing join and Play shows it", async () => {
    const r0 = (await rows(projectId))[B];
    const newOut = (r0.in_ms ?? 0) + 3000;
    // Select B (the previous test left the trim bar on it after returning).
    await dragHandle("out", newOut, dur);
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].out_ms ?? 0) - newOut) < TOL_MS,
      { timeout: 5_000, timeoutMsg: "end change never saved" });
    await browser.pause(1200);
    // B runs 5000..8000 on the film: parked 2 s before its end, paused.
    expect(Math.abs((await filmMs()) - 6000)).toBeLessThan(400);
    for (const v of await filmVideos()) expect(v.paused).toBe(true);
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(async () => (await filmMs()) > 8400, { timeout: 8_000, timeoutMsg: "playback never crossed the B|C join" });
    expect((await filmVideos()).find((v) => v.visible && !v.paused)?.id).toBe(C);
    await (await $('[data-testid="trim-playpause"]')).click();
    // Back onto B for the next test.
    await (await $$('[data-testid="filmstrip-clip"]'))[1].click();
    await browser.pause(800);
  });

  it("a new trim replaces the undo step: Undo goes back one trim, not two", async () => {
    // Last two trims of B: start to ~2500, then end to start + 3000.
    const r0 = (await rows(projectId))[B];
    await dragHandle("out", (r0.out_ms ?? dur) + 1500, dur);
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms !== r0.out_ms, { timeout: 5_000 });
    await browser.pause(1000);
    await (await $('[data-testid="film-trim-undo"]')).click();
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms === r0.out_ms, { timeout: 5_000, timeoutMsg: "undo did not restore the end" });
    expect((await rows(projectId))[B].in_ms).toBe(r0.in_ms);
    await browser.pause(1000);
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
  });

  it("a quick flick of the handle saves where it was released", async () => {
    const r0 = (await rows(projectId))[B];
    const handle = await $('[data-testid="film-trim-panel"] [data-testid="trim-handle-in"]');
    const to = await trackPoint((r0.in_ms ?? 0) + 800, dur);
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ origin: handle }).down().move({ x: to.x, y: to.y, origin: "viewport", duration: 0 }).up().perform();
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - ((r0.in_ms ?? 0) + 800)) < TOL_MS,
      { timeout: 5_000, timeoutMsg: "flick was not saved at the release point" });
  });

  it("a second quick trim while the player is still loading ends on the park point, and Play crosses the join", async () => {
    await browser.pause(1500); // parked on A after the flick
    const r0 = (await rows(projectId))[B];
    // Parked on A, so this drag first has to load B; released at once, before B can show.
    const handle = await $('[data-testid="film-trim-panel"] [data-testid="trim-handle-in"]');
    const to = await trackPoint((r0.in_ms ?? 0) - 600, dur);
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ origin: handle }).down().move({ x: to.x, y: to.y, origin: "viewport", duration: 30 }).up().perform();
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms !== r0.in_ms, { timeout: 5_000, timeoutMsg: "second trim never saved" });
    await browser.pause(3000); // long enough for the abandoned load of B to have shown itself
    const vis = (await filmVideos()).filter((v) => v.visible);
    expect(vis.map((v) => v.id)).toEqual([A]);
    expect(Math.abs((await filmMs()) - 3000)).toBeLessThan(400);
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(async () => (await filmMs()) > 5400, { timeout: 8_000, timeoutMsg: "playback never crossed the join" });
    expect((await filmVideos()).find((v) => v.visible && !v.paused)?.id).toBe(B);
    await (await $('[data-testid="trim-playpause"]')).click();
  });

  it("Play pressed at once after a strip click holds the needle, then plays the clicked cut", async () => {
    const strip = await $$('[data-testid="filmstrip-clip"]');
    await strip[0].click(); // A, paused
    await browser.pause(2500);
    // Click C and press Play in the same step, then sample the needle every 50 ms.
    const samples: Array<{ ms: number; vis: string; paused: boolean }> = await browser.execute(async () => {
      const needle = () => Number(document.querySelector('[data-testid="filmstrip-playhead"]')!.getAttribute("data-film-ms"));
      (document.querySelectorAll('[data-testid="filmstrip-clip"]')[2] as HTMLElement).click();
      await new Promise((r) => setTimeout(r, 30));
      (document.querySelector('[data-testid="trim-playpause"]') as HTMLElement).click();
      const out: Array<{ ms: number; vis: string; paused: boolean }> = [];
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const v = ["a", "b"].map((x) => document.querySelector(`[data-testid="trim-film-video-${x}"]`) as HTMLVideoElement).find((x) => x.style.opacity !== "0")!;
        out.push({ ms: needle(), vis: v.dataset.clipId ?? "", paused: v.paused });
      }
      return out;
    });
    const rB = (await rows(projectId))[B];
    const cStart = 5000 + ((rB.out_ms ?? dur) - (rB.in_ms ?? 0));
    const loading = samples.filter((x) => x.vis === A);
    console.log(`[trim-film] play-during-load: ${loading.length} samples before C showed, needle ${Math.min(...loading.map((x) => x.ms))}..${Math.max(...loading.map((x) => x.ms))}, cStart=${cStart}`);
    expect(loading.length).toBeGreaterThan(2); // Play really was pressed before C showed
    for (const x of loading.slice(1)) expect(Math.abs(x.ms - cStart)).toBeLessThan(150);
    const last = samples[samples.length - 1];
    expect(last.vis).toBe(C);
    expect(last.paused).toBe(false);
    expect(last.ms).toBeGreaterThan(cStart + 800);
    await (await $('[data-testid="trim-playpause"]')).click();
    await (await $$('[data-testid="filmstrip-clip"]'))[1].click();
    await browser.pause(1500);
    // Leave an undo step behind for the next test.
    await dragHandle("out", (rB.out_ms ?? dur) - 700, dur);
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms !== rB.out_ms, { timeout: 5_000 });
    await browser.pause(1000);
  });

  it("a failed save shows an error, puts the cut back and keeps the undo step", async () => {
    // A real failure: cut C is removed from the database behind the app's back, so its save
    // returns "Clip not found". (Tauri's invoke cannot be replaced from a test.)
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(true);
    const strip = await $$('[data-testid="filmstrip-clip"]');
    await strip[2].click();
    await (await $('[data-testid="film-trim-label"]')).waitForExist({ timeout: 5_000 });
    expect(await (await $('[data-testid="film-trim-label"]')).getText()).toContain("cut 3 of 3");
    await browser.pause(1000);
    const cDur: number = (await rows(projectId))[C].duration_ms;
    await invokeCmd("delete_clip_cmd", { clipId: C });
    await dragHandle("in", 3000, cDur);
    await browser.waitUntil(async () => (await browser.execute(() => document.body.textContent ?? "")).includes("Could not save the trim"),
      { timeout: 5_000, timeoutMsg: "no error shown" });
    await browser.pause(600);
    expect(await (await $('[data-testid="trim-delta-in"]')).isExisting()).toBe(false);
    expect((await $$('[data-testid="filmstrip-clip"]')).length).toBe(3);
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(true);
    expect((await rows(projectId))[B].in_ms).not.toBeNull(); // B (the undo target) untouched
  });

  it("music settings are unchanged", async () => {
    expect(await readRenderPref(projectId, "sound")).toEqual(soundBefore);
  });
});

/**
 * A cut whose source clip was removed from the project is itself Clip view's selected clip, so Clip
 * view holds its own copy of the points. Also: a 0.5 s cut between crossfades plays in the preview.
 */
describe("Trim a cut whose source was removed, and a 0.5 s cut between transitions (#42)", () => {
  let pid = "";
  let cuts: string[] = [];
  let durB = 0;

  before(async () => {
    const made: any = await browser.execute(async () => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      const metas: any[] = await invoke("scan_folder", { folderPath: "C:\\clips" });
      const use = metas.filter((m) => m.duration_ms >= 9000).slice(0, 3);
      const id = await invoke("create_project", { name: "Trim Orphan E2E", clips: use.map((m: any) => ({
        filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
        width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null })) });
      const p: any = await invoke("get_project", { projectId: id });
      const src = p.clips.filter((c: any) => c.include === 0)
        .sort((x: any, y: any) => x.sort_order - y.sort_order || String(x.id).localeCompare(String(y.id)));
      const ids: string[] = [];
      for (const s of src) ids.push((await invoke("add_clip_cut_cmd", { projectId: id, sourceClipId: s.id, inMs: 1000, outMs: 6000 })).id);
      ids.push((await invoke("add_clip_cut_cmd", { projectId: id, sourceClipId: src[0].id, inMs: 2000, outMs: 5000 })).id);
      await invoke("reorder_clips_cmd", { clipIds: [...src.map((s: any) => s.id), ...ids] });
      await invoke("update_clip_trim_cmd", { clipId: ids[1], inMs: 3000, outMs: 3500 });
      try { await invoke("generate_proxies_cmd", { projectId: id, lowPriority: false }); } catch { /* best effort */ }
      return { id, ids, srcB: src[1].id };
    });
    pid = made.id; cuts = made.ids;
    trackTestProject(pid);
    await seedRenderPrefs(pid, { transition: { between: "crossfade", opening: "none", closing: "none", shuffleBetween: false } });
    await browser.waitUntil(async () => {
      const r = await rows(pid);
      return cuts.every((c) => r[c].proxy_status === "done" && r[c].proxy_path);
    }, { timeout: 360_000, interval: 3000, timeoutMsg: "proxies never became ready" });
    durB = (await rows(pid))[cuts[1]].duration_ms;
    await invokeCmd("delete_clip_cmd", { clipId: made.srcB });
    // Via another screen, as in real use: Trim must mount fresh for this project.
    for (const screen of ["sound", "trimmer"]) {
      await browser.execute((sc: string, id: string) => {
        window.history.pushState({}, "", `/${sc}/${id}`);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, screen, pid);
      await browser.pause(1500);
    }
    await (await $('[data-testid="trim-viewmode-film"]')).waitForExist({ timeout: 20_000 });
    await browser.waitUntil(async () => (await $$('[data-testid="filmstrip-clip"]')).length === 4, { timeout: 10_000 });
    await browser.pause(1000);
  });

  it("a 0.5 s cut between crossfades shows in the preview", async () => {
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(2500);
    await (await $('[data-testid="trim-playpause"]')).click();
    const seen = new Set<string>();
    const t0 = Date.now();
    while (Date.now() - t0 < 14_000) {
      for (const v of await filmVideos()) if (v.visible && !v.paused) seen.add(v.id);
      if ((await filmMs()) > 6500) break;
    }
    await (await $('[data-testid="trim-playpause"]')).click();
    expect(await filmMs()).toBeGreaterThan(6000);
    expect(cuts.slice(0, 3).filter((c) => seen.has(c))).toEqual(cuts.slice(0, 3));
  });

  it("Clip view holding that cut does not put the old trim back", async () => {
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
    await (await $$('[data-testid="filmstrip-clip"]'))[1].click(); // no source clip: the cut itself is selected
    await browser.pause(1000);
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(2000);
    await (await $$('[data-testid="filmstrip-clip"]'))[1].click();
    await (await $('[data-testid="film-trim-panel"]')).waitForExist({ timeout: 5_000 });
    await browser.pause(1500);
    await dragHandle("in", 2000, durB);
    await browser.waitUntil(async () => Math.abs(((await rows(pid))[cuts[1]].in_ms ?? 0) - 2000) < TOL_MS, { timeout: 5_000 });
    const saved = pick((await rows(pid))[cuts[1]]);
    await browser.pause(1000);
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
    await (await $$('[data-testid="pantry-tile"]'))[0].click(); // the switch saves Clip view's points
    await browser.pause(1200);
    expect(pick((await rows(pid))[cuts[1]])).toEqual(saved);
  });

  it("a drag that first has to load the cut shows the new frame with the hand held still", async () => {
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(2000);
    await (await $$('[data-testid="filmstrip-clip"]'))[1].click();
    await browser.pause(1500);
    await dragHandle("in", 2400, durB); // saves, and parks on the cut before
    await browser.pause(2500);
    expect((await filmVideos()).find((v) => v.visible)?.id).toBe(cuts[0]);
    // One instant move, made before the cut can have loaded; then no further pointer moves.
    const handle = await $('[data-testid="film-trim-panel"] [data-testid="trim-handle-in"]');
    const to = await trackPoint(2800, durB);
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ origin: handle }).down().move({ x: to.x, y: to.y, origin: "viewport", duration: 0 }).perform(true);
    await browser.pause(3000);
    const shown = (await filmVideos()).find((v) => v.visible);
    expect(shown?.id).toBe(cuts[1]);
    expect(Math.abs(shown!.t - 2800)).toBeLessThan(TOL_MS);
    await browser.keys("Escape");
    await browser.releaseActions();
    await browser.pause(1500);
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
  });

  it("removing the cut on screen in Film view shows the cut that took its place, and Play plays it", async () => {
    // Film is cuts[0..3]. Select and remove the first: cuts[1] takes its place, not the last cut.
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(2000);
    await (await $$('[data-testid="filmstrip-clip"]'))[0].click();
    await browser.pause(1500);
    expect((await filmVideos()).find((v) => v.visible)?.id).toBe(cuts[0]);
    await (await $('button[title="Remove clip from film"]')).click();
    await browser.waitUntil(async () => !(await rows(pid))[cuts[0]], { timeout: 5_000, timeoutMsg: "cut was not removed" });
    await browser.waitUntil(async () => (await filmVideos()).find((v) => v.visible)?.id === cuts[1],
      { timeout: 6_000, timeoutMsg: "the player does not show the cut that took its place" });
    for (const v of await filmVideos()) expect(v.paused).toBe(true);
    expect(await filmMs()).toBeLessThan(300);
    await (await $('[data-testid="trim-playpause"]')).click();
    const order: string[] = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 8_000 && !order.includes(cuts[2])) {
      for (const v of await filmVideos()) if (v.visible && !v.paused && !order.includes(v.id)) order.push(v.id);
    }
    expect(order).toEqual([cuts[1], cuts[2]]);
    await (await $('[data-testid="trim-playpause"]')).click();
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
  });

  it("removing a cut at once after clicking it, before its picture loads, never brings it up", async () => {
    // Film is cuts[1..3], cuts[1] on screen on entry. Click cuts[2] and remove it straight away.
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(2500);
    expect((await filmVideos()).find((v) => v.visible)?.id).toBe(cuts[1]);
    const seen: string[] = await browser.execute(async () => {
      const visible = () => (["a", "b"].map((x) => document.querySelector(`[data-testid="trim-film-video-${x}"]`) as HTMLVideoElement)
        .find((v) => v.style.opacity !== "0")?.dataset.clipId ?? "");
      (document.querySelectorAll('[data-testid="filmstrip-clip"]')[1] as HTMLElement).click();
      await new Promise((r) => setTimeout(r, 30));
      const out = [visible()]; // still the old cut: the clicked one has not loaded
      (document.querySelector('button[title="Remove clip from film"]') as HTMLElement).click();
      for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 50)); out.push(visible()); }
      return out;
    });
    expect(seen[0]).toBe(cuts[1]);
    expect(seen).not.toContain(cuts[2]);
    expect(seen[seen.length - 1]).toBe(cuts[3]);
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
  });

  it("removing the cut Clip view holds does not block choosing another clip", async () => {
    await (await $$('[data-testid="filmstrip-clip"]'))[0].click(); // cuts[1], now the first one left
    await browser.pause(1000);
    const cutSrc: string = await browser.execute(() => document.querySelector('[data-testid="trim-bar"]')!.textContent ?? "");
    await (await $('button[title="Remove clip from film"]')).click();
    await browser.waitUntil(async () => !(await rows(pid))[cuts[1]], { timeout: 5_000, timeoutMsg: "cut was not removed" });
    // The cut showed 2.0-3.5 s; a source clip opens on its full length.
    await (await $$('[data-testid="pantry-tile"]'))[0].click();
    await browser.waitUntil(async () =>
      (await browser.execute(() => document.querySelector('[data-testid="trim-bar"]')!.textContent ?? "")) !== cutSrc,
      { timeout: 5_000, timeoutMsg: "the clip never switched" });
  });
});
