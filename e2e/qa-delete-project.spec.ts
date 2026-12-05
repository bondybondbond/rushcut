/**
 * qa-delete-project.spec.ts (#274) -- Library delete moves exported MP4s to the Recycle Bin.
 *
 * Runs ONLY under the isolated QA config (RUSHCUT_DATA_DIR): jobs are seeded straight into
 * the QA DB, never the user's. Output files are tiny throwaway files under the QA temp root.
 *
 * Cases: with export -> file leaves its folder + dialog wording; no export -> old wording;
 * export already missing -> delete still succeeds; export locked -> error shown, project kept.
 *
 * Run: pnpm exec wdio run wdio.qa.conf.ts --spec e2e/qa-isolation.spec.ts --spec e2e/qa-delete-project.spec.ts
 */
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawn, ChildProcess } from "child_process";

const invoke = <T,>(cmd: string, args?: Record<string, unknown>) =>
  browser.execute((c, a) => (window as any).__TAURI_INTERNALS__.invoke(c, a), cmd, args ?? {}) as Promise<T>;

const RUN = Date.now().toString(36);
const OUT_DIR = path.join(os.tmpdir(), "rushcut", "qa-e2e", "delete274");
const SEED_PY = `
import sqlite3, sys, datetime
db, pid, jid, out = sys.argv[1:5]
c = sqlite3.connect(db, timeout=10)
ts = datetime.datetime.utcnow().isoformat() + "Z"
c.execute("INSERT INTO jobs (id, project_id, status, progress_pct, local_output_path, created_at, updated_at) VALUES (?,?,'done',100,?,?,?)", (jid, pid, out, ts, ts))
c.commit()
`;

let lockProc: ChildProcess | null = null;

async function makeProject(name: string): Promise<string> {
  const metas = await invoke<any[]>("scan_folder", { folderPath: "C:/clips" });
  const m = metas[0];
  const clips = [{
    filename: m.filename, local_path: m.local_path, size_bytes: m.size_bytes, duration_ms: m.duration_ms,
    width: m.width, height: m.height, has_audio: m.has_audio, thumbnail_data: m.thumbnail_data ?? null,
  }];
  return invoke<string>("create_project", { name, clips });
}

function seedJob(projectId: string, outPath: string) {
  const db = path.join(process.env.QA_DATA_DIR as string, "rushcut.db");
  execFileSync("python", ["-I", "-c", SEED_PY, db, projectId, `job-${projectId}`, outPath]);
}

async function gotoLibrary() {
  await browser.execute(() => {
    (window as any).history.pushState({}, "", "/library");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await browser.pause(600);
  // force a fresh mount so seeded jobs are read
  await browser.refresh();
  await browser.waitUntil(async () => (await browser.getUrl()).includes("/library"), { timeout: 15_000 });
  await browser.pause(800);
}

const rowDelete = (name: string) =>
  $(`//p[normalize-space()="${name}"]/ancestor::div[.//button[@data-testid="btn-delete-project"]][1]//button[@data-testid="btn-delete-project"]`);
const panelText = async () => (await $('//div[contains(@class,"bg-red-950")]//p')).getText();

describe("#274 project delete -> Recycle Bin", () => {
  const names = { exp: "QA274 with export", none: "QA274 no export", miss: "QA274 export missing", lock: "QA274 export locked" };
  const files = {
    exp: path.join(OUT_DIR, `qa274_export_${RUN}.mp4`),
    miss: path.join(OUT_DIR, `qa274_missing_${RUN}.mp4`),
    lock: path.join(OUT_DIR, `qa274_locked_${RUN}.mp4`),
  };
  const ids: Record<string, string> = {};

  before(async () => {
    await browser.pause(1500);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(files.exp, "qa274");
    fs.writeFileSync(files.lock, "qa274");
    for (const k of ["exp", "none", "miss", "lock"] as const) ids[k] = await makeProject((names as any)[k]);
    seedJob(ids.exp, files.exp);
    seedJob(ids.miss, files.miss); // file never created
    seedJob(ids.lock, files.lock);
    // hold the locked file open with no sharing so the shell cannot move it
    lockProc = spawn("powershell.exe", ["-NoProfile", "-Command",
      `$f=[IO.File]::Open('${files.lock}','Open','Read','None'); Start-Sleep -Seconds 300`], { stdio: "ignore" });
    await browser.pause(2500);
    await gotoLibrary();
  });

  after(async () => {
    try { lockProc?.kill(); } catch { /* ignore */ }
    await browser.pause(500);
    fs.rmSync(OUT_DIR, { recursive: true, force: true });
  });

  it("with export: dialog says Recycle Bin + permanent project delete; file leaves folder; project gone", async () => {
    await (await rowDelete(names.exp)).click();
    const t = await panelText();
    console.log("[274 dialog]", t);
    expect(t).toContain("moved to the Windows Recycle Bin");
    expect(t).toContain("permanently deleted");
    await (await $('//button[normalize-space()="Delete"]')).click();
    await browser.pause(2500);
    expect(fs.existsSync(files.exp)).toBe(false);
    const inBin = execFileSync("powershell.exe", ["-NoProfile", "-Command",
      `(New-Object -ComObject Shell.Application).Namespace(10).Items() | Where-Object { $_.Name -like 'qa274_export_${RUN}*' } | ForEach-Object { $_.Name }`]).toString();
    console.log("[274 bin]", inBin.trim());
    expect(inBin).toContain(`qa274_export_${RUN}.mp4`);
    const projects = await invoke<any[]>("list_projects_cmd");
    expect(projects.some((p) => p.id === ids.exp)).toBe(false);
  });

  it("no export: old wording, project deleted", async () => {
    await (await rowDelete(names.none)).click();
    const t = await panelText();
    expect(t).toContain("Only the project record will be removed");
    await (await $('//button[normalize-space()="Delete"]')).click();
    await browser.pause(1500);
    const projects = await invoke<any[]>("list_projects_cmd");
    expect(projects.some((p) => p.id === ids.none)).toBe(false);
  });

  it("export already missing: delete still succeeds", async () => {
    await (await rowDelete(names.miss)).click();
    await (await $('//button[normalize-space()="Delete"]')).click();
    await browser.pause(1500);
    const projects = await invoke<any[]>("list_projects_cmd");
    expect(projects.some((p) => p.id === ids.miss)).toBe(false);
  });

  it("export locked (Bin move fails): error shown, file and project kept", async () => {
    await (await rowDelete(names.lock)).click();
    await (await $('//button[normalize-space()="Delete"]')).click();
    await browser.pause(2500);
    const err = await (await $("p.text-red-400")).getText();
    console.log("[274 error]", err);
    expect(err).toContain("Couldn't move the exported video to the Recycle Bin");
    expect(fs.existsSync(files.lock)).toBe(true);
    const projects = await invoke<any[]>("list_projects_cmd");
    expect(projects.some((p) => p.id === ids.lock)).toBe(true);
  });
});
