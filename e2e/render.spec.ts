/**
 * Full E2E render spec — slow (~5-8 min including pipeline).
 *
 * Run separately: pnpm test:e2e:render
 *
 * Pre-conditions:
 * - C:\clips\samples\ contains at least 1 video file (MP4/MOV/MKV)
 * - Tauri binary compiled: pnpm build or pnpm dev (debug)
 * - msedgedriver.exe in PATH matching Edge/WebView2 version
 */

import { execFileSync } from "child_process";
import { mkdirSync, statSync } from "fs";
import { trackTestProject } from "./helpers/testProjects";

describe("Full E2E render — /render/:projectId", () => {
  let videoSrc: string;
  let projectId: string | null = null;

  before(async () => {
    await browser.pause(1500);
  });

  it("scans C:\\clips\\samples\\ and creates a project via invoke shortcuts", async () => {
    const result = await browser.execute(async () => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      const metas: any[] = await invoke("scan_folder", { folderPath: "C:\\clips\\samples" });
      if (!metas || metas.length === 0) throw new Error("No clips in C:\\clips\\samples");
      const clips = metas.slice(0, 3).map((m: any) => ({
        filename: m.filename,
        local_path: m.local_path,
        size_bytes: m.size_bytes,
        duration_ms: m.duration_ms,
        width: m.width,
        height: m.height,
        has_audio: m.has_audio,
        thumbnail_data: m.thumbnail_data ?? null,
      }));
      return invoke("create_project", { name: "Eval Test Film", clips });
    });
    expect(result).toBeTruthy();
    projectId = result as string;
    trackTestProject(projectId);
  });

  it("sets a valid export folder via invoke shortcut (#13: native OS folder dialog can't be WDIO-driven)", async () => {
    // Must land BEFORE the Render screen ever mounts -- outputFolder is only
    // fetched once on mount, so setting it later wouldn't be picked up without
    // a remount. Same permitted-shortcut class as scan_folder/probe_files
    // (.claude/rules/e2e.md) since Browse opens a native picker CDP can't drive.
    mkdirSync("C:\\clips\\processed", { recursive: true }); // the export folder must exist
    await browser.execute(async () => {
      const { invoke } = (window as any).__TAURI_INTERNALS__;
      await invoke("set_output_folder_cmd", { folder: "C:\\clips\\processed" });
    });
  });

  it("navigates to project in Library and opens to /trimmer/", async () => {
    // invoke() bypasses Upload.tsx React state so no auto-nav fires.
    // Permitted shortcut per .claude/rules/e2e.md: pushState to /library
    // after scan_folder + create_project invoke, then drive real UI from there.
    await browser.execute(() => {
      (window as any).history.pushState({}, "", "/library");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await browser.waitUntil(
      async () => (await browser.getUrl()).includes("/library"),
      { timeout: 5_000, interval: 200 }
    );
    await browser.pause(300);

    const openBtn = await $('[data-testid="btn-open-project"]');
    await openBtn.waitForExist({ timeout: 5_000 });
    await openBtn.click();

    await browser.waitUntil(
      async () => (await browser.getUrl()).includes("/trimmer/"),
      { timeout: 8_000, interval: 300 }
    );
  });

  it("adds first clip to film in Trimmer", async () => {
    // Click first pantry tile to select it
    const firstTile = await $('[data-testid="pantry-tile"]');
    await firstTile.waitForExist({ timeout: 5_000 });
    await firstTile.click();

    // Click Add to Film
    const addBtn = await $('[data-testid="btn-add-to-film"]');
    await addBtn.waitForExist({ timeout: 3_000 });
    await addBtn.click();

    // Confirm at least 1 clip appears in film strip
    const filmClip = await $('[data-testid="filmstrip-clip"]');
    await filmClip.waitForExist({ timeout: 3_000 });
  });

  it("navigates to /arrange/ via Arrange tab", async () => {
    const arrangeTab = await $('[data-testid="tab-arrange"]');
    await arrangeTab.waitForExist({ timeout: 5_000 });
    await arrangeTab.click();

    await browser.waitUntil(
      async () => (await browser.getUrl()).includes("/arrange/"),
      { timeout: 5_000, interval: 200 }
    );
  });

  it("selects a transition chip and navigates to /sound/", async () => {
    // Arrange screen defaults to Clips tab after Batch J — switch to Transitions tab first.
    const transitionsTab = await $('[data-testid="arrange-tab-transitions"]');
    await transitionsTab.waitForExist({ timeout: 5_000 });
    await transitionsTab.click();
    await browser.pause(300);

    const noneChip = await $('[data-testid="chip-transition-none"]');
    await noneChip.waitForExist({ timeout: 3_000 });
    await noneChip.click();

    const soundTab = await $('[data-testid="tab-sound"]');
    await soundTab.waitForExist({ timeout: 3_000 });
    await soundTab.click();

    await browser.waitUntil(
      async () => (await browser.getUrl()).includes("/sound/"),
      { timeout: 5_000, interval: 200 }
    );
  });

  it("selects a music mood and navigates to /render/", async () => {
    // First expand library to get mood chips
    const libraryChip = await $('[data-testid="chip-source-library"]');
    await libraryChip.waitForExist({ timeout: 3_000 });
    await libraryChip.click();

    const cinematicChip = await $('[data-testid="chip-mood-cinematic"]');
    await cinematicChip.waitForExist({ timeout: 3_000 });
    await cinematicChip.click();

    const renderTab = await $('[data-testid="tab-render"]');
    await renderTab.waitForExist({ timeout: 3_000 });
    await renderTab.click();

    // Render guard: if both arrange+sound are configured, no confirm dialog
    // If dialog appears, accept it
    try {
      await browser.waitUntil(
        async () => (await browser.getUrl()).includes("/render/"),
        { timeout: 3_000, interval: 200 }
      );
    } catch {
      // dialog may have appeared — accept and retry
      await browser.acceptAlert().catch(() => {});
      await renderTab.click();
      await browser.waitUntil(
        async () => (await browser.getUrl()).includes("/render/"),
        { timeout: 5_000, interval: 200 }
      );
    }
  });

  it("clicks Export Film if present (4K resolution gate), then stage label appears", async () => {
    const heading = await $('h1');
    await heading.waitForExist({ timeout: 5_000 });
    // B: h1 is always the screen name "Export" (screen-naming rule introduced in U4g fixes)
    expect(await heading.getText()).toBe("Export");

    // #13: the "ready" gate (Save-to folder, + resolution chips for 4K) is now
    // unconditional -- btn-render-film always renders. The folder was already
    // set via invoke shortcut above, so the button is enabled by the time we get here.
    const renderBtn = await $('[data-testid="btn-render-film"]');
    await renderBtn.waitForExist({ timeout: 10_000 });
    await renderBtn.click();

    // T3: awaiting-proxies phase removed. Proxy wait is now hidden behind the
    // existing "starting" spinner; render bar appears once proxies land.
    // btn-start-anyway no longer exists -- the try/catch below is a no-op kept
    // for safety in case proxies are not ready when the spec reaches this point.
    const startAnyway = await $('[data-testid="btn-start-anyway"]');
    try {
      await startAnyway.waitForExist({ timeout: 5_000 });
      await startAnyway.click();
    } catch {
      // Expected: button removed in T3. Render started directly via proxy poll.
    }

    // Wait for pipeline stage label (appears once rendering begins)
    const stageLabel = await $('[data-testid="stage-label"]');
    await stageLabel.waitForExist({ timeout: 30_000 });
    const text = await stageLabel.getText();
    expect(text.length).toBeGreaterThan(0);
  });

  it("progress bar increments and pipeline completes", async () => {
    await browser.waitUntil(
      async () => {
        // B: h1 is always "Export" — use dedicated render-done marker instead of heading text
        const done = await $('[data-testid="render-done"]');
        if (await done.isExisting()) return true;
        const pct = await $('[data-testid="progress-pct"]');
        if (!(await pct.isExisting())) return false;
        const value = parseInt(await pct.getText(), 10);
        return !isNaN(value) && value >= 100;
      },
      {
        timeout: 540_000,
        interval: 2_000,
        timeoutMsg: "Pipeline did not reach 100% within 9 minutes",
      }
    );
  });

  it("Export heading is always the screen name", async () => {
    // B: h1 is always "Export" regardless of phase (screen-naming rule, U4g fixes).
    const h1 = await $("h1");
    await h1.waitForExist({ timeout: 10_000 });
    expect(await h1.getText()).toBe("Export");
  });

  it("video player has src set after render completes", async () => {
    const video = await $('[data-testid="video-player"]');
    await video.waitForExist({ timeout: 10_000 });
    videoSrc = await video.getAttribute("src");
    expect(videoSrc).toBeTruthy();
    expect(videoSrc).toContain("asset.localhost");
  });

  it("output filename is shown and ends with .mp4", async () => {
    const filename = await $('[data-testid="output-filename"]');
    await filename.waitForExist({ timeout: 5_000 });
    const text = await filename.getText();
    expect(text.length).toBeGreaterThan(0);
    expect(text).toMatch(/\.mp4$/);
  });

  it("#14: file size cell shows the real on-disk byte size, not the placeholder", async () => {
    const filename = await $('[data-testid="output-filename"]');
    const outputName = await filename.getText();
    const realBytes = statSync(`C:\\clips\\processed\\${outputName}`).size;
    const expected = realBytes >= 1_000_000_000
      ? `${(realBytes / 1_000_000_000).toFixed(1)} GB`
      : `${Math.round(realBytes / 1_000_000)} MB`;

    const sizeCell = await $('[data-testid="output-filesize"]');
    await sizeCell.waitForExist({ timeout: 5_000 });
    const shown = await sizeCell.getText();
    expect(shown).not.toBe("--");
    expect(shown).toBe(expected);
  });

  it("video element is fully loaded — readyState 4, no errors, duration >3s", async () => {
    const info: any = await browser.execute(() => {
      const v = document.querySelector('[data-testid="video-player"]') as HTMLVideoElement;
      return v ? {
        readyState: v.readyState,
        duration: v.duration,
        error: v.error ? v.error.message : null,
      } : null;
    });
    expect(info).not.toBeNull();
    expect(info.readyState).toBe(4);
    expect(info.error).toBeNull();
    expect(info.duration).toBeGreaterThan(3);
  });

  it("video codec is h264 Main, 1080p output, audio AAC", async () => {
    const decoded = decodeURIComponent(videoSrc);
    const pathMatch = decoded.match(/asset\.localhost\/([A-Za-z]:[/\\].+\.mp4)/i);
    if (!pathMatch) throw new Error(`Cannot parse Windows path from src: ${videoSrc}`);
    const winPath = pathMatch[1].replace(/\//g, "\\");
    const wslPath = "/mnt/" + winPath[0].toLowerCase() + "/" + winPath.slice(3).replace(/\\/g, "/");

    const out = execFileSync(
      "powershell.exe",
      ["-Command", `wsl -d Ubuntu-24.04 -u root -- ffprobe -v quiet -print_format json -show_streams '${wslPath}'`],
      { encoding: "utf8", timeout: 30_000 }
    );
    const { streams } = JSON.parse(out) as { streams: any[] };
    const videoStream = streams.find((s) => s.codec_type === "video");
    const audioStream = streams.find((s) => s.codec_type === "audio");

    if (!videoStream) throw new Error("video stream missing from ffprobe output");
    if (!audioStream) throw new Error("audio stream missing from ffprobe output");
    expect(videoStream.codec_name).toBe("h264");
    expect(videoStream.profile).toMatch(/Main/i);
    expect(videoStream.height).toBe(1080);
    expect(audioStream.codec_name).toBe("aac");
  });

  it("Export another version button is present on done-state", async () => {
    // U4g V3 redesign: renamed from "Render new version" -> "Export another version".
    const btn = await $('[data-testid="btn-render-new"]');
    await btn.waitForExist({ timeout: 5_000 });
    expect(await btn.getText()).toBe("Export another version");
  });
});
