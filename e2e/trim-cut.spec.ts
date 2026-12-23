/**
 * Trim-cut spec (#42) -- update_clip_trim_cmd changes only a clip's start and end.
 * Runs in the isolated QA app: pnpm test:e2e:qa:trimcut
 * Requires C:\clips\samples\ to contain at least 2 video files (each at least 9 s long).
 * No UI navigation: everything goes through invoke().
 */

import { trackTestProject } from "./helpers/testProjects";

const FIELDS = ["in_ms", "out_ms", "zoom_mode", "focal_x", "focal_y", "include", "clip_volume", "sort_order"];

async function invokeCmd(cmd: string, args: Record<string, unknown>): Promise<any> {
  return browser.execute(
    async (c: string, a: Record<string, unknown>) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      return invoke(c, a);
    },
    cmd,
    args
  );
}

/** Returns the error text if the command rejects, or "" if it succeeded. */
async function invokeError(cmd: string, args: Record<string, unknown>): Promise<string> {
  return browser.execute(
    async (c: string, a: Record<string, unknown>) => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      try {
        await invoke(c, a);
        return "";
      } catch (e) {
        return String(e) || "error";
      }
    },
    cmd,
    args
  );
}

async function readRows(projectId: string): Promise<Record<string, any>> {
  const project: any = await invokeCmd("get_project", { projectId });
  const out: Record<string, any> = {};
  for (const c of project.clips) out[c.id] = c;
  return out;
}

function pick(row: any): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const f of FIELDS) o[f] = row[f];
  return o;
}

describe("Trim-only save (#42)", () => {
  let projectId = "";
  let s1 = "";
  let s2 = "";
  let a = "";
  let b = "";
  let c = "";

  const restoreZoomOnA = async () => {
    await invokeCmd("update_clip_review_cmd", {
      clipId: a,
      inMs: 1000,
      outMs: 4000,
      focalX: 0.3,
      focalY: 0.7,
      zoomMode: "medium",
      include: 1,
    });
  };

  before(async () => {
    await browser.waitUntil(
      async () => {
        try {
          const url = await browser.getUrl();
          return (
            url.includes("/upload") ||
            url.includes("/library") ||
            url.includes("/editor/") ||
            url.includes("/trimmer/") ||
            url.includes("/arrange/")
          );
        } catch {
          return false;
        }
      },
      { timeout: 25_000, interval: 300, timeoutMsg: "React never redirected to an app route" }
    );
    await browser.pause(500);

    const id: string | null = await browser.execute(async () => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      const metas: any[] = await invoke("scan_folder", { folderPath: "C:\\clips\\samples" });
      if (!metas || metas.length < 2) return null;
      const clips = metas.slice(0, 2).map((m: any) => ({
        filename: m.filename,
        local_path: m.local_path,
        size_bytes: m.size_bytes,
        duration_ms: m.duration_ms,
        width: m.width,
        height: m.height,
        has_audio: m.has_audio,
        thumbnail_data: m.thumbnail_data ?? null,
      }));
      return invoke("create_project", { name: "Trim Cut E2E Test", clips });
    });
    trackTestProject(id);
    if (!id) throw new Error("Could not create test project (need 2 clips in C:\\clips\\samples)");
    projectId = id;

    const rows = Object.values(await readRows(projectId)) as any[];
    const sources = rows
      .filter((r) => r.include === 0)
      .sort((x, y) => x.sort_order - y.sort_order || String(x.id).localeCompare(String(y.id)));
    s1 = sources[0].id;
    s2 = sources[1].id;

    const cutA: any = await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: s1, inMs: 1000, outMs: 4000 });
    const cutB: any = await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: s1, inMs: 5000, outMs: 8000 });
    const cutC: any = await invokeCmd("add_clip_cut_cmd", { projectId, sourceClipId: s2, inMs: 500, outMs: 3000 });
    a = cutA.id;
    b = cutB.id;
    c = cutC.id;

    await restoreZoomOnA();
    await invokeCmd("update_clip_volume_cmd", { clipId: a, clipVolume: 0.5 });
  });

  it("old save clears zoom on a cut (the bug)", async () => {
    await invokeCmd("update_clip_review_cmd", {
      clipId: a,
      inMs: 1000,
      outMs: 4000,
      focalX: null,
      focalY: null,
      zoomMode: null,
      include: 1,
    });
    const rows = await readRows(projectId);
    expect(rows[a].zoom_mode).toBeNull();
    expect(rows[a].focal_x).toBeNull();
    expect(rows[a].focal_y).toBeNull();
    await restoreZoomOnA();
  });

  it("trim-only save keeps everything but start and end", async () => {
    const before = await readRows(projectId);
    expect(before[a].zoom_mode).toBe("medium");

    await invokeCmd("update_clip_trim_cmd", { clipId: a, inMs: 1500, outMs: 3500 });

    const after = await readRows(projectId);
    expect(after[a].in_ms).toBe(1500);
    expect(after[a].out_ms).toBe(3500);
    expect(after[a].zoom_mode).toBe("medium");
    expect(after[a].focal_x).toBeCloseTo(0.3, 5);
    expect(after[a].focal_y).toBeCloseTo(0.7, 5);
    expect(after[a].include).toBe(1);
    expect(after[a].clip_volume).toBeCloseTo(0.5, 5);
    expect(after[a].sort_order).toBe(before[a].sort_order);

    for (const id of [b, c, s1, s2]) {
      expect(pick(after[id])).toEqual(pick(before[id]));
    }
  });

  it("works on a cut with no zoom", async () => {
    await invokeCmd("update_clip_trim_cmd", { clipId: b, inMs: 5200, outMs: 7000 });
    const rows = await readRows(projectId);
    expect(rows[b].in_ms).toBe(5200);
    expect(rows[b].out_ms).toBe(7000);
    expect(rows[b].zoom_mode).toBeNull();
    expect(rows[b].focal_x).toBeNull();
    expect(rows[b].focal_y).toBeNull();
    expect(rows[b].include).toBe(1);
  });

  it("null clears to full length", async () => {
    await invokeCmd("update_clip_trim_cmd", { clipId: b, inMs: null, outMs: null });
    const rows = await readRows(projectId);
    expect(rows[b].in_ms).toBeNull();
    expect(rows[b].out_ms).toBeNull();
  });

  it("rejects bad input and unknown clip", async () => {
    const before = await readRows(projectId);

    const tooShort = await invokeError("update_clip_trim_cmd", { clipId: a, inMs: 2000, outMs: 2400 });
    expect(tooShort.length).toBeGreaterThan(0);

    const negative = await invokeError("update_clip_trim_cmd", { clipId: a, inMs: -1, outMs: 3000 });
    expect(negative.length).toBeGreaterThan(0);

    const unknown = await invokeError("update_clip_trim_cmd", { clipId: "no-such-clip", inMs: 1000, outMs: 3000 });
    expect(unknown.length).toBeGreaterThan(0);

    const after = await readRows(projectId);
    expect(pick(after[a])).toEqual(pick(before[a]));
  });
});
