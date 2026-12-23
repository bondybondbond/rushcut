/**
 * Trim-film spec (#42): trimming the selected cut by dragging its edges on the film strip, in
 * Trim's Film view. Runs in the isolated QA app: pnpm test:e2e:qa:trimfilm
 * Requires C:\clips\samples\ to hold at least 3 clips of 9 s or more.
 *
 * Film: cut A, cut B (zoom + focal point + volume), cut C, each 5 s, no transition.
 * Everything is driven from the strip with real WebDriver pointer actions on the handles
 * (strip-handle-in / strip-handle-out); the old trim bar is gone from Film view.
 */
import { trackTestProject } from "./helpers/testProjects";
import { seedRenderPrefs, readRenderPref } from "./helpers/renderPrefs";

const FIELDS = ["in_ms", "out_ms", "zoom_mode", "focal_x", "focal_y", "include", "clip_volume", "sort_order"];
const TOL_MS = 200; // one pixel of the strip is ~15-60 ms here; a seek lands within a frame or two
const REST_FRAME_MS = 34; // the end resting place is one frame before the cut's end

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

async function shown(): Promise<{ id: string; t: number } | undefined> {
  const v = (await filmVideos()).find((x) => x.visible);
  return v ? { id: v.id, t: v.t } : undefined;
}

// ── strip helpers ──────────────────────────────────────────────────────────────────────────

interface Box { left: number; right: number; top: number; width: number; height: number }

/** Left/width/height of every clip tile, in document order. */
async function tileRects(): Promise<Box[]> {
  return browser.execute(() =>
    Array.from(document.querySelectorAll('[data-testid="filmstrip-clip"]')).map((t) => {
      const r = t.getBoundingClientRect();
      const q = (n: number) => Math.round(n * 100) / 100;
      return { left: q(r.left), right: q(r.right), top: q(r.top), width: q(r.width), height: q(r.height) };
    }),
  );
}

async function tileStamps(): Promise<number[]> {
  return browser.execute(() =>
    Array.from(document.querySelectorAll('[data-testid="filmstrip-clip"]')).map((t) => Number(t.getAttribute("data-stamp-ms"))),
  );
}

async function handleBox(side: "in" | "out"): Promise<Box | null> {
  return browser.execute((sd: string) => {
    const h = document.querySelector(`[data-testid="strip-handle-${sd}"]`);
    if (!h) return null;
    const r = h.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, width: r.width, height: r.height };
  }, side);
}

interface StripInfo { pxPerMs: number; autoFit: boolean; scrollLeft: number; scrollWidth: number; clientWidth: number; left: number; right: number }

async function stripInfo(): Promise<StripInfo> {
  return browser.execute(() => {
    const root = document.querySelector('[data-testid="sticky-filmstrip"]') as HTMLElement;
    const sc = root.firstElementChild as HTMLElement;
    const r = sc.getBoundingClientRect();
    return {
      pxPerMs: Number(root.dataset.pxPerMs),
      autoFit: root.dataset.autoFit === "1",
      scrollLeft: sc.scrollLeft,
      scrollWidth: sc.scrollWidth,
      clientWidth: sc.clientWidth,
      left: r.left,
      right: r.right,
    };
  });
}

/** Wait until the strip's scale and scroll stop changing (a select-zoom tween has ended). */
async function stripSettled(): Promise<StripInfo> {
  let prev = await stripInfo();
  let same = 0;
  const t0 = Date.now();
  while (same < 3 && Date.now() - t0 < 6000) {
    await browser.pause(120);
    const cur = await stripInfo();
    same = cur.pxPerMs === prev.pxPerMs && cur.scrollLeft === prev.scrollLeft ? same + 1 : 0;
    prev = cur;
  }
  return prev;
}

/** Both handles are on tile `i`'s edges (the handle bar sits inside the tile, its hit area 8 px outside). */
async function handlesOnTile(i: number): Promise<boolean> {
  const tiles = await tileRects();
  const hi = await handleBox("in");
  const ho = await handleBox("out");
  if (!tiles[i] || !hi || !ho) return false;
  return Math.abs(hi.left + 8 - tiles[i].left) <= 2 && Math.abs(ho.right - 8 - tiles[i].right) <= 2;
}

/** A real click on tile `i`; waits for its handles and for any select-zoom to finish. */
async function selectCut(i: number) {
  const tiles = await $$('[data-testid="filmstrip-clip"]');
  await tiles[i].click();
  await browser.waitUntil(async () => handlesOnTile(i), { timeout: 8_000, interval: 200, timeoutMsg: `handles never appeared on cut ${i + 1}` });
  await stripSettled();
}

async function stripUndoText(): Promise<string | null> {
  const el = await $('[data-testid="strip-undo"]');
  return (await el.isExisting()) ? await el.getText() : null;
}

/**
 * Press a handle and move it by `deltaMs` of source time (positive = later), with a real mouse.
 * `mid` runs while the button is still down. Returns whether the pointer had to be held back at
 * the window edge (then the move is shorter than asked).
 */
async function dragEdge(side: "in" | "out", deltaMs: number, mid?: () => Promise<void>, duration = 400): Promise<{ clamped: boolean }> {
  const box = await handleBox(side);
  if (!box) throw new Error(`no ${side} handle on the strip`);
  const info = await stripInfo();
  const cx = Math.round(box.left + box.width / 2);
  const cy = Math.round(box.top + box.height / 2);
  const want = cx + deltaMs * info.pxPerMs;
  const maxX = (await browser.execute(() => window.innerWidth)) - 2;
  const toX = Math.round(Math.min(Math.max(want, 2), maxX));
  // One named mouse, so a release sent on its own belongs to the same pointer as the press.
  const mouse = () => browser.action("pointer", { id: "hand", parameters: { pointerType: "mouse" } } as any);
  let act = mouse().move({ x: cx, y: cy, origin: "viewport" }).down();
  // The driver sends one event per move command however long it lasts, so a hand is many commands.
  const steps = duration >= 100 ? 10 : 1;
  for (let i = 1; i <= steps; i++) {
    act = act.move({ x: Math.round(cx + ((toX - cx) * i) / steps), y: cy, origin: "viewport", duration: Math.round(duration / steps) });
  }
  if (!mid) {
    await act.pause(150).up().perform();
  } else {
    await act.pause(150).perform(true);
    try {
      await browser.pause(250);
      await mid();
    } finally {
      // A button-up on its own, where the hand is. Not releaseActions (it lets go at the point of the
      // press, which puts the handle back) and no further move (this driver drops the pointer capture
      // on a move sent in a second command, on any element, which the app rightly treats as a cancel).
      await mouse().up().perform();
    }
  }
  return { clamped: Math.abs(toX - want) > 1 };
}

/** Drag a cut's edge to an absolute source time. */
async function trimTo(pid: string, cutId: string, side: "in" | "out", toMs: number, mid?: () => Promise<void>, duration = 400) {
  const r = (await rows(pid))[cutId];
  const cur = side === "in" ? (r.in_ms ?? 0) : (r.out_ms ?? r.duration_ms);
  return dragEdge(side, toMs - cur, mid, duration);
}

/** Record the pointer events of the last drag in the page, so a drag that is not saved can be explained. */
async function installPointerLog() {
  await browser.execute(() => {
    const w = window as any;
    if (w.__ptr) return;
    w.__ptr = [];
    for (const n of ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture", "blur"]) {
      window.addEventListener(n, (e: any) => {
        if (n === "pointerdown") w.__ptr = [];
        if (w.__ptr.length < 80) w.__ptr.push(`${n}@${Math.round(e.clientX)} b${e.buttons} ${e.target?.dataset?.testid ?? e.target?.tagName ?? "window"}`);
      }, true);
    }
  });
}

/** Wait until the player has stopped on `id` showing media time `mediaMs`, paused, with the needle at `film`. */
async function waitRest(id: string, film: number, mediaMs: number, label: string) {
  await browser.waitUntil(async () => {
    const vs = await filmVideos();
    const vis = vs.find((v) => v.visible);
    if (!vis || vis.id !== id || !vs.every((v) => v.paused) || Math.abs(vis.t - mediaMs) >= TOL_MS) return false;
    return Math.abs((await filmMs()) - film) < 150;
  }, { timeout: 9_000, interval: 250, timeoutMsg: `the player never rested (${label}): wanted cut ${id} at media ${Math.round(mediaMs)} ms, needle ${Math.round(film)}` });
}

/** Build a project of `nSources` source rows (clips of 9 s or more, repeated if needed) and the given cuts. */
async function makeFilm(name: string, nSources: number, cuts: Array<{ src: number; inMs: number; outMs: number }>): Promise<{ id: string; cutIds: string[] }> {
  const made: { id: string; cutIds: string[] } | string = await browser.execute(async (nm: string, n: number, cs: Array<{ src: number; inMs: number; outMs: number }>) => {
    const { invoke } = (window as any).__TAURI_INTERNALS__;
    const metas: any[] = (await invoke("scan_folder", { folderPath: "C:\\clips\\samples" })).filter((m: any) => m.duration_ms >= 9000);
    if (metas.length === 0) return "need clips of 9 s or more in C:\\clips\\samples";
    const use = Array.from({ length: n }, (_, i) => metas[i % metas.length]);
    const id = await invoke("create_project", { name: nm, clips: use.map((m: any) => ({
      filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
      width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null })) });
    const p: any = await invoke("get_project", { projectId: id });
    const src = p.clips.filter((c: any) => c.include === 0)
      .sort((x: any, y: any) => x.sort_order - y.sort_order || String(x.id).localeCompare(String(y.id)));
    const cutIds: string[] = [];
    for (const c of cs) cutIds.push((await invoke("add_clip_cut_cmd", { projectId: id, sourceClipId: src[c.src].id, inMs: c.inMs, outMs: c.outMs })).id);
    // Stable order (e2e.md: tied sort_order after add_clip_cut_cmd).
    await invoke("reorder_clips_cmd", { clipIds: [...src.map((s: any) => s.id), ...cutIds] });
    return { id, cutIds };
  }, name, nSources, cuts);
  if (typeof made === "string") throw new Error(made);
  trackTestProject(made.id);
  return made;
}

/** A genuine Trimmer remount (via Sound), then the Film view. */
async function openFilmView(pid: string) {
  for (const screen of ["sound", "trimmer"]) {
    await browser.execute((sc: string, id: string) => {
      window.history.pushState({}, "", `/${sc}/${id}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, screen, pid);
    await browser.pause(1500);
  }
  const filmBtn = await $('[data-testid="trim-viewmode-film"]');
  await filmBtn.waitForExist({ timeout: 20_000 });
  await filmBtn.click();
  await browser.pause(1500);
}

describe("Trim a cut by its handles on the film strip (#42)", () => {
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
      const metas: any[] = await invoke("scan_folder", { folderPath: "C:\\clips\\samples" });
      const use = metas.filter((m) => m.duration_ms >= 9000).slice(0, 3);
      if (use.length < 3) return null;
      return invoke("create_project", { name: "Trim Film E2E", clips: use.map((m: any) => ({
        filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
        width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null })) });
    });
    trackTestProject(id);
    if (!id) throw new Error("need 3 clips of 9 s or more in C:\\clips\\samples");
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
    await installPointerLog();
  });

  afterEach(async function () {
    if (this.currentTest?.state !== "failed") return;
    console.log(`[trim-film] last pointer events: ${JSON.stringify(await browser.execute(() => (window as any).__ptr))}`);
  });

  it("clicking a cut pauses, moves the player to it and shows its handles; Film view has no trim bar", async () => {
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.pause(1200);
    await selectCut(1);
    await browser.pause(1500);
    const ms = await filmMs();
    expect(Math.abs(ms - 5000)).toBeLessThan(400);
    for (const v of await filmVideos()) expect(v.paused).toBe(true);
    // The handles are the old bar's replacement: nothing of the bar is left in Film view.
    expect(await (await $('[data-testid="trim-bar"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="film-trim-panel"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="film-trim-label"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="film-trim-done"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="strip-handle-in"]')).isExisting()).toBe(true);
    expect(await (await $('[data-testid="strip-handle-out"]')).isExisting()).toBe(true);
    // No cut is named but the one playing.
    expect(await browser.execute(() => document.body.textContent ?? "")).not.toContain("Trimming cut");
    // Nothing to undo yet, nothing dragged.
    expect(await stripUndoText()).toBeNull();
    expect(await (await $('[data-testid="strip-delta"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="film-trim-tag"]')).isExisting()).toBe(false);
  });

  it("dragging the start shows the new first frame while everything else holds still, then saves that cut only and rests on it", async () => {
    const before = await rows(projectId);
    thumbBeforeTrim = before[B].thumbnail_data ?? "";
    const rectsBefore = await tileRects();
    const stampsBefore = await tileStamps();
    expect(rectsBefore.length).toBe(3);
    expect((await stripInfo()).autoFit).toBe(true); // an overview: the strip must not rescale during the drag
    const infoBefore = await stripInfo();

    await dragEdge("in", 1000, async () => {
      // Mid-drag: preview on the new start, footage being removed shaded, nothing saved yet.
      await browser.pause(900);
      const vis = (await filmVideos()).find((v) => v.id === B && v.visible);
      expect(vis).toBeDefined();
      expect(Math.abs(vis!.t - 2000)).toBeLessThan(TOL_MS);
      expect(await (await $('[data-testid="strip-removed"]')).isExisting()).toBe(true);
      expect(await (await $('[data-testid="strip-delta"]')).getText()).toMatch(/^-(0\.9|1\.0|1\.1) s/);
      expect(await (await $('[data-testid="film-trim-tag"]')).getText()).toBe("New start");
      // Neighbours (and the cut itself) do not move, and no reorder or rescale happens until release.
      expect(await tileRects()).toEqual(rectsBefore);
      expect(await tileStamps()).toEqual(stampsBefore);
      const info = await stripInfo();
      expect(info.pxPerMs).toBe(infoBefore.pxPerMs);
      expect(info.scrollLeft).toBe(infoBefore.scrollLeft);
      // The playhead, the Undo pill and Fit are hidden while dragging.
      expect(await (await $('[data-testid="filmstrip-playhead"]')).isExisting()).toBe(false);
      expect(await (await $('[data-testid="strip-fit"]')).isExisting()).toBe(false);
      expect(await stripUndoText()).toBeNull();
      expect((await rows(projectId))[B].in_ms).toBe(1000);
      // The document cursor is the resize cursor for the length of the drag.
      expect(await browser.execute(() => getComputedStyle(document.body).cursor)).toBe("ew-resize");
    });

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

    // Strip re-laid (B shorter), order unchanged, cursor back to normal, tag gone.
    await browser.pause(800);
    const tiles = await tileRects();
    expect(tiles[1].width).toBeLessThan(rectsBefore[1].width);
    expect(await browser.execute(() => getComputedStyle(document.body).cursor)).not.toBe("ew-resize");
    expect(await (await $('[data-testid="film-trim-tag"]')).isExisting()).toBe(false);
    // Rests on B's new first frame (in B itself), paused.
    await waitRest(B, 5000, (await rows(projectId))[B].in_ms ?? 0, "start drag");
    // The Undo pill is offered next to the changed cut.
    const pill = await stripUndoText();
    expect(pill).not.toBeNull();
    expect(pill!).toMatch(/-(0\.9|1\.0|1\.1) s/);
    expect(pill!).toContain("Undo");
  });

  it("after release, Play continues from the resting place inside the same cut", async () => {
    const newIn = (await rows(projectId))[B].in_ms;
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(async () => (await filmMs()) > 5600, { timeout: 8_000, timeoutMsg: "playback never moved on" });
    const playing = (await filmVideos()).find((v) => v.visible && !v.paused);
    expect(playing?.id).toBe(B);
    // B plays from its NEW start: media time is new in + time since B began.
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

  it("Undo from the pill on the strip restores both previous points once and rests on the restored edge", async () => {
    const pill = await $('[data-testid="strip-undo"]');
    await pill.waitForExist({ timeout: 3_000 });
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(true); // the side-panel button stays
    expect(await (await $('[data-testid="film-trim-undo"]')).getAttribute("title")).toContain("until you close RushCut");
    expect(await pill.getAttribute("title")).toContain("until you close RushCut");
    await pill.click();
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms === 1000, { timeout: 5_000, timeoutMsg: "undo did not restore" });
    expect((await rows(projectId))[B].out_ms).toBe(6000);
    await browser.pause(800);
    expect(await stripUndoText()).toBeNull();
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
    await waitRest(B, 5000, 1000, "undo of a start trim");
  });

  it("Escape during a drag puts the old points back without saving and returns the player to where it was", async () => {
    await browser.pause(500);
    const rectsBefore = await tileRects();
    const needleBefore = await filmMs();
    const playerBefore = (await shown())!;
    expect(playerBefore.id).toBe(B);
    await dragEdge("out", -1500, async () => {
      expect(await (await $('[data-testid="strip-delta"]')).getText()).toMatch(/^-1\.[3-6] s/);
      expect(await (await $('[data-testid="film-trim-tag"]')).getText()).toBe("New end");
      await browser.keys("Escape");
      await browser.pause(600);
    });
    await browser.pause(800);
    expect((await rows(projectId))[B].out_ms).toBe(6000);
    expect(await (await $('[data-testid="strip-delta"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="film-trim-tag"]')).isExisting()).toBe(false);
    expect(await stripUndoText()).toBeNull();
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
    expect(await tileRects()).toEqual(rectsBefore);
    // The selection stays, and the release after Escape did not select, seek or deselect anything.
    expect(await handlesOnTile(1)).toBe(true);
    expect(Math.abs((await filmMs()) - needleBefore)).toBeLessThan(150);
    const playerAfter = (await shown())!;
    expect(playerAfter.id).toBe(B);
    expect(Math.abs(playerAfter.t - playerBefore.t)).toBeLessThan(TOL_MS);
    for (const v of await filmVideos()) expect(v.paused).toBe(true);
  });

  it("Escape with no drag deselects the cut and its handles", async () => {
    expect(await handlesOnTile(1)).toBe(true);
    await browser.keys("Escape");
    await browser.waitUntil(async () => !(await (await $('[data-testid="strip-handle-in"]')).isExisting()), { timeout: 4_000, timeoutMsg: "Escape did not deselect" });
    expect(await (await $('button[title="Remove clip from film"]')).isExisting()).toBe(false); // the bin goes with the selection
    expect((await $$('[data-testid="filmstrip-clip"]')).length).toBe(3);
    await selectCut(1);
  });

  it("a click on empty strip space below the ruler deselects", async () => {
    const info = await stripInfo();
    const tiles = await tileRects();
    // Just under the clip row, right of the last tile: empty strip space.
    const x = Math.round(Math.min(info.right - 6, tiles[2].right + 6));
    const y = Math.round(tiles[0].top + tiles[0].height + 6);
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ x, y, origin: "viewport" }).down().up().perform();
    await browser.waitUntil(async () => !(await (await $('[data-testid="strip-handle-in"]')).isExisting()), { timeout: 4_000, timeoutMsg: "a click on empty strip space did not deselect" });
    await selectCut(1);
  });

  it("a press on a handle with no movement saves nothing, makes no Undo step and does not move the player", async () => {
    const r0 = await rows(projectId);
    const needle = await filmMs();
    const player = (await shown())!;
    const rects = await tileRects();
    const box = (await handleBox("out"))!;
    const cx = Math.round(box.left + box.width / 2), cy = Math.round(box.top + box.height / 2);
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ x: cx, y: cy, origin: "viewport" }).down().pause(200).up().perform();
    await browser.pause(900);
    const r1 = await rows(projectId);
    for (const id of Object.keys(r0)) expect(pick(r1[id])).toEqual(pick(r0[id]));
    expect(await stripUndoText()).toBeNull();
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
    expect(Math.abs((await filmMs()) - needle)).toBeLessThan(100); // the click after the press did not seek
    expect((await shown())!.id).toBe(player.id);
    expect(await tileRects()).toEqual(rects);
    expect(await handlesOnTile(1)).toBe(true); // and did not deselect
  });

  it("a click with a few pixels of hand movement selects the cut: it neither moves nor trims it", async () => {
    const r0 = await rows(projectId);
    const rects = await tileRects();
    const stamps = await tileStamps();
    const tile = rects[0];
    const x = Math.round(tile.left + tile.width / 2), y = Math.round(tile.top + tile.height / 2);
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ x, y, origin: "viewport" }).down().pause(60)
      .move({ x: x + 3, y: y + 1, origin: "viewport", duration: 80 }).pause(60).up().perform();
    await browser.waitUntil(async () => handlesOnTile(0), { timeout: 5_000, timeoutMsg: "a click with 3 px of jitter did not select the cut" });
    await browser.pause(800);
    const r1 = await rows(projectId);
    for (const id of Object.keys(r0)) expect(pick(r1[id])).toEqual(pick(r0[id])); // no trim, no reorder
    expect(await tileStamps()).toEqual(stamps);
    expect((await tileRects()).map((t) => t.width)).toEqual(rects.map((t) => t.width));
    await selectCut(1);
  });

  it("cannot go past the source footage or below 0.5 s, and says so", async () => {
    // Shortest first: B 1.0..6.0 s, start dragged far past the end.
    const r = await dragEdge("in", 5600, async () => {
      expect(await (await $('[data-testid="strip-delta"]')).getText()).toContain("shortest");
    });
    expect(r.clamped).toBe(false); // the window must be wide enough for this to mean anything
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms !== 1000, { timeout: 5_000, timeoutMsg: "start change never saved" });
    let row = (await rows(projectId))[B];
    expect((row.out_ms ?? row.duration_ms) - row.in_ms).toBe(500);
    // The 0.5 s cut plays in the preview: from its resting place Play runs B (0.5 s) -> C.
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
    await selectCut(1);
    // Then the end, past the end of the source footage.
    // The pointer may meet the window edge on the way: the label and the saved null prove the limit was reached.
    await dragEdge("out", dur - 6000 + 3000, async () => {
      expect(await (await $('[data-testid="strip-delta"]')).getText()).toContain("end of footage");
    });
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms === null, { timeout: 5_000, timeoutMsg: "end did not stop at the source end" });
    // And the start, before the start of the source footage.
    await selectCut(1);
    await dragEdge("in", -((await rows(projectId))[B].in_ms ?? 0) - 3000, async () => {
      expect(await (await $('[data-testid="strip-delta"]')).getText()).toContain("start of footage");
    });
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms === null, { timeout: 5_000, timeoutMsg: "start did not stop at 0" });
    row = (await rows(projectId))[B];
    expect(row.out_ms).toBeNull();
  });

  it("leaving and returning keeps the trim and the undo step; Clip view and Arrange show no handles and do not overwrite it", async () => {
    await selectCut(1);
    await trimTo(projectId, B, "in", 2500);
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - 2500) < TOL_MS, { timeout: 5_000 });
    const saved = pick((await rows(projectId))[B]);

    // Clip view: switching between source clips saves the trim bar there; the cut must not change.
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
    await (await $$('[data-testid="filmstrip-clip"]'))[1].click(); // selects the cut in Clip view: no handles there
    await browser.pause(600);
    expect(await (await $('[data-testid="strip-handle-in"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="strip-handle-out"]')).isExisting()).toBe(false);
    expect(await stripUndoText()).toBeNull();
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
    expect(await (await $('[data-testid="strip-handle-in"]')).isExisting()).toBe(false);
    expect(await (await $('[data-testid="strip-handle-out"]')).isExisting()).toBe(false);
    expect(await stripUndoText()).toBeNull();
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
    await selectCut(1);
    await trimTo(projectId, B, "in", 2500);
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - 2500) < TOL_MS, { timeout: 5_000 });
    await browser.pause(1200);
    // Deselect, then select B again: the handles open on the saved start, with nothing being dragged.
    await selectCut(0);
    await selectCut(1);
    expect(await (await $('[data-testid="strip-delta"]')).isExisting()).toBe(false);
  });

  it("an end drag rests on the cut's last frame, in that cut, and Play crosses to the next cut", async () => {
    const r0 = (await rows(projectId))[B];
    const newOut = (r0.in_ms ?? 0) + 3000;
    await trimTo(projectId, B, "out", newOut);
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].out_ms ?? 0) - newOut) < TOL_MS,
      { timeout: 5_000, timeoutMsg: "end change never saved" });
    const r1 = (await rows(projectId))[B];
    await browser.pause(800);
    // B runs 5000..(5000 + its new length): resting on its last frame, paused, showing B and not C.
    const bEnd = 5000 + ((r1.out_ms ?? r1.duration_ms) - (r1.in_ms ?? 0));
    await waitRest(B, bEnd - REST_FRAME_MS, (r1.out_ms ?? r1.duration_ms) - REST_FRAME_MS, "end drag, hard cut");
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(async () => (await filmMs()) > bEnd + 400, { timeout: 8_000, timeoutMsg: "playback never crossed the B|C join" });
    expect((await filmVideos()).find((v) => v.visible && !v.paused)?.id).toBe(C);
    await (await $('[data-testid="trim-playpause"]')).click();
    // Back onto B for the next test.
    await selectCut(1);
  });

  it("a new trim replaces the undo step: Undo (side panel) goes back one trim, not two", async () => {
    // Last two trims of B: start to ~2500, then end to start + 3000.
    const r0 = (await rows(projectId))[B];
    await trimTo(projectId, B, "out", (r0.out_ms ?? dur) + 1500);
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms !== r0.out_ms, { timeout: 5_000 });
    await browser.pause(1000);
    await (await $('[data-testid="film-trim-undo"]')).click();
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms === r0.out_ms, { timeout: 5_000, timeoutMsg: "undo did not restore the end" });
    expect((await rows(projectId))[B].in_ms).toBe(r0.in_ms);
    await browser.pause(1000);
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(false);
    expect(await stripUndoText()).toBeNull();
  });

  it("a quick flick of the handle saves where it was released, and a second click after a drag still works", async () => {
    const r0 = (await rows(projectId))[B];
    await trimTo(projectId, B, "in", (r0.in_ms ?? 0) + 800, undefined, 0);
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - ((r0.in_ms ?? 0) + 800)) < TOL_MS,
      { timeout: 5_000, timeoutMsg: "flick was not saved at the release point" });
    // The click that follows a handle drag is swallowed: but the next real click is not.
    await browser.pause(1200);
    await selectCut(0);
    expect(await handlesOnTile(0)).toBe(true);
    await selectCut(1);
    expect(await handlesOnTile(1)).toBe(true);
  });

  it("a drag whose pointer capture is lost with the button still down carries on and is saved", async () => {
    // This driver drops the capture, on any element, when a move is sent in a second command: a
    // dependable way to make a loss that could otherwise throw the owner's drag away.
    await browser.pause(1000);
    const r0 = (await rows(projectId))[B];
    const box = (await handleBox("in"))!;
    const info = await stripInfo();
    const cx = Math.round(box.left + box.width / 2), cy = Math.round(box.top + box.height / 2);
    const toX = Math.round(cx - 600 * info.pxPerMs);
    const mouse = () => browser.action("pointer", { id: "hand", parameters: { pointerType: "mouse" } } as any);
    await mouse().move({ x: cx, y: cy, origin: "viewport" }).down().move({ x: cx - 5, y: cy, origin: "viewport" }).pause(100).perform(true);
    await mouse().move({ x: toX, y: cy, origin: "viewport" }).pause(100).up().perform();
    const log: string[] = await browser.execute(() => (window as any).__ptr);
    const lostAt = log.findIndex((e) => e.startsWith("lostpointercapture") && e.includes(" b1 "));
    expect(lostAt).toBeGreaterThan(-1); // precondition: the capture really was lost mid-drag
    const want = (r0.in_ms ?? 0) - 600;
    await browser.waitUntil(async () => Math.abs(((await rows(projectId))[B].in_ms ?? 0) - want) < TOL_MS,
      { timeout: 5_000, timeoutMsg: "the drag was thrown away when the capture was lost" });
    await browser.pause(800);
    await (await $('[data-testid="film-trim-undo"]')).click(); // back as it was for the next test
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms === r0.in_ms, { timeout: 5_000 });
    await browser.pause(1000);
  });

  it("dragging B's start while the player shows A rests on B's new first frame, then Play continues in B", async () => {
    await browser.pause(1000);
    await (await $('[data-testid="trim-film-prev"]')).click(); // the player moves to A; B stays selected
    await browser.waitUntil(async () => (await shown())?.id === A, { timeout: 8_000, timeoutMsg: "the player never moved to A" });
    for (const v of await filmVideos()) expect(v.paused).toBe(true);
    expect(await handlesOnTile(1)).toBe(true);
    const r0 = (await rows(projectId))[B];
    // Released at once, before B can have shown.
    await trimTo(projectId, B, "in", (r0.in_ms ?? 0) - 600, undefined, 30);
    await browser.waitUntil(async () => (await rows(projectId))[B].in_ms !== r0.in_ms, { timeout: 5_000, timeoutMsg: "second trim never saved" });
    const newIn = (await rows(projectId))[B].in_ms ?? 0;
    await browser.pause(2500); // long enough for an abandoned load to have shown itself
    await waitRest(B, 5000, newIn, "start drag while the player showed A");
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(async () => (await filmMs()) > 5400, { timeout: 8_000, timeoutMsg: "playback did not continue" });
    const playing = (await filmVideos()).find((v) => v.visible && !v.paused);
    expect(playing?.id).toBe(B);
    expect(Math.abs(playing!.t - (newIn + ((await filmMs()) - 5000)))).toBeLessThan(500);
    await (await $('[data-testid="trim-playpause"]')).click();
  });

  it("a drag started while the film is playing pauses it and ends paused", async () => {
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.pause(700);
    expect((await filmVideos()).some((v) => v.visible && !v.paused)).toBe(true); // precondition: really playing
    const r0 = (await rows(projectId))[B];
    const out0 = r0.out_ms ?? r0.duration_ms;
    await dragEdge("out", -700, async () => {
      for (const v of await filmVideos()) expect(v.paused).toBe(true);
    });
    await browser.waitUntil(async () => ((await rows(projectId))[B].out_ms ?? (await rows(projectId))[B].duration_ms) !== out0, { timeout: 5_000, timeoutMsg: "end change never saved" });
    const r1 = (await rows(projectId))[B];
    const bEnd = 5000 + ((r1.out_ms ?? r1.duration_ms) - (r1.in_ms ?? 0));
    await waitRest(B, bEnd - REST_FRAME_MS, (r1.out_ms ?? r1.duration_ms) - REST_FRAME_MS, "drag started while playing");
    await browser.pause(1200);
    for (const v of await filmVideos()) expect(v.paused).toBe(true); // and it stays paused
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
    await selectCut(1);
    await browser.pause(1500);
    // Leave an undo step behind for the failed-save test.
    await trimTo(projectId, B, "out", (rB.out_ms ?? dur) - 700);
    await browser.waitUntil(async () => (await rows(projectId))[B].out_ms !== rB.out_ms, { timeout: 5_000 });
    await browser.pause(1000);
  });

  it("an end drag on the film's last cut rests on its last frame; Play then does what it does at the end of the film", async () => {
    await selectCut(2);
    const c0 = (await rows(projectId))[C];
    await trimTo(projectId, C, "out", (c0.out_ms ?? c0.duration_ms) - 1500);
    await browser.waitUntil(async () => (await rows(projectId))[C].out_ms !== c0.out_ms, { timeout: 5_000, timeoutMsg: "end change on the last cut never saved" });
    const c1 = (await rows(projectId))[C];
    const rB = (await rows(projectId))[B];
    const cStart = 5000 + ((rB.out_ms ?? rB.duration_ms) - (rB.in_ms ?? 0));
    const total = cStart + ((c1.out_ms ?? c1.duration_ms) - (c1.in_ms ?? 0));
    await waitRest(C, total - REST_FRAME_MS, (c1.out_ms ?? c1.duration_ms) - REST_FRAME_MS, "end drag on the last cut");
    await (await $('[data-testid="trim-playpause"]')).click();
    // The last frame plays out and the film stops at its end, still on C.
    await browser.waitUntil(async () => (await filmVideos()).every((v) => v.paused), { timeout: 6_000, timeoutMsg: "the film did not stop at its end" });
    expect((await shown())!.id).toBe(C);
    expect(await filmMs()).toBeGreaterThan(total - 120);
    await selectCut(1);
    // Leave an undo step behind for the failed-save test.
    await trimTo(projectId, B, "out", ((await rows(projectId))[B].out_ms ?? dur) - 400);
    await browser.pause(1500);
  });

  it("dragging the middle of a tile reorders the film: it trims nothing, and the handles hide meanwhile", async () => {
    await selectCut(0); // the tile that is dragged is the selected one, so its handles are in play
    const r0 = await rows(projectId);
    const order = (r: Record<string, any>) => [A, B, C].sort((x, y) => r[x].sort_order - r[y].sort_order);
    expect(order(r0)).toEqual([A, B, C]);
    const noOrder = (r: any) => { const { sort_order: _so, ...rest } = pick(r) as any; return rest; };
    const dragMiddle = async (from: number, to: number) => {
      const t = await tileRects();
      const y = Math.round(t[from].top + t[from].height / 2);
      const x0 = Math.round(t[from].left + t[from].width / 2), x1 = Math.round(t[to].left + t[to].width / 2);
      const hand = () => browser.action("pointer", { id: "hand", parameters: { pointerType: "mouse" } } as any);
      let act = hand().move({ x: x0, y, origin: "viewport" }).down();
      for (let i = 1; i <= 10; i++) act = act.move({ x: Math.round(x0 + ((x1 - x0) * i) / 10), y, origin: "viewport", duration: 40 });
      await act.pause(150).perform(true);
      try {
        expect(await handleBox("in")).toBeNull();
        expect(await handleBox("out")).toBeNull();
      } finally {
        await hand().up().perform();
      }
      await browser.pause(800);
    };
    await dragMiddle(0, 1);
    const r1 = await rows(projectId);
    expect(order(r1)).toEqual([B, A, C]);
    for (const id of [A, B, C]) expect(noOrder(r1[id])).toEqual(noOrder(r0[id]));
    await dragMiddle(1, 0);
    const r2 = await rows(projectId);
    expect(order(r2)).toEqual([A, B, C]);
    for (const id of [A, B, C]) expect(noOrder(r2[id])).toEqual(noOrder(r0[id]));
  });

  it("a failed save shows an error, puts the cut back and keeps the undo step", async () => {
    // A real failure: cut C is removed from the database behind the app's back, so its save
    // returns "Clip not found". (Tauri's invoke cannot be replaced from a test.)
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(true);
    await selectCut(2);
    expect(await handlesOnTile(2)).toBe(true);
    await browser.pause(1000);
    const cRow = (await rows(projectId))[C];
    const rectsBefore = await tileRects();
    await invokeCmd("delete_clip_cmd", { clipId: C });
    await dragEdge("in", 2000 - (cRow.in_ms ?? 0)); // the row is gone, so by a fixed amount
    await browser.waitUntil(async () => (await browser.execute(() => document.body.textContent ?? "")).includes("Could not save the trim"),
      { timeout: 5_000, timeoutMsg: "no error shown" });
    await browser.pause(600);
    expect(await (await $('[data-testid="strip-delta"]')).isExisting()).toBe(false);
    expect((await $$('[data-testid="filmstrip-clip"]')).length).toBe(3);
    expect(await tileRects()).toEqual(rectsBefore); // the cut is back as it was
    expect(await (await $('[data-testid="film-trim-undo"]')).isExisting()).toBe(true);
    expect((await rows(projectId))[B].in_ms).not.toBeNull(); // B untouched
  });

  it("music settings are unchanged", async () => {
    expect(await readRenderPref(projectId, "sound")).toEqual(soundBefore);
  });
});

/**
 * A cut whose source clip was removed from the project is itself Clip view's selected clip, so Clip
 * view holds its own copy of the points. Also: a 0.5 s cut between crossfades plays in the preview,
 * and an end drag in a crossfade film rests inside the trimmed cut.
 */
describe("Trim a cut whose source was removed, and a 0.5 s cut between transitions (#42)", () => {
  let pid = "";
  let cuts: string[] = [];
  let durB = 0;

  before(async () => {
    const made: any = await browser.execute(async () => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      const metas: any[] = await invoke("scan_folder", { folderPath: "C:\\clips\\samples" });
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
    const timeline: string[] = []; // printed only if the film never gets past the short cut
    while (Date.now() - t0 < 14_000) {
      const vs = await filmVideos();
      for (const v of vs) if (v.visible && !v.paused) seen.add(v.id);
      const ms = await filmMs();
      timeline.push(`${Date.now() - t0}:${ms} ${vs.map((v) => `${cuts.indexOf(v.id)}${v.visible ? "*" : ""}${v.paused ? "P" : ">"}${Math.round(v.t)}`).join(" ")}`);
      if (ms > 6500) break;
    }
    if ((await filmMs()) <= 6000) {
      const media = await browser.execute(() => ["a", "b"].map((x) => {
        const v = document.querySelector(`[data-testid="trim-film-video-${x}"]`) as HTMLVideoElement;
        return { x, ready: v.readyState, seeking: v.seeking, err: v.error?.message ?? null, errored: v.dataset.errored ?? null, net: v.networkState };
      }));
      console.log(`[trim-film] short cut stuck: ${timeline.filter((_, i) => i % 6 === 0 || i > timeline.length - 4).join(" | ")} media=${JSON.stringify(media)}`);
    }
    await (await $('[data-testid="trim-playpause"]')).click();
    expect(await filmMs()).toBeGreaterThan(6000);
    expect(cuts.slice(0, 3).filter((c) => seen.has(c))).toEqual(cuts.slice(0, 3));
  });

  it("with a crossfade, an end drag rests in the trimmed cut where the fade begins, and Play crosses to the next cut", async () => {
    await selectCut(0);
    const r0 = (await rows(pid))[cuts[0]];
    await trimTo(pid, cuts[0], "out", (r0.out_ms ?? r0.duration_ms) - 1000);
    await browser.waitUntil(async () => (await rows(pid))[cuts[0]].out_ms !== r0.out_ms, { timeout: 5_000, timeoutMsg: "end change never saved" });
    const r1 = (await rows(pid))[cuts[0]];
    const newOut = r1.out_ms ?? r1.duration_ms;
    await browser.pause(1500);
    // The tile's stamp is its ruler length (full length minus the fade into the next cut): the cut starts at 0.
    const onRuler = (await tileStamps())[0];
    expect(onRuler).toBeLessThanOrEqual(newOut - (r1.in_ms ?? 0));
    await browser.waitUntil(async () => {
      const vs = await filmVideos();
      const vis = vs.find((v) => v.visible);
      return !!vis && vis.id === cuts[0] && vs.every((v) => v.paused) && Math.abs((await filmMs()) - (onRuler - REST_FRAME_MS)) < 150;
    }, { timeout: 9_000, interval: 250, timeoutMsg: "the player never rested at the end of the trimmed cut" });
    const vis = (await shown())!;
    expect(vis.id).toBe(cuts[0]); // the trimmed cut, not the next one
    expect(vis.t).toBeLessThan(newOut);
    expect(vis.t).toBeGreaterThan((r1.in_ms ?? 0) + 1000);
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(async () => (await filmVideos()).some((v) => v.visible && !v.paused && v.id === cuts[1]) || (await filmMs()) > onRuler + 600,
      { timeout: 8_000, timeoutMsg: "playback never crossed to the next cut" });
    await (await $('[data-testid="trim-playpause"]')).click();
  });

  it("Clip view holding that cut does not put the old trim back", async () => {
    await (await $('[data-testid="trim-viewmode-clip"]')).click();
    await browser.pause(800);
    await (await $$('[data-testid="filmstrip-clip"]'))[1].click(); // no source clip: the cut itself is selected
    await browser.pause(1000);
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(2000);
    await selectCut(1); // a 0.5 s tile: the strip zooms in to give it workable handles
    await browser.pause(1500);
    await trimTo(pid, cuts[1], "in", 2000);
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
    await selectCut(1);
    await browser.pause(1500);
    await trimTo(pid, cuts[1], "in", 2400); // saves, and rests on the cut itself
    await browser.waitUntil(async () => Math.abs(((await rows(pid))[cuts[1]].in_ms ?? 0) - 2400) < TOL_MS, { timeout: 5_000 });
    await browser.pause(1500);
    await (await $('[data-testid="trim-film-prev"]')).click(); // the player moves to the cut before; the selection stays
    await browser.waitUntil(async () => (await shown())?.id === cuts[0], { timeout: 8_000, timeoutMsg: "the player never moved to the cut before" });
    // One instant move, made before the cut can have loaded; then no further pointer moves.
    const box = (await handleBox("in"))!;
    const info = await stripInfo();
    const cx = Math.round(box.left + box.width / 2), cy = Math.round(box.top + box.height / 2);
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ x: cx, y: cy, origin: "viewport" }).down()
      .move({ x: Math.round(cx + 400 * info.pxPerMs), y: cy, origin: "viewport", duration: 0 }).perform(true);
    await browser.pause(3000);
    const sh = (await filmVideos()).find((v) => v.visible);
    expect(sh?.id).toBe(cuts[1]);
    const from = (await rows(pid))[cuts[1]].in_ms ?? 0; // where the first drag really landed
    expect(Math.abs(sh!.t - (from + 400))).toBeLessThan(TOL_MS);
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

/** A card placed in the film is not touched by trimming a cut next to it. */
describe("Trimming a cut leaves a placed card alone (#42)", () => {
  let pid = "";
  let cuts: string[] = [];
  const CARD = { id: "e2e-trim-card", text: "Trim card", subtitle: "", color: "#1a1a2e", animation: "none" };

  before(async () => {
    const made = await makeFilm("Trim Card E2E", 3, [
      { src: 0, inMs: 1000, outMs: 6000 }, { src: 1, inMs: 1000, outMs: 6000 }, { src: 2, inMs: 1000, outMs: 6000 },
    ]);
    pid = made.id; cuts = made.cutIds;
    await seedRenderPrefs(pid, {
      transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false },
      cards: [{ ...CARD, beforeClipId: cuts[2] }],
    });
    await openFilmView(pid);
    await browser.waitUntil(async () => (await $$('[data-testid="filmstrip-clip"]')).length === 3, { timeout: 10_000 });
  });

  it("the card, its place and the other cuts are unchanged after a trim", async () => {
    const cardsBefore = await readRenderPref(pid, "cards");
    expect(cardsBefore).toContain("e2e-trim-card");
    const cardTile = await $('[data-testid="filmstrip-card-e2e-trim-card"]');
    expect(await cardTile.isExisting()).toBe(true);
    const r0 = await rows(pid);
    await selectCut(1);
    await trimTo(pid, cuts[1], "out", 4500);
    await browser.waitUntil(async () => Math.abs(((await rows(pid))[cuts[1]].out_ms ?? 0) - 4500) < TOL_MS, { timeout: 5_000, timeoutMsg: "end change never saved" });
    await browser.pause(1000);
    expect(await readRenderPref(pid, "cards")).toEqual(cardsBefore);
    const r1 = await rows(pid);
    for (const id of Object.keys(r0).filter((k) => k !== cuts[1])) expect(pick(r1[id])).toEqual(pick(r0[id]));
    expect(r1[cuts[1]].in_ms).toBe(r0[cuts[1]].in_ms);
    // Still between cut 2 and cut 3 on the strip.
    const order: string[] = await browser.execute(() =>
      Array.from(document.querySelectorAll('[data-testid="filmstrip-clip"], [data-testid^="filmstrip-card-"]'))
        .map((t) => (t.getAttribute("data-testid") ?? "").startsWith("filmstrip-card-") ? "card" : "clip"));
    expect(order).toEqual(["clip", "clip", "card", "clip"]);
  });

  it("with an opening card, Play after trimming the first cut's start goes on in that cut, not back to the card", async () => {
    await seedRenderPrefs(pid, { cards: [{ ...CARD, beforeClipId: cuts[0] }] });
    await openFilmView(pid);
    await selectCut(0);
    const cardMs = await filmMs(); // the first cut starts where the card ends
    expect(cardMs).toBeGreaterThan(500); // precondition: there is a card before it
    await trimTo(pid, cuts[0], "in", 2000);
    await browser.waitUntil(async () => Math.abs(((await rows(pid))[cuts[0]].in_ms ?? 0) - 2000) < TOL_MS, { timeout: 5_000, timeoutMsg: "start change never saved" });
    await waitRest(cuts[0], cardMs, (await rows(pid))[cuts[0]].in_ms ?? 0, "first cut after a card");
    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.pause(1200);
    expect(await (await $('[data-testid="trim-card-hold"]')).isExisting()).toBe(false);
    expect((await filmVideos()).some((v) => v.visible && !v.paused && v.id === cuts[0])).toBe(true);
    expect(await filmMs()).toBeGreaterThan(cardMs + 300);
    await (await $('[data-testid="trim-playpause"]')).click();
    // Nothing selected and back at the top: the card still plays first.
    await openFilmView(pid);
    await (await $('[data-testid="trim-playpause"]')).click();
    await (await $('[data-testid="trim-card-hold"]')).waitForExist({ timeout: 3_000 });
    await (await $('[data-testid="trim-playpause"]')).click();
  });
});

/**
 * A film of 25 cuts (two of 0.5 s) cut from 64 source rows. create_project accepts the same file
 * for several rows (no uniqueness on local_path), so the 64 rows repeat the available clips.
 */
describe("Trim in a large film: 25 cuts from 64 clips (#42)", () => {
  let pid = "";
  let cuts: string[] = [];
  const SHORT = [5, 18];
  let winBefore: { width: number; height: number } | null = null;

  before(async () => {
    // 25 cuts at the 40 px minimum need a strip of about 1054 px: give the QA window the width of a normal screen.
    winBefore = await browser.getWindowSize();
    await browser.setWindowSize(1600, Math.max(winBefore.height, 900));
    await browser.pause(800);
    const specs = Array.from({ length: 25 }, (_, k) => {
      const inMs = 500 + (k % 3) * 500;
      const len = SHORT.includes(k) ? 500 : 1500 + ((k * 7) % 10) * 400; // 1.5 .. 5.1 s, two of 0.5 s
      return { src: k * 2, inMs, outMs: inMs + len };
    });
    const made = await makeFilm("Trim Large Film E2E", 64, specs);
    pid = made.id; cuts = made.cutIds;
    await seedRenderPrefs(pid, { transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false } });
    await openFilmView(pid);
    await browser.waitUntil(async () => (await $$('[data-testid="filmstrip-clip"]')).length === 25, { timeout: 15_000, timeoutMsg: "the 25 cuts never showed" });
    await browser.pause(800);
  });

  after(async () => {
    if (winBefore) await browser.setWindowSize(winBefore.width, winBefore.height);
  });

  it("the project has 25 cuts and 64 source rows", async () => {
    const r = await rows(pid);
    expect(Object.values(r).filter((c: any) => c.include === 1).length).toBe(25);
    expect(Object.values(r).filter((c: any) => c.include === 0).length).toBe(64);
  });

  it("Fit shows all 25 cuts without scrolling, short ones included", async () => {
    const info = await stripSettled();
    expect(info.autoFit).toBe(true);
    const tiles = await tileRects();
    expect(tiles.length).toBe(25);
    const needed = 25 * (40 + 2) + 4; // 25 minimum-width tiles with their gaps and the row's border
    expect(info.clientWidth).toBeGreaterThanOrEqual(needed); // precondition: the window is wide enough
    expect(info.scrollWidth).toBeLessThanOrEqual(info.clientWidth);
    for (const t of tiles) {
      expect(t.left).toBeGreaterThanOrEqual(info.left - 0.5);
      expect(t.right).toBeLessThanOrEqual(info.right + 0.5);
    }
    const stamps = await tileStamps();
    expect(stamps.filter((s) => s === 500).length).toBe(2);
  });

  it("a 0.5 s cut can be clicked from the whole-film view, gets both handles on screen, and can be lengthened", async () => {
    const r0 = await rows(pid);
    const stamps = await tileStamps();
    expect(stamps[SHORT[0]]).toBe(500); // precondition: cut 6 is one of the 0.5 s cuts
    const overview = await stripInfo();
    expect(overview.autoFit).toBe(true);
    await selectCut(SHORT[0]);
    const zoomed = await stripSettled();
    expect(zoomed.autoFit).toBe(false);
    expect(zoomed.pxPerMs).toBeGreaterThan(overview.pxPerMs);
    expect(await (await $('[data-testid="strip-fit"]')).isExisting()).toBe(true);
    const tiles = await tileRects();
    expect(tiles[SHORT[0]].width).toBeGreaterThanOrEqual(50); // a workable size now
    // Both handles are fully inside the visible strip.
    for (const side of ["in", "out"] as const) {
      const h = (await handleBox(side))!;
      expect(h.left).toBeGreaterThanOrEqual(zoomed.left);
      expect(h.right).toBeLessThanOrEqual(zoomed.right);
    }
    // Lengthen it by one second from its end.
    const id = cuts[SHORT[0]];
    await dragEdge("out", 1000);
    await browser.waitUntil(async () => Math.abs(((await rows(pid))[id].out_ms ?? 0) - ((r0[id].out_ms ?? 0) + 1000)) < TOL_MS,
      { timeout: 5_000, timeoutMsg: "the 0.5 s cut was never lengthened" });
    const r1 = await rows(pid);
    expect(r1[id].in_ms).toBe(r0[id].in_ms);
    for (const k of Object.keys(r0).filter((c) => c !== id)) expect(pick(r1[k])).toEqual(pick(r0[k]));
    await browser.pause(800);
    // The cut and its handles are still in view afterwards.
    const after = await stripSettled();
    const t2 = await tileRects();
    expect(t2[SHORT[0]].left).toBeGreaterThanOrEqual(after.left - 0.5);
    expect(t2[SHORT[0]].right).toBeLessThanOrEqual(after.right + 0.5);
    for (const side of ["in", "out"] as const) {
      const h = (await handleBox(side))!;
      expect(h.left).toBeGreaterThanOrEqual(after.left);
      expect(h.right).toBeLessThanOrEqual(after.right);
    }
  });

  it("the other 0.5 s cut can be selected and trimmed too, and Fit whole film goes back to the overview", async () => {
    const r0 = await rows(pid);
    const id = cuts[SHORT[1]];
    await selectCut(SHORT[1]);
    await dragEdge("in", -300); // 0.3 s earlier: longer
    await browser.waitUntil(async () => (await rows(pid))[id].in_ms !== r0[id].in_ms, { timeout: 5_000, timeoutMsg: "the second 0.5 s cut was never trimmed" });
    const r1 = await rows(pid);
    expect((r1[id].out_ms ?? 0) - (r1[id].in_ms ?? 0)).toBeGreaterThan(700);
    await (await $('[data-testid="strip-fit"]')).click();
    const info = await stripSettled();
    expect(info.autoFit).toBe(true);
    expect(info.scrollLeft).toBe(0);
    expect(await (await $('[data-testid="strip-fit"]')).isExisting()).toBe(false);
  });
});

/** Two more sizes: a film too long for the strip at 8 px per second, and one with too many cuts to ever fit. */
describe("Trim in a long film and in one with very many cuts (#42)", () => {
  const open = async (name: string, n: number, lenMs: number) => {
    const made = await makeFilm(name, n, Array.from({ length: n }, (_, k) => ({ src: k, inMs: 300, outMs: 300 + lenMs })));
    await seedRenderPrefs(made.id, { transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false } });
    await openFilmView(made.id);
    await browser.waitUntil(async () => (await $$('[data-testid="filmstrip-clip"]')).length === n, { timeout: 15_000, timeoutMsg: `the ${n} cuts never showed` });
    await browser.pause(800);
    return made;
  };
  const handlesInView = async (label: string) => {
    const info = await stripSettled();
    for (const side of ["in", "out"] as const) {
      const h = (await handleBox(side))!;
      console.log(`[trim-film] ${label} ${side}: ${Math.round(h.left)}..${Math.round(h.right)} in ${info.left}..${info.right}`);
      expect(h.left).toBeGreaterThanOrEqual(info.left);
      expect(h.right).toBeLessThanOrEqual(info.right);
    }
  };

  it("a film too long for the strip at 8 px per second is shown whole", async () => {
    // Sized from this window's strip: more 8.4 s cuts than 8 px per second can show, few enough for 40 px tiles.
    const len = 8400;
    const cw = (await stripInfo()).clientWidth;
    const n = Math.floor(cw / (len * 0.008)) + 2;
    console.log(`[trim-film] long film: ${n} cuts of ${len} ms in a ${cw} px strip`);
    await open("Trim Long Film E2E", n, len);
    const info = await stripSettled();
    expect(n * len * 0.008).toBeGreaterThan(info.clientWidth); // precondition: too long at 8 px per second
    expect(n * 42 + 12).toBeLessThanOrEqual(info.clientWidth); // and its 40 px tiles do fit
    expect(info.autoFit).toBe(true);
    expect(info.scrollWidth).toBeLessThanOrEqual(info.clientWidth);
    await selectCut(n - 1);
    await handlesInView("long film, last cut");
  });

  it("with too many cuts to fit, a half-hidden cut comes into view on a click and stays there after a trim; the wheel does nothing mid-drag", async () => {
    const n = 45;
    const made = await open("Trim Many Cuts E2E", n, 7000);
    const info = await stripSettled();
    expect(info.autoFit).toBe(true);
    expect(info.scrollWidth).toBeGreaterThan(info.clientWidth + 100); // precondition: part of it is off screen
    const rects = await tileRects();
    const half = Math.floor(n / 2);
    // Scroll so that this cut, from the middle of the film, shows only its first 20 px at the right edge.
    await browser.execute((d: number) => {
      ((document.querySelector('[data-testid="sticky-filmstrip"]') as HTMLElement).firstElementChild as HTMLElement).scrollLeft += d;
    }, rects[half].left + 20 - info.right);
    await browser.pause(300);
    const t = (await tileRects())[half];
    expect(t.right).toBeGreaterThan(info.right); // precondition: cut off by the edge
    await browser.action("pointer", { parameters: { pointerType: "mouse" } })
      .move({ x: Math.round(t.left + 12), y: Math.round(t.top + t.height / 2), origin: "viewport" }).down().up().perform();
    await browser.waitUntil(async () => handlesOnTile(half), { timeout: 5_000, timeoutMsg: "the click did not select the cut" });
    await handlesInView("many cuts, after the click");
    await dragEdge("out", 1000, async () => {
      const before = await stripInfo();
      const label = await (await $('[data-testid="strip-delta"]')).getText();
      await browser.execute(() => {
        const sc = (document.querySelector('[data-testid="sticky-filmstrip"]') as HTMLElement).firstElementChild!;
        for (const ctrlKey of [false, true]) sc.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, ctrlKey, bubbles: true, cancelable: true }));
      });
      await browser.pause(200);
      const after = await stripInfo();
      expect(after.scrollLeft).toBe(before.scrollLeft);
      expect(after.pxPerMs).toBe(before.pxPerMs);
      expect(await (await $('[data-testid="strip-delta"]')).getText()).toBe(label);
    });
    await browser.waitUntil(async () => ((await rows(made.id))[made.cutIds[half]].out_ms ?? 0) > 7900, { timeout: 5_000, timeoutMsg: "end change never saved" });
    await browser.pause(800);
    await handlesInView("many cuts, after the trim");
  });
});
