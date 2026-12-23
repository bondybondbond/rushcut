/**
 * Media-pass spec: the thumbnail / waveform pass runs once per need, at low priority, and
 * leaving or re-entering Trim does not redo it.
 * Runs in the isolated QA app: pnpm test:e2e:qa:media
 * Requires C:\clips\samples\ to hold at least 3 clips of 9 s or more; ffmpeg on PATH.
 *
 * Project: 3 real clips (clip 2's stored picture is replaced by an oversized one, clip 3's by null)
 * plus one generated 0.5 s clip. Pass lines come from %TEMP%\rushcut\proxy-bg.log.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { trackTestProject } from "./helpers/testProjects";
import { seedRenderPrefs } from "./helpers/renderPrefs";

const LEGACY_MAX = 100_000;
const LOG_PATH = path.join(os.tmpdir(), "rushcut", "proxy-bg.log");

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

/** All lines appended to the log after `offset`. */
function readLogSince(offset: number): string[] {
  if (!fs.existsSync(LOG_PATH)) return [];
  const size = fs.statSync(LOG_PATH).size;
  if (size <= offset) return [];
  const fd = fs.openSync(LOG_PATH, "r");
  try {
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    return buf.toString("utf8").split(/\r?\n/);
  } finally {
    fs.closeSync(fd);
  }
}

const logSize = (): number => (fs.existsSync(LOG_PATH) ? fs.statSync(LOG_PATH).size : 0);

/** Lines of the pass log appended after `offset` that mention this project. */
function logLinesSince(offset: number, projectId: string): string[] {
  if (!fs.existsSync(LOG_PATH)) return [];
  const size = fs.statSync(LOG_PATH).size;
  if (size <= offset) return [];
  const fd = fs.openSync(LOG_PATH, "r");
  try {
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    return buf.toString("utf8").split(/\r?\n/).filter((l) => l.includes(projectId));
  } finally {
    fs.closeSync(fd);
  }
}

const isJpegSmall = (t: unknown): boolean =>
  typeof t === "string" && t.startsWith("data:image/jpeg;base64,") && t.length > 100 && t.length < LEGACY_MAX;

describe("Media pass (thumbnails and waveforms)", () => {
  let projectId = "";
  let shortDir = "";
  let srcIds: string[] = []; // source rows in name order: real1, real2, real3, short
  let cutId = "";
  let cutThumb = "";
  let offset = 0;

  before(async () => {
    await browser.waitUntil(async () => {
      try { return /\/(upload|library|trimmer|arrange|sound)\b/.test(await browser.getUrl()); } catch { return false; }
    }, { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" });
    await browser.pause(400);

    // One 0.5 s clip with a single key frame, in a fresh temp folder.
    shortDir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-media-pass-"));
    const gen = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=0.5:size=640x360:rate=25",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "250",
      path.join(shortDir, "zz_short.mp4"),
    ]);
    if (gen.status !== 0) throw new Error("ffmpeg could not generate the short clip");

    const metas: any[] = await browser.execute(async (shortFolder: string) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      const real: any[] = await invoke("scan_folder", { folderPath: "C:\\clips\\samples" });
      const short: any[] = await invoke("scan_folder", { folderPath: shortFolder });
      return [...real.filter((m) => m.duration_ms >= 9000).slice(0, 3), ...short];
    }, shortDir);
    if (metas.length !== 4) throw new Error(`need 3 clips of 9 s or more in C:\\clips\\samples plus the short clip, got ${metas.length}`);

    // (a) the scan stores a small picture for every clip, the short one included.
    for (const m of metas) expect(isJpegSmall(m.thumbnail_data)).toBe(true);

    const id: string | null = await browser.execute(async (use: any[]) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      return invoke("create_project", { name: "Media Pass E2E", clips: use.map((m: any, i: number) => ({
        filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
        width: m.width, height: m.height, has_audio: m.has_audio,
        // clip 2: an old full-size picture; clip 3: none. Both must be healed by the first pass.
        thumbnail_data: i === 1 ? "data:image/jpeg;base64," + "A".repeat(200000) : i === 2 ? null : (m.thumbnail_data ?? null) })) });
    }, metas);
    trackTestProject(id);
    if (!id) throw new Error("create_project returned no id");
    projectId = id;

    const r = await rows(projectId);
    const src = Object.values(r).filter((c: any) => c.include === 0)
      .sort((x: any, y: any) => x.sort_order - y.sort_order || String(x.id).localeCompare(String(y.id)));
    srcIds = src.map((c: any) => c.id);
    // Preconditions: four source rows, the planted pictures are really in the DB.
    expect(srcIds.length).toBe(4);
    const byFile = (n: number) => src.find((c: any) => c.local_path === metas[n].local_path) as any;
    srcIds = [0, 1, 2, 3].map((n) => byFile(n).id);
    expect((r[srcIds[1]].thumbnail_data ?? "").length).toBeGreaterThan(LEGACY_MAX);
    expect(r[srcIds[2]].thumbnail_data ?? null).toBeNull();
    expect(isJpegSmall(r[srcIds[0]].thumbnail_data)).toBe(true);
    expect(isJpegSmall(r[srcIds[3]].thumbnail_data)).toBe(true);

    // One cut from real clip 1 at 1.5 s; its own picture comes from regenerate_thumbnail_at_cmd,
    // the path trim-film uses.
    cutId = (await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: srcIds[0], inMs: 1500, outMs: 4000 })).id;
    await invokeCmd("regenerate_thumbnail_at_cmd", { projectId, clipId: cutId, localPath: metas[0].local_path, atMs: 1500 });
    await browser.waitUntil(async () => {
      const rr = await rows(projectId);
      return isJpegSmall(rr[cutId].thumbnail_data) && rr[cutId].thumbnail_data !== rr[srcIds[0]].thumbnail_data;
    }, { timeout: 30_000, interval: 500, timeoutMsg: "the cut never got its own picture" });
    cutThumb = (await rows(projectId))[cutId].thumbnail_data;

    await seedRenderPrefs(projectId, {
      transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false },
    });
  });

  after(async () => {
    try { if (shortDir) fs.rmSync(shortDir, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it("(a) after the scan all four clips have a small picture", async () => {
    const r = await rows(projectId);
    expect(isJpegSmall(r[srcIds[0]].thumbnail_data)).toBe(true);
    expect(isJpegSmall(r[srcIds[3]].thumbnail_data)).toBe(true);
    expect(isJpegSmall(r[cutId].thumbnail_data)).toBe(true);
  });

  it("(b) the first open of Trim runs exactly one pass that heals the pictures and fills waveforms", async () => {
    offset = logSize();
    await browser.execute((pid: string) => {
      window.history.pushState({}, "", `/trimmer/${pid}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, projectId);
    await (await $('[data-testid="trim-viewmode-film"]')).waitForExist({ timeout: 20_000 });

    await browser.waitUntil(() => logLinesSince(offset, projectId).some((l) => l.includes("[MEDIA] pass-done")),
      { timeout: 120_000, interval: 1000, timeoutMsg: "no [MEDIA] pass-done line" });
    const lines = logLinesSince(offset, projectId);
    expect(lines.filter((l) => l.includes("[MEDIA] pass-start")).length).toBe(1);
    expect(lines.filter((l) => l.includes("[MEDIA] pass-done")).length).toBe(1);

    const r = await rows(projectId);
    for (const id of srcIds) {
      expect(isJpegSmall(r[id].thumbnail_data)).toBe(true);
      if (r[id].has_audio) expect(typeof r[id].waveform_data === "string" && r[id].waveform_data.length > 0).toBe(true);
    }
    // The cut keeps its own picture.
    expect(r[cutId].thumbnail_data).toBe(cutThumb);
    expect(r[cutId].thumbnail_data).not.toBe(r[srcIds[0]].thumbnail_data);

    // The proxy batch that follows the pass must be done before the leave test (a running batch
    // makes a second call return early).
    await browser.waitUntil(async () => (await rows(projectId))[cutId].proxy_status === "done",
      { timeout: 360_000, interval: 3000, timeoutMsg: "the cut's proxy never finished" });
    await browser.pause(3000);
  });

  it("(c) leaving Trim by the Arrange tab runs a pass with nothing to do, and a low-priority proxy batch", async () => {
    offset = logSize();
    await (await $('[data-testid="tab-arrange"]')).click();
    await browser.waitUntil(async () => /\/arrange\//.test(await browser.getUrl()), { timeout: 10_000 });
    await browser.waitUntil(() => logLinesSince(offset, projectId).some((l) => l.includes("[MEDIA] pass-done")),
      { timeout: 60_000, interval: 500, timeoutMsg: "leaving Trim started no pass" });
    const lines = logLinesSince(offset, projectId);
    const starts = lines.filter((l) => l.includes("[MEDIA] pass-start"));
    expect(starts.length).toBe(1);
    expect(lines.some((l) => l.includes("[MEDIA] pass-done") && l.includes("thumbs=0/0") && l.includes("waves=0/0"))).toBe(true);
    await browser.waitUntil(() => logLinesSince(offset, projectId).some((l) => l.includes("[PROXY_BG] batch-start") && l.includes("low_priority=true")),
      { timeout: 30_000, interval: 500, timeoutMsg: "no low-priority proxy batch-start" });
    // The pass left the cut's own picture alone.
    expect((await rows(projectId))[cutId].thumbnail_data).toBe(cutThumb);
  });

  it("(d) coming back to Trim starts no new pass", async () => {
    await browser.pause(3000);
    offset = logSize();
    await (await $('[data-testid="tab-trim"]')).click();
    await browser.waitUntil(async () => /\/trimmer\//.test(await browser.getUrl()), { timeout: 10_000 });
    await browser.pause(5000);
    expect(logLinesSince(offset, projectId).filter((l) => l.includes("[MEDIA] pass-start")).length).toBe(0);
  });

  it("(e) the cut still has its own picture, different from its source's", async () => {
    const r = await rows(projectId);
    expect(r[cutId].thumbnail_data).toBe(cutThumb);
    expect(r[cutId].thumbnail_data).not.toBe(r[srcIds[0]].thumbnail_data);
  });
});

/** Open Trim for a project by the router, as the first describe does. */
async function openTrim(projectId: string) {
  await browser.execute((pid: string) => {
    window.history.pushState({}, "", `/trimmer/${pid}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, projectId);
  await (await $('[data-testid="trim-viewmode-film"]')).waitForExist({ timeout: 20_000 });
}

/** The first real clip of 9 s or more in name order, as a scan result. */
async function firstRealClip(index = 0): Promise<any> {
  return browser.execute(async (i: number) => {
    const { invoke } = (window as any).__TAURI_INTERNALS__;
    const real: any[] = await invoke("scan_folder", { folderPath: "C:\\clips\\samples" });
    return real.filter((m) => m.duration_ms >= 9000)[i] ?? null;
  }, index);
}

describe("Media pass: a cut wearing its source's old full-size picture (#327 a)", () => {
  let projectId = "";
  let sourceId = "";
  let cutId = "";
  let expected = "";

  before(async () => {
    await browser.waitUntil(async () => {
      try { return /\/(upload|library|trimmer|arrange|sound)\b/.test(await browser.getUrl()); } catch { return false; }
    }, { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" });
    const meta = await firstRealClip(0);
    if (!meta) throw new Error("need a clip of 9 s or more in C:\\clips\\samples");
    const id: string | null = await browser.execute(async (m: any) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      return invoke("create_project", { name: "Media Pass Cut E2E", clips: [{
        filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
        width: m.width, height: m.height, has_audio: m.has_audio,
        // The source's old full-size picture; the cuts made from it start out wearing it.
        thumbnail_data: "data:image/jpeg;base64," + "A".repeat(200000) }] });
    }, meta);
    trackTestProject(id);
    if (!id) throw new Error("create_project returned no id");
    projectId = id;
    const src = Object.values(await rows(projectId)).find((c: any) => c.include === 0) as any;
    sourceId = src.id;
    // Cut X is the one under test; cut Y at the same start only supplies the expected picture.
    cutId = (await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: sourceId, inMs: 1500, outMs: 4000 })).id;
    const yId = (await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: sourceId, inMs: 1500, outMs: 4000 })).id;
    await invokeCmd("regenerate_thumbnail_at_cmd", { projectId, clipId: yId, localPath: meta.local_path, atMs: 1500 });
    await browser.waitUntil(async () => isJpegSmall((await rows(projectId))[yId].thumbnail_data),
      { timeout: 30_000, interval: 500, timeoutMsg: "the reference cut never got its picture" });
    expected = (await rows(projectId))[yId].thumbnail_data;
    // Preconditions: X still wears the source's oversized picture.
    const r = await rows(projectId);
    expect(r[cutId].thumbnail_data).toBe(r[sourceId].thumbnail_data);
    expect((r[cutId].thumbnail_data ?? "").length).toBeGreaterThan(LEGACY_MAX);
    await seedRenderPrefs(projectId, {
      transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false },
    });
  });

  it("the pass gives the cut its own start frame, not its source's picture", async () => {
    const offset = logSize();
    await openTrim(projectId);
    await browser.waitUntil(() => logLinesSince(offset, projectId).some((l) => l.includes("[MEDIA] pass-done")),
      { timeout: 120_000, interval: 1000, timeoutMsg: "no [MEDIA] pass-done line" });
    const r = await rows(projectId);
    expect(isJpegSmall(r[sourceId].thumbnail_data)).toBe(true);
    expect(isJpegSmall(r[cutId].thumbnail_data)).toBe(true);
    expect(r[cutId].thumbnail_data).toBe(expected);
    expect(r[cutId].thumbnail_data).not.toBe(r[sourceId].thumbnail_data);
  });
});

describe("Playing in Film view holds a background proxy encode (#327 b)", () => {
  let projectId = "";
  let excerptDir = "";
  let cutE = "";
  let excerptName = "";

  before(async () => {
    await browser.waitUntil(async () => {
      try { return /\/(upload|library|trimmer|arrange|sound)\b/.test(await browser.getUrl()); } catch { return false; }
    }, { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" });

    const a = await firstRealClip(0);
    const b = await firstRealClip(4); // a longer HEVC clip: looped 4x below into one 60 s file
    if (!a || !b) throw new Error("need 5 clips of 9 s or more in C:\\clips\\samples");
    // A new source path (new proxy name) so the encode really runs; stream copy, no re-encode.
    excerptDir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-hold-e2e-"));
    excerptName = "zz_hold_long.mp4";
    const gen = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-stream_loop", "3", "-i", b.local_path,
      "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", path.join(excerptDir, excerptName),
    ]);
    if (gen.status !== 0) throw new Error("ffmpeg could not build the long HEVC clip");
    const e: any = await browser.execute(async (dir: string) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      return (await invoke("scan_folder", { folderPath: dir }))[0];
    }, excerptDir);
    if (!e || String(e.codec_name).toLowerCase() !== "hevc") throw new Error(`the long clip must be HEVC, got ${e?.codec_name}`);

    const id: string | null = await browser.execute(async (use: any[]) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      return invoke("create_project", { name: "Media Pass Hold E2E", clips: use.map((m: any) => ({
        filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
        width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null,
        codec_name: m.codec_name ?? null })) });
    }, [a, e]);
    trackTestProject(id);
    if (!id) throw new Error("create_project returned no id");
    projectId = id;
    const src = Object.values(await rows(projectId)).filter((c: any) => c.include === 0) as any[];
    const srcA = src.find((c) => c.local_path === a.local_path);
    const srcE = src.find((c) => c.local_path === e.local_path);
    const cutA = (await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: srcA.id, inMs: 0, outMs: 6000 })).id;
    await seedRenderPrefs(projectId, {
      transition: { between: "none", opening: "none", closing: "none", shuffleBetween: false },
    });
    // Cut A plays from its own ready proxy; the film has no cut of the long clip yet, so only A is encoded now.
    await invokeCmd("generate_proxies_cmd", { projectId, lowPriority: false });
    await browser.waitUntil(async () => {
      const r = await rows(projectId);
      return r[cutA].proxy_status === "done" && !!r[cutA].proxy_path;
    }, { timeout: 360_000, interval: 3000, timeoutMsg: "cut A's proxy never became ready" });
    // Now the long clip joins the film: its proxy is the encode that runs while the film plays.
    cutE = (await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: srcE.id, inMs: 0, outMs: 4000 })).id;
  });

  after(async () => {
    try {
      const pp = (await rows(projectId))[cutE]?.proxy_path;
      if (pp && pp.includes(path.sep + "proxies" + path.sep) && fs.existsSync(pp)) fs.rmSync(pp, { force: true });
    } catch { /* best effort */ }
    try { if (excerptDir) fs.rmSync(excerptDir, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it("a real click on Play suspends the running encode, Pause releases it, and the encode completes", async () => {
    await openTrim(projectId);
    await (await $('[data-testid="trim-viewmode-film"]')).click();
    await browser.pause(2500);
    const offset = logSize();
    await invokeCmd("generate_proxies_cmd", { projectId, lowPriority: true });
    await browser.waitUntil(() => readLogSince(offset).some((l) => l.includes("encode-start") && l.includes(excerptName)),
      { timeout: 60_000, interval: 300, timeoutMsg: "the long clip's encode never started" });
    // The claim sits on the canonical row of that source (the lowest id): look at every row of the file.
    const mine = Object.values(await rows(projectId)).filter((c: any) => c.filename === excerptName) as any[];
    expect(mine.some((c) => c.proxy_status === "encoding")).toBe(true); // the encode is running as Play is pressed

    await (await $('[data-testid="trim-playpause"]')).click();
    await browser.waitUntil(() => readLogSince(offset).some((l) => /\[PROXY_BG\] hold pid=\d+/.test(l)),
      { timeout: 15_000, interval: 300, timeoutMsg: "no [PROXY_BG] hold pid line after pressing Play" });
    expect(readLogSince(offset).some((l) => /\[PROXY_BG\] resume pid=/.test(l))).toBe(false); // still playing

    await browser.pause(1500);
    await (await $('[data-testid="trim-playpause"]')).click(); // pause
    await browser.waitUntil(() => readLogSince(offset).some((l) => /\[PROXY_BG\] resume pid=\d+ held=/.test(l)),
      { timeout: 20_000, interval: 300, timeoutMsg: "no [PROXY_BG] resume pid line after pausing" });

    await browser.waitUntil(async () => (await rows(projectId))[cutE].proxy_status === "done",
      { timeout: 360_000, interval: 3000, timeoutMsg: "the held encode never completed" });
    const lines = readLogSince(offset);
    expect(lines.some((l) => l.includes("[PROXY_BG] done clip_id=") && l.includes("held="))).toBe(true);
    expect(lines.some((l) => l.includes("encode-error") && l.includes(excerptName))).toBe(false);
  });
});
