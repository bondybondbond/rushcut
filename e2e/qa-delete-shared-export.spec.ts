/**
 * qa-delete-shared-export.spec.ts (#320) -- deleting one project must not recycle another's film.
 *
 * Runs ONLY under the isolated QA config. Uses the real start_job / cancel / render path: project A
 * starts a render and cancels it (path recorded, no file), project B with the same name renders,
 * then A is deleted from the Library.
 *
 * Run (PowerShell): $env:QA_ISOLATE_RENDER="1"; $env:RC_QA_ROOT="C:\rcqa\320";
 *   pnpm exec wdio run wdio.qa.conf.ts --spec e2e/qa-isolation.spec.ts --spec e2e/qa-delete-shared-export.spec.ts
 */
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";

const invoke = <T,>(cmd: string, args?: Record<string, unknown>) =>
  browser.execute((c, a) => (window as any).__TAURI_INTERNALS__.invoke(c, a), cmd, args ?? {}) as Promise<T>;

const SETTINGS = JSON.stringify({ output_resolution: "1080p", transition: "none" });
const NAME = `QA320 same name ${Date.now().toString(36)}`;

async function makeProject(): Promise<string> {
  const metas = await invoke<any[]>("scan_folder", { folderPath: "C:/clips/samples" });
  const m = metas[0];
  const id = await invoke<string>("create_project", {
    name: NAME,
    clips: [{
      filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
      width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null,
    }],
  });
  const p = await invoke<any>("get_project", { projectId: id });
  await invoke("add_clip_cut_cmd", { projectId: id, sourceClipId: p.clips[0].id, inMs: 0, outMs: 3000 });
  return id;
}

const jobOf = (jobId: string) => invoke<any>("get_job_cmd", { jobId });

async function waitTerminal(jobId: string): Promise<any> {
  await browser.waitUntil(async () => ["done", "failed"].includes((await jobOf(jobId)).status), {
    timeout: 480_000, interval: 3000,
  });
  return jobOf(jobId);
}

describe("#320 delete must not recycle another project's export", () => {
  let outDir = "";
  let a = "";
  let b = "";
  let pathA = "";
  let pathB = "";

  before(async () => {
    await browser.pause(1500);
    outDir = path.join(process.env.QA_ROOT as string, "out320");
    fs.mkdirSync(outDir, { recursive: true });
    a = await makeProject();
    b = await makeProject();
  });

  it("A: render started and cancelled leaves a path and no file", async () => {
    const id = await invoke<string>("start_job", { projectId: a, settingsJson: SETTINGS, outputDir: outDir });
    await invoke("cancel_render_cmd", { jobId: id });
    const j = await waitTerminal(id);
    pathA = j.local_output_path;
    console.log("[320] A job", j.status, path.basename(pathA), "file exists:", fs.existsSync(pathA));
    expect(j.status).toBe("failed");
    expect(fs.existsSync(pathA)).toBe(false);
  });

  it("B: same-named project renders", async () => {
    const id = await invoke<string>("start_job", { projectId: b, settingsJson: SETTINGS, outputDir: outDir });
    const j = await waitTerminal(id);
    pathB = j.local_output_path;
    console.log("[320] B job", j.status, path.basename(pathB), j.error_message ?? "");
    expect(j.status).toBe("done");
    expect(fs.existsSync(pathB)).toBe(true);
    expect(pathB.toLowerCase()).toBe(pathA.toLowerCase()); // the premise every later step relies on
  });

  it("deleting A leaves B's film in place", async () => {
    await browser.execute(() => {
      (window as any).history.pushState({}, "", "/library");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await browser.refresh();
    await browser.pause(1500);
    // Both rows have the same name; the list is newest first, so A (older) is the last one.
    const rows = await $$(`//div[@data-testid="project-card"][.//p[normalize-space()="${NAME}"]]`);
    expect(rows.length).toBe(2);
    await (await rows[1].$('[data-testid="btn-delete-project"]')).click();
    await browser.pause(800);
    const dialog = await (await $('//div[contains(@class,"bg-red-950")]//p')).getText();
    console.log("[320] A dialog:", dialog);
    expect(dialog).toContain("no exports exist"); // B's film is not counted as A's
    await (await $('//button[normalize-space()="Delete"]')).click();
    await browser.pause(2500);
    console.log("[320] B film exists after deleting A:", fs.existsSync(pathB));
    expect(fs.existsSync(pathB)).toBe(true);
    const projects = await invoke<any[]>("list_projects_cmd");
    expect(projects.some((p) => p.id === a)).toBe(false);
  });

  it("then deleting B (the film's owner) still moves it to the Recycle Bin", async () => {
    expect(await invoke<boolean>("project_has_exports_cmd", { projectId: b })).toBe(true);
    await invoke("delete_project_cmd", { projectId: b });
    await browser.pause(2500);
    expect(fs.existsSync(pathB)).toBe(false);
  });

  it("two finished jobs on one path (differing only in letter case): neither delete moves it", async () => {
    const c = await makeProject();
    const d = await makeProject();
    const shared = path.join(outDir, "qa320_shared.mp4");
    fs.writeFileSync(shared, "qa320");
    seedDoneJob(c, shared, 10);
    seedDoneJob(d, shared.toUpperCase(), 1);
    expect(await invoke<boolean>("project_has_exports_cmd", { projectId: c })).toBe(false);
    expect(await invoke<boolean>("project_has_exports_cmd", { projectId: d })).toBe(false);
    await invoke("delete_project_cmd", { projectId: c });
    await browser.pause(1500);
    expect(fs.existsSync(shared)).toBe(true);
    // once C is gone, D is the only project pointing at the file, so D's delete moves it
    await invoke("delete_project_cmd", { projectId: d });
    await browser.pause(2500);
    expect(fs.existsSync(shared)).toBe(false);
  });
});

const SEED_PY = `
import sqlite3, sys, datetime
db, pid, jid, out, age_min = sys.argv[1:6]
c = sqlite3.connect(db, timeout=10)
ts = (datetime.datetime.utcnow() - datetime.timedelta(minutes=int(age_min))).isoformat() + "Z"
c.execute("INSERT INTO jobs (id, project_id, status, progress_pct, local_output_path, created_at, updated_at) VALUES (?,?,'done',100,?,?,?)", (jid, pid, out, ts, ts))
c.commit()
`;

function seedDoneJob(projectId: string, outPath: string, ageMin: number) {
  const db = path.join(process.env.QA_DATA_DIR as string, "rushcut.db");
  execFileSync("python", ["-I", "-c", SEED_PY, db, projectId, `job-${ageMin}-${projectId}`, outPath, String(ageMin)]);
}
