/**
 * #334 -- returning to a project must never show an empty or outdated film.
 * Runs in the isolated QA app:
 *   pnpm test:e2e:qa --spec e2e/qa-isolation.spec.ts --spec e2e/qa-return-project.spec.ts
 * Requires C:\clips\ to contain at least 2 video files.
 * Commands are held or failed by patching the page's fetch (Tauri IPC goes through it):
 *   "holdRequest"  -- the command is sent late (a slow load)
 *   "holdResponse" -- the command runs now and answers late (an answer that predates a later edit)
 *   "fail"         -- the command answers with an error
 */

import { trackTestProject } from "./helpers/testProjects";
import { seedRenderPrefs } from "./helpers/renderPrefs";

type Inv = { __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } };
type Mode = "holdRequest" | "holdResponse" | "fail";

const HOLD_MS = 5000;
const NOTICE = "Couldn't open this project. Your saved work hasn't been changed.";

async function goTo(route: string) {
  await browser.execute((r: string) => {
    window.history.pushState({}, "", r);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, route);
}

async function bodyText(): Promise<string> {
  return browser.execute(() => document.body.innerText);
}

async function intercept(cmd: string, mode: Mode, ms = HOLD_MS) {
  await browser.execute((command: string, how: string, delay: number) => {
    const w = window as any;
    w.__rcRealFetch ??= window.fetch.bind(window);
    w.__rcHits = 0;
    window.fetch = async (input: any, init?: any) => {
      if (!String(input?.url ?? input).endsWith(`/${command}`)) return w.__rcRealFetch(input, init);
      w.__rcHits += 1;
      const first = w.__rcHits === 1;
      if (how === "fail") {
        return new Response(JSON.stringify("forced failure"), {
          headers: { "Content-Type": "application/json", "Tauri-Response": "error" },
        });
      }
      if (how === "holdRequest") await new Promise((r) => setTimeout(r, delay));
      const res = await w.__rcRealFetch(input, init);
      // Only the first answer is held, so the re-read that follows an edit is not slowed.
      if (how === "holdResponse" && first) await new Promise((r) => setTimeout(r, delay));
      return res;
    };
  }, cmd, mode, ms);
}

async function restoreFetch() {
  await browser.execute(() => {
    const w = window as any;
    if (w.__rcRealFetch) window.fetch = w.__rcRealFetch;
  });
}

async function hits(): Promise<number> {
  return browser.execute(() => (window as any).__rcHits as number);
}

async function createProject(name: string): Promise<string> {
  const id = await browser.execute(async (n: string) => {
    const { invoke } = (window as unknown as Inv).__TAURI_INTERNALS__;
    const metas = (await invoke("scan_folder", { folderPath: "C:\\clips" })) as any[];
    if (!metas || metas.length < 2) return null;
    return (await invoke("create_project", { name: n, clips: metas.slice(0, 2) })) as string;
  }, name);
  if (!id) throw new Error("Could not create test project (need 2 clips in C:\\clips)");
  trackTestProject(id);
  return id;
}

/** True when the load screen is what is on screen at the top, middle and lower part of the window. */
async function loadScreenCovers(): Promise<boolean> {
  return browser.execute(() => {
    const cover = document.querySelector('[data-testid="project-load-screen"]');
    const h = window.innerHeight;
    return !!cover && [20, h / 2, h - 70].every((y) => cover.contains(document.elementFromPoint(window.innerWidth / 2, y)));
  });
}

/** The saved editing fields of every clip row. */
async function savedRows(projectId: string): Promise<string> {
  return browser.execute(async (id: string) => {
    const { invoke } = (window as unknown as Inv).__TAURI_INTERNALS__;
    const p = (await invoke("get_project", { projectId: id })) as any;
    return JSON.stringify(p.clips.map((c: any) => [c.id, c.include, c.sort_order, c.in_ms, c.out_ms, c.clip_volume, c.zoom_mode]));
  }, projectId);
}

async function filmCuts(projectId: string): Promise<number> {
  return (JSON.parse(await savedRows(projectId)) as unknown[][]).filter((r) => r[1] === 1).length;
}

async function waitForText(text: string, timeout = 15_000) {
  await browser.waitUntil(async () => (await bodyText()).includes(text), {
    timeout, timeoutMsg: `never showed "${text}"`,
  });
}

async function addButton() {
  const add = await $('[data-testid="btn-add-to-film"]');
  await add.waitForDisplayed({ timeout: 20_000 });
  return add;
}

/** Selects the first cut on the strip and removes it. */
async function removeFirstCut() {
  await $('[data-testid="filmstrip-clip"]').click();
  const remove = await $("button=Remove from film");
  await remove.waitForDisplayed({ timeout: 5000 });
  await remove.click();
}

/** Returns to Trim with a slow load and returns what the screen says while it is still pending. */
async function returnSlowly(projectId: string): Promise<string> {
  await goTo("/upload");
  await intercept("get_project", "holdRequest");
  await goTo(`/trimmer/${projectId}`);
  await browser.pause(800);
  const early = await bodyText();
  expect(await hits()).toBeGreaterThan(0); // the load really is still pending
  await browser.pause(HOLD_MS);
  await restoreFetch();
  return early;
}

describe("Returning to a project (#334)", () => {
  let projectId = "";

  before(async () => {
    await browser.waitUntil(async () => /\/(upload|library|trimmer)/.test(await browser.getUrl()), {
      timeout: 25_000, timeoutMsg: "React never redirected to an app route",
    });
    projectId = await createProject("Return Project E2E Test");
  });

  afterEach(async () => {
    await restoreFetch();
  });

  it("shows an added cut at once when the load is slow", async () => {
    await goTo(`/trimmer/${projectId}`);
    const add = await addButton();
    expect(await bodyText()).toContain("No clips added yet");
    await add.click();
    await waitForText("1 clip in film");

    const early = await returnSlowly(projectId);
    expect(early).toContain("1 clip in film");
    expect(early).not.toContain("No clips added yet");
  });

  it("shows a removed cut as removed when the load is slow", async () => {
    await removeFirstCut();
    await waitForText("No clips added yet");

    const early = await returnSlowly(projectId);
    expect(early).toContain("No clips added yet");
    expect(early).not.toContain("1 clip in film");
  });

  it("keeps a cut added while the load is pending, without duplicating it", async () => {
    await goTo("/upload");
    await intercept("get_project", "holdResponse");
    await goTo(`/trimmer/${projectId}`);
    await (await addButton()).click();
    await waitForText("1 clip in film");
    await browser.pause(HOLD_MS + 1500);
    expect(await hits()).toBeGreaterThanOrEqual(2); // the outdated answer was read again
    expect(await bodyText()).toContain("1 clip in film");
    expect(await filmCuts(projectId)).toBe(1);
  });

  it("keeps a removal made while the load is pending", async () => {
    await goTo("/upload");
    await intercept("get_project", "holdResponse");
    await goTo(`/trimmer/${projectId}`);
    await addButton();
    await removeFirstCut();
    await waitForText("No clips added yet");
    await browser.pause(HOLD_MS + 1500);
    expect(await bodyText()).toContain("No clips added yet");
    expect(await filmCuts(projectId)).toBe(0);
  });

  it("shows a cut whose add finished after the screen was left", async () => {
    const add = await addButton();
    await intercept("add_clip_cut_cmd", "holdResponse", 2000);
    await add.click();
    await goTo("/upload");
    await browser.pause(3000);
    expect(await hits()).toBe(1);
    await restoreFetch();

    const early = await returnSlowly(projectId);
    expect(early).toContain("1 clip in film");
    expect(await filmCuts(projectId)).toBe(1);
  });

  it("Arrange, Music and Export show the same film, and loading changes nothing saved", async () => {
    const before = await savedRows(projectId);
    for (const screen of ["arrange", "sound", "render"]) {
      await goTo("/upload");
      await intercept("get_project", "holdRequest", 3000);
      await goTo(`/${screen}/${projectId}`);
      await browser.pause(800);
      const early = await bodyText();
      expect(await hits()).toBeGreaterThan(0);
      expect(early).toContain("1 clip");
      expect(early).not.toContain("No clips");
      await browser.pause(3000);
      await restoreFetch();
    }
    expect(await savedRows(projectId)).toBe(before);
  });

  it("keeps the film on screen and says so when the refresh fails, then recovers", async () => {
    for (const screen of ["trimmer", "arrange", "sound"]) {
      await goTo("/upload");
      await intercept("get_project", "fail");
      await goTo(`/${screen}/${projectId}`);
      await waitForText(NOTICE);
      expect(await bodyText()).toContain("1 clip");
      // The notice has its own row: it sits wholly below the title bar and above the screen's content.
      expect(await browser.execute(() => {
        const panel = document.querySelector('[data-testid="project-load-failed"]')!;
        const row = panel.parentElement!.getBoundingClientRect();
        const next = panel.parentElement!.nextElementSibling!.getBoundingClientRect();
        return row.top > 0 && next.top >= row.bottom - 1;
      })).toBe(true);
      await browser.saveScreenshot(`./e2e/screenshots/334-refresh-failed-${screen}.png`);
      await restoreFetch();
      await $("button=Try again").click();
      await browser.waitUntil(async () => !(await bodyText()).includes(NOTICE), { timeout: 10_000 });
    }
  });

  it("shows a spinner, then the notice, for a project never loaded, then recovers", async () => {
    const before: Record<string, string> = {};
    for (const screen of ["trimmer", "arrange", "sound", "render"]) {
      const fresh = await createProject(`Never Loaded ${screen}`);
      before[fresh] = await savedRows(fresh);

      await goTo("/upload");
      await intercept("get_project", "holdRequest", 3000);
      await goTo(`/${screen}/${fresh}`);
      await $('[data-testid="project-loading"]').waitForDisplayed({ timeout: 2000 });
      expect(await loadScreenCovers()).toBe(true); // no "No clips" wording is visible
      await browser.pause(3500);
      await restoreFetch();

      const other = await createProject(`Load Fails ${screen}`);
      await goTo("/upload");
      await intercept("get_project", "fail");
      await goTo(`/${screen}/${other}`);
      await waitForText(NOTICE);
      // Nothing of the empty editor can be reached: only the notice and the bottom tabs.
      expect(await loadScreenCovers()).toBe(true);
      expect(await $('[data-testid="btn-add-to-film"]').isExisting()).toBe(false);
      expect(await $('[data-testid="tab-home"]').isClickable()).toBe(true);
      await browser.saveScreenshot(`./e2e/screenshots/334-first-load-failed-${screen}.png`);
      await restoreFetch();
      await $("button=Try again").click();
      await browser.waitUntil(async () => !(await $('[data-testid="project-load-failed"]').isExisting()), { timeout: 10_000 });
      expect(await savedRows(fresh)).toBe(before[fresh]);
    }
  });

  it("Export says the same when a refresh fails, then recovers", async () => {
    await goTo("/upload");
    await intercept("get_project", "fail");
    await goTo(`/render/${projectId}`);
    await waitForText(NOTICE);
    expect(await loadScreenCovers()).toBe(true);
    await restoreFetch();
    await $("button=Try again").click();
    await browser.waitUntil(async () => !(await $('[data-testid="project-load-failed"]').isExisting()), { timeout: 10_000 });
  });

  it("an Export screen that was left cannot put a removed cut back", async () => {
    await browser.execute(async () => {
      const { invoke } = (window as unknown as Inv).__TAURI_INTERNALS__;
      await invoke("set_output_folder_cmd", { folder: "C:\\clips" });
    });
    await goTo("/upload");
    await intercept("validate_output_folder_cmd", "holdResponse", 8000);
    await goTo(`/render/${projectId}`);
    await browser.waitUntil(async () => (await hits()) === 1, { timeout: 5000 }); // Export is waiting
    await goTo(`/trimmer/${projectId}`);
    await addButton();
    await removeFirstCut();
    await waitForText("No clips added yet");
    await browser.pause(9000); // the left Export screen has had its answer by now

    const early = await returnSlowly(projectId);
    expect(early).toContain("No clips added yet");
    expect(await filmCuts(projectId)).toBe(0);
  });

  it("Trim, Arrange and Music show the same cuts in the same order, title card in place", async () => {
    const id = await createProject("Order E2E Test");
    const secondCut = await browser.execute(async (pid: string) => {
      const { invoke } = (window as unknown as Inv).__TAURI_INTERNALS__;
      const p = (await invoke("get_project", { projectId: pid })) as any;
      const [a, b] = p.clips;
      await invoke("add_clip_cut_cmd", { projectId: pid, sourceClipId: b.id, inMs: 0, outMs: 4000 });
      const second = (await invoke("add_clip_cut_cmd", { projectId: pid, sourceClipId: a.id, inMs: 0, outMs: 2000 })) as any;
      return second.id as string;
    }, id);
    await seedRenderPrefs(id, {
      cards: [{ id: "card1", text: "Middle", subtitle: "", color: "#000000", animation: "none", beforeClipId: secondCut }],
    });

    const strips: string[] = [];
    for (const screen of ["trimmer", "arrange", "sound"]) {
      await goTo("/upload");
      await goTo(`/${screen}/${id}`);
      await $('[data-testid="filmstrip-card-card1"]').waitForExist({ timeout: 15_000 });
      strips.push(await browser.execute(() =>
        Array.from(document.querySelectorAll('[data-testid="filmstrip-clip"], [data-testid="filmstrip-card-card1"]'))
          .sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left)
          .map((el) => (el.getAttribute("data-testid") === "filmstrip-card-card1" ? "card" : el.getAttribute("data-stamp-ms")))
          .join(",")));
    }
    expect(strips[0]).toBe("4000,card,2000");
    expect(strips[1]).toBe(strips[0]);
    expect(strips[2]).toBe(strips[0]);
  });
});
