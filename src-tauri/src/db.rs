use dirs::data_dir;
use rusqlite::{Connection, params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ClipMeta {
    pub filename: String,
    pub local_path: String, // Windows path e.g. C:\clips\DJI_01.MP4
    pub size_bytes: i64,
    pub duration_ms: i64,
    pub width: i64,
    pub height: i64,
    pub has_audio: bool,
    pub thumbnail_data: Option<String>, // base64 data URI
    pub codec_name: Option<String>,     // e.g. "hevc", "h264"
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub file_count: i64,
    pub cut_count: i64,
    pub last_job_id: Option<String>,
    pub last_job_status: Option<String>,
    pub first_clip_thumbnail: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Clip {
    pub id: String,
    pub project_id: String,
    pub filename: String,
    pub local_path: String,
    pub duration_ms: i64,
    pub width: i64,
    pub height: i64,
    pub has_audio: bool,
    pub thumbnail_data: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    // -- Review fields (Batch 14c) --
    pub in_ms: Option<i64>,
    pub out_ms: Option<i64>,
    pub focal_x: Option<f64>,
    pub focal_y: Option<f64>,
    pub zoom_mode: Option<String>,  // static "gentle"/"medium"/"tight" OR Ken Burns "kb_<dir>_<ratio>_<speed>"
    pub include: i64,               // 1 = include, 0 = skip
    pub proxy_path: Option<String>,
    pub waveform_data: Option<String>,
    pub codec_name: Option<String>, // e.g. "hevc", "h264" — set at scan time, read by proxy gen
    pub clip_volume: f64,           // per-clip audio multiplier, default 1.0 (Batch J)
    pub proxy_status: Option<String>, // NULL | "queued" | "done" — Batch N background proxy state
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ProjectWithClips {
    pub project: Project,
    pub clips: Vec<Clip>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Job {
    pub id: String,
    pub project_id: String,
    pub status: String,
    pub progress_pct: i64,
    pub local_output_path: Option<String>,
    pub settings_json: Option<String>,
    pub error_message: Option<String>,
    pub analysis_summary: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    // Batch U1: live pipeline stage (e.g. "render", "zoom"), persisted on each
    // STAGE: line so the Render screen can restore the label on re-attach.
    pub current_stage: Option<String>,
    // #142: "Step N of M" position for the current_stage above, persisted the
    // same way for reattach. Both None when the stage carried no step info.
    pub current_stage_step: Option<i64>,
    pub current_stage_total: Option<i64>,
}

// ---------------------------------------------------------------------------
// DB path helper
// ---------------------------------------------------------------------------

pub fn db_path() -> std::path::PathBuf {
    // Opt-in override for the isolated QA E2E instance (#170). Checked FIRST so it wins
    // over the MSIX-container-redirected data_dir() an in-session binary launch would
    // otherwise resolve. Unset in every normal launch -> behaviour byte-identical.
    // This is the SOLE DB-path choke point in src-tauri/src (grep-verified: data_dir()
    // and "rushcut.db" appear nowhere else), so this one override isolates the whole DB.
    if let Ok(dir) = std::env::var("RUSHCUT_DATA_DIR") {
        if !dir.trim().is_empty() {
            return std::path::PathBuf::from(dir).join("rushcut.db");
        }
    }
    data_dir()
        .unwrap()
        .join("rushcut")
        .join("rushcut.db")
}

/// #289: the render timing log lives beside the DB (normal launch: %APPDATA%\rushcut,
/// isolated QA: RUSHCUT_DATA_DIR), never in %TEMP%. Derived from db_path() so it inherits
/// the same override. This function only builds the path: it never creates the directory
/// (an in-session MSIX Rust would create it in the package container; the pipeline
/// creates the real one).
pub fn timing_log_path() -> std::path::PathBuf {
    timing_log_path_for(&db_path())
}

fn timing_log_path_for(db: &std::path::Path) -> std::path::PathBuf {
    db.parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_default()
        .join("render-timing-log.jsonl")
}

/// #309: the render cache (saved clean picture for music-only re-exports) lives beside the
/// DB so it survives a WSL restart (it used to fall back to WSL /tmp because USERPROFILE is
/// not forwarded into the WSL spawn). Same contract as timing_log_path(): path only, the
/// pipeline creates the directory; RUSHCUT_DATA_DIR isolates the QA instance's cache.
pub fn render_cache_dir() -> std::path::PathBuf {
    render_cache_dir_for(&db_path())
}

fn render_cache_dir_for(db: &std::path::Path) -> std::path::PathBuf {
    db.parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_default()
        .join("render-cache")
}

#[cfg(test)]
mod timing_log_tests {
    use super::{render_cache_dir_for, timing_log_path_for};
    use std::path::PathBuf;

    #[test]
    fn log_sits_beside_the_db() {
        let p = timing_log_path_for(&PathBuf::from("X:\\data\\rushcut.db"));
        assert_eq!(p, PathBuf::from("X:\\data").join("render-timing-log.jsonl"));
    }

    #[test]
    fn render_cache_sits_beside_the_db() {
        let p = render_cache_dir_for(&PathBuf::from("X:\\data\\rushcut.db"));
        assert_eq!(p, PathBuf::from("X:\\data").join("render-cache"));
    }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

pub fn init(_app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let path = db_path();
    std::fs::create_dir_all(path.parent().unwrap())?;
    let conn = Connection::open(&path)?;
    conn.execute_batch("
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS clips (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            filename TEXT NOT NULL,
            local_path TEXT NOT NULL,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            width INTEGER NOT NULL DEFAULT 0,
            height INTEGER NOT NULL DEFAULT 0,
            has_audio INTEGER NOT NULL DEFAULT 0,
            thumbnail_data TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            FOREIGN KEY (project_id) REFERENCES projects(id)
        );
        CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            progress_pct INTEGER NOT NULL DEFAULT 0,
            local_output_path TEXT,
            settings_json TEXT,
            error_message TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (project_id) REFERENCES projects(id)
        );
    ")?;

    // Additive migration: analysis_summary column (Batch 13).
    // SQLite has no ADD COLUMN IF NOT EXISTS, so guard with pragma_table_info.
    let col_exists: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('jobs') WHERE name='analysis_summary'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !col_exists {
        conn.execute("ALTER TABLE jobs ADD COLUMN analysis_summary TEXT", [])?;
    }

    // Additive migration: current_stage column (Batch U1).
    // Persists the live pipeline stage so the Render screen can restore the
    // human-readable label when re-attaching to a render still in progress.
    let stage_col_exists: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('jobs') WHERE name='current_stage'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !stage_col_exists {
        conn.execute("ALTER TABLE jobs ADD COLUMN current_stage TEXT", [])?;
    }

    // Additive migration: current_stage_step / current_stage_total columns (#142).
    // Guarded independently per column, not a single representative check --
    // each ALTER is its own idempotent operation.
    let stage_step_col_exists: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('jobs') WHERE name='current_stage_step'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !stage_step_col_exists {
        conn.execute("ALTER TABLE jobs ADD COLUMN current_stage_step INTEGER", [])?;
    }
    let stage_total_col_exists: bool = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('jobs') WHERE name='current_stage_total'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !stage_total_col_exists {
        conn.execute("ALTER TABLE jobs ADD COLUMN current_stage_total INTEGER", [])?;
    }

    // #89: self-heal any pre-existing duplicate active jobs before adding the
    // unique index below, or index creation fails on dirty data. Keeps only
    // the newest pending/processing row per project; fails the rest. Runs
    // every startup — idempotent no-op once there are no duplicates left.
    conn.execute(
        "UPDATE jobs SET status = 'failed',
            error_message = 'Superseded by duplicate-render race guard cleanup (#89)',
            updated_at = ?1
         WHERE status IN ('pending','processing')
           AND id NOT IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at DESC) AS rn
               FROM jobs WHERE status IN ('pending','processing')
             ) WHERE rn = 1
           )",
        params![now()],
    )?;

    // #89: DB-level guard against duplicate concurrent renders for the same
    // project (race condition — start_job's SELECT-then-INSERT check has no
    // transaction spanning it). Must run after the self-heal UPDATE above.
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_per_project
         ON jobs(project_id) WHERE status IN ('pending','processing')",
        [],
    )?;

    // Additive migrations: per-clip review fields (Batch 14c) + waveform (Batch 15c) + codec (Batch 16) + clip_volume (Batch J).
    let clip_cols = [
        ("in_ms",        "INTEGER"),
        ("out_ms",       "INTEGER"),
        ("focal_x",      "REAL"),
        ("focal_y",      "REAL"),
        ("zoom_mode",    "TEXT"),
        ("include",      "INTEGER DEFAULT 0"),
        ("proxy_path",   "TEXT"),
        ("waveform_data","TEXT"),
        ("codec_name",   "TEXT"),
        ("clip_volume",  "REAL DEFAULT 1.0"),
        ("proxy_status", "TEXT"),
        ("proxy_claimed_at", "INTEGER"),
    ];
    for (col_name, col_type) in &clip_cols {
        let exists: bool = conn.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('clips') WHERE name=?1",
            params![col_name],
            |r| r.get::<_, i64>(0),
        )? > 0;
        if !exists {
            conn.execute(
                &format!("ALTER TABLE clips ADD COLUMN {} {}", col_name, col_type),
                [],
            )?;
        }
    }

    // Settings table — key/value store for one-time migrations (Batch 15a+).
    conn.execute(
        "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)",
        [],
    )?;

    // Batch 15a: one-time reset to explicit-add model (include=0).
    // Guarded by settings key so it only runs once, not on every startup.
    let already_reset: bool = conn.query_row(
        "SELECT COUNT(*) FROM settings WHERE key='batch15a_include_reset'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !already_reset {
        conn.execute("UPDATE clips SET include = 0", [])?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('batch15a_include_reset', 'done')",
            [],
        )?;
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Project helpers
// ---------------------------------------------------------------------------

pub fn insert_project(name: &str, project_id: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let ts = now();
    conn.execute(
        "INSERT INTO projects (id, name, created_at) VALUES (?1, ?2, ?3)",
        params![project_id, name, ts],
    )?;
    Ok(())
}

pub fn rename_project(project_id: &str, name: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "UPDATE projects SET name = ?1 WHERE id = ?2",
        params![name, project_id],
    )?;
    Ok(())
}

/// The export paths that are this project's to remove (#274, #320).
/// Used by delete_project_cmd and by the dialog's "has exports" check.
pub fn get_project_output_paths(project_id: &str) -> Result<Vec<String>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let mut stmt = conn.prepare(
        "SELECT project_id, status, local_output_path, created_at FROM jobs WHERE local_output_path IS NOT NULL",
    )?;
    // A row that cannot be read must abort the delete (#274), never be silently dropped.
    let rows = stmt
        .query_map([], |r| {
            Ok(OutputClaim {
                project_id: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                status: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                path: r.get(2)?,
                created_at: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(owned_output_paths(&rows, project_id))
}

/// One job's record of an export path.
struct OutputClaim {
    project_id: String,
    status: String,
    path: String,
    created_at: String,
}

/// Windows path equality: case, slash direction, `\\?\` prefix and trailing separators ignored.
fn path_key(path: &str) -> String {
    let p = path.replace('/', r"\").to_lowercase();
    p.strip_prefix(r"\\?\").unwrap_or(&p).trim_end_matches('\\').to_string()
}

/// Filenames are reused once a file is gone, so two projects can record the same path (#320).
/// A shared path is this project's only if it finished a film there, no other project has a
/// finished or running job on it, and every other project's job on it is older. Any doubt
/// leaves the file on disk. (A failed job can still have written a film, hence the age test.)
fn owned_output_paths(rows: &[OutputClaim], project_id: &str) -> Vec<String> {
    rows.iter()
        .filter(|mine| mine.project_id == project_id)
        .filter(|mine| {
            let key = path_key(&mine.path);
            let others: Vec<&OutputClaim> = rows
                .iter()
                .filter(|o| o.project_id != project_id && path_key(&o.path) == key)
                .collect();
            if others.is_empty() {
                return true;
            }
            let my_film = rows
                .iter()
                .filter(|r| r.project_id == project_id && r.status == "done" && path_key(&r.path) == key)
                .map(|r| r.created_at.as_str())
                .max();
            my_film.is_some_and(|at| {
                others.iter().all(|o| o.status == "failed" && o.created_at.as_str() < at)
            })
        })
        .map(|mine| mine.path.clone())
        .collect()
}

/// Delete a project and all its clips and jobs.
/// Schema has no ON DELETE CASCADE, so order matters: clips -> jobs -> projects.
pub fn delete_project(project_id: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute("DELETE FROM clips WHERE project_id = ?1", params![project_id])?;
    conn.execute("DELETE FROM jobs WHERE project_id = ?1", params![project_id])?;
    conn.execute("DELETE FROM projects WHERE id = ?1", params![project_id])?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Clip helpers
// ---------------------------------------------------------------------------

/// Insert a clip with core metadata only.
/// `include` is explicitly written as 0 — explicit-add model; user adds clips to film in Trimmer.
/// Never rely on the SQLite column DEFAULT — it was historically DEFAULT 1 and existing DBs
/// would keep that default even after migration code changes.
/// Other review fields (in_ms, out_ms, focal_x/y, zoom_mode, proxy_path)
/// intentionally omitted — set via update_clip_review / update_clip_proxy.
pub fn insert_clip(clip: &Clip) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "INSERT INTO clips (id, project_id, filename, local_path, duration_ms, width, height, has_audio, thumbnail_data, sort_order, created_at, include, codec_name)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 0, ?12)",
        params![
            clip.id,
            clip.project_id,
            clip.filename,
            clip.local_path,
            clip.duration_ms,
            clip.width,
            clip.height,
            clip.has_audio as i64,
            clip.thumbnail_data,
            clip.sort_order,
            clip.created_at,
            clip.codec_name,
        ],
    )?;
    Ok(())
}

/// Update per-clip review fields (set by user in the Review screen).
/// Clamps focal_x/focal_y to 0.0-1.0 range.
pub fn update_clip_review(
    clip_id: &str,
    in_ms: Option<i64>,
    out_ms: Option<i64>,
    focal_x: Option<f64>,
    focal_y: Option<f64>,
    zoom_mode: Option<String>,
    include: i64,
) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let fx = focal_x.map(|v| v.clamp(0.0, 1.0));
    let fy = focal_y.map(|v| v.clamp(0.0, 1.0));
    conn.execute(
        "UPDATE clips SET in_ms = ?1, out_ms = ?2, focal_x = ?3, focal_y = ?4,
         zoom_mode = ?5, include = ?6 WHERE id = ?7",
        params![in_ms, out_ms, fx, fy, zoom_mode, include, clip_id],
    )?;
    Ok(())
}

/// Trim-only save (#42): changes a clip's start and end and nothing else.
/// Never touches focal, zoom, include, volume or order. Returns the affected row count.
pub fn update_clip_trim(
    clip_id: &str,
    in_ms: Option<i64>,
    out_ms: Option<i64>,
) -> Result<usize, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute(
        "UPDATE clips SET in_ms = ?1, out_ms = ?2 WHERE id = ?3",
        params![in_ms, out_ms, clip_id],
    )
}

/// A clip's current start (#42): `None` if the row no longer exists, `Some(None)` for "from 0".
/// Read fresh by the media pass so a trim made while it runs is not overwritten.
pub fn get_clip_in_ms(clip_id: &str) -> Result<Option<Option<i64>>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.query_row("SELECT in_ms FROM clips WHERE id = ?1", params![clip_id], |r| r.get::<_, Option<i64>>(0))
        .optional()
}

/// Update the per-clip audio volume multiplier (set by user in the Arrange screen, Clips tab).
/// Clamps to 0.0-2.0 range.
pub fn update_clip_volume(clip_id: &str, clip_volume: f64) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let vol = clip_volume.clamp(0.0, 2.0);
    conn.execute(
        "UPDATE clips SET clip_volume = ?1 WHERE id = ?2",
        params![vol, clip_id],
    )?;
    Ok(())
}

/// Batch T2: fan-out a single source proxy to every clip in the project that
/// shares the same `local_path`. With proxy dedup, one encode of a source file
/// serves all cuts derived from it — this sets `proxy_path` + `proxy_status='done'`
/// for all of them in one UPDATE. Returns the number of clip rows updated.
pub fn set_proxy_for_all_clips_with_path(
    project_id: &str,
    local_path: &str,
    proxy_path: &str,
) -> Result<usize, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let rows = conn.execute(
        "UPDATE clips SET proxy_path = ?1, proxy_status = 'done'
         WHERE project_id = ?2 AND local_path = ?3",
        params![proxy_path, project_id, local_path],
    )?;
    Ok(rows)
}

/// Set the background proxy status for a clip (Batch N).
/// Valid values: "queued" | "done". Pass NULL/empty to clear (not normally needed).
pub fn set_clip_proxy_status(clip_id: &str, status: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "UPDATE clips SET proxy_status = ?1 WHERE id = ?2",
        params![status, clip_id],
    )?;
    Ok(())
}

/// Return all include=1 clips for a project for background proxy gen consideration (Batch N).
/// Returns ALL include=1 clips — run_bg_proxy_batch decides per-clip whether to skip
/// (already 2160p-valid proxy), upgrade (existing 1080p proxy → re-encode at 2160p),
/// or encode fresh. No proxy_status filter here: height check in Rust is authoritative.
pub fn get_clips_needing_bg_proxy(project_id: &str) -> Result<Vec<(String, String, Option<String>)>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let mut stmt = conn.prepare(
        "SELECT id, local_path, codec_name FROM clips
         WHERE project_id = ?1
           AND include = 1
         ORDER BY sort_order ASC",
    )?;
    let rows: Vec<(String, String, Option<String>)> = stmt
        .query_map(params![project_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

/// Return ALL clips for a project (regardless of include flag) for the Upload-time
/// all-clips proxy pre-build (Batch S4). The include=0 filter is intentionally absent —
/// the user hasn't selected clips yet; encode everything so by the time they reach
/// Render, proxies are warm. run_bg_proxy_batch handles per-clip codec/height decisions.
pub fn get_all_clips_for_bg_proxy(project_id: &str) -> Result<Vec<(String, String, Option<String>)>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let mut stmt = conn.prepare(
        "SELECT id, local_path, codec_name FROM clips
         WHERE project_id = ?1
         ORDER BY sort_order ASC",
    )?;
    let rows: Vec<(String, String, Option<String>)> = stmt
        .query_map(params![project_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

/// Batch S2: atomically claim a clip for encoding by setting proxy_status='encoding'.
/// Returns true if this caller now owns the encode slot; false if another batch
/// has already claimed it. Lock time is minimal — the UPDATE is the only DB write;
/// the FFmpeg work happens entirely outside this transaction.
pub fn claim_clip_for_encoding(clip_id: &str) -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let rows = conn.execute(
        "UPDATE clips SET proxy_status = 'encoding', proxy_claimed_at = CAST(strftime('%s','now') AS INTEGER)
         WHERE id = ?1 AND (proxy_status IS NULL OR proxy_status NOT IN ('encoding', 'done'))",
        params![clip_id],
    )?;
    Ok(rows == 1)
}

/// [#327] Keep a live claim alive while a background encode is held (suspended or waiting to
/// start): claims older than 900 s are treated as dead by the startup reset. Touches only a
/// row that is still 'encoding'; returns whether a row was refreshed.
pub fn refresh_encoding_claim(clip_id: &str) -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    refresh_encoding_claim_on(&conn, clip_id)
}

fn refresh_encoding_claim_on(conn: &Connection, clip_id: &str) -> Result<bool, rusqlite::Error> {
    let rows = conn.execute(
        "UPDATE clips SET proxy_claimed_at = CAST(strftime('%s','now') AS INTEGER)
         WHERE id = ?1 AND proxy_status = 'encoding'",
        params![clip_id],
    )?;
    Ok(rows == 1)
}

#[cfg(test)]
mod refresh_claim_tests {
    use super::refresh_encoding_claim_on;
    use rusqlite::Connection;

    #[test]
    fn refresh_touches_only_encoding_rows() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE clips (id TEXT PRIMARY KEY, proxy_status TEXT, proxy_claimed_at INTEGER);
             INSERT INTO clips VALUES ('enc','encoding',1000);
             INSERT INTO clips VALUES ('done','done',1000);
             INSERT INTO clips VALUES ('queued','queued',1000);
             INSERT INTO clips VALUES ('nul',NULL,NULL);",
        ).unwrap();
        assert!(refresh_encoding_claim_on(&c, "enc").unwrap());
        assert!(!refresh_encoding_claim_on(&c, "done").unwrap());
        assert!(!refresh_encoding_claim_on(&c, "queued").unwrap());
        assert!(!refresh_encoding_claim_on(&c, "nul").unwrap());
        assert!(!refresh_encoding_claim_on(&c, "missing").unwrap());
        let at = |id: &str| -> Option<i64> {
            c.query_row("SELECT proxy_claimed_at FROM clips WHERE id=?1", [id], |r| r.get(0)).unwrap()
        };
        assert!(at("enc").unwrap() > 1_000_000, "encoding row refreshed to now");
        assert_eq!(at("done"), Some(1000));
        assert_eq!(at("queued"), Some(1000));
        assert_eq!(at("nul"), None);
        let st: String = c.query_row("SELECT proxy_status FROM clips WHERE id='enc'", [], |r| r.get(0)).unwrap();
        assert_eq!(st, "encoding", "status untouched");
    }
}

/// Batch S2: reset stale 'encoding' claims for a project back to NULL.
/// Called once at the start of the FIRST batch for a project (before the
/// concurrency guard is set) to recover from a previous crashed session.
/// Must NOT be called when a concurrent batch is already running for the project,
/// as that would corrupt its active claims.
pub fn reset_stale_encoding_claims(project_id: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "UPDATE clips SET proxy_status = NULL WHERE project_id = ?1 AND proxy_status = 'encoding'",
        params![project_id],
    )?;
    Ok(())
}

/// U1b: reset 'done' clips whose proxy file no longer exists on disk (deleted externally,
/// e.g. by Windows Storage Sense, disk cleanup, or app data wipe between sessions).
/// Without this, encode_one_clip's claim_clip_for_encoding silently skips 'done' clips
/// even when the file is gone, leaving the Render gate stuck at N/total forever.
/// Returns the number of clips reset. Safe to call when no batch is running (called
/// from the same 'else' branch as reset_stale_encoding_claims in generate_proxies_cmd).
pub fn reset_done_with_missing_proxy(project_id: &str) -> Result<usize, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let mut stmt = conn.prepare(
        "SELECT id, proxy_path FROM clips
         WHERE project_id = ?1 AND proxy_status = 'done' AND proxy_path IS NOT NULL",
    )?;
    let rows: Vec<(String, String)> = stmt
        .query_map(params![project_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .filter_map(|r| r.ok())
        .collect();
    let mut count = 0usize;
    for (id, proxy_path) in rows {
        if !std::path::Path::new(&proxy_path).exists() {
            conn.execute(
                "UPDATE clips SET proxy_status = NULL, proxy_path = NULL WHERE id = ?1",
                params![id],
            )?;
            count += 1;
        }
    }
    Ok(count)
}

/// Batch T7: reset ALL stale 'encoding' claims across every project, time-guarded.
/// Called once at process startup (setup()), where no proxy batch is running in-process.
/// The `stale_secs` guard prevents clobbering a live encode owned by the *other* binary
/// instance (the two-instances-share-one-DB model): a claim younger than `stale_secs`
/// is left untouched. Legacy rows from crashed sessions have NULL/old timestamps and
/// are cleared. Returns the number of rows reset.
pub fn reset_all_encoding_claims(stale_secs: i64) -> Result<usize, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let rows = conn.execute(
        "UPDATE clips SET proxy_status = NULL, proxy_claimed_at = NULL
         WHERE proxy_status = 'encoding'
           AND (proxy_claimed_at IS NULL OR proxy_claimed_at < CAST(strftime('%s','now') AS INTEGER) - ?1)",
        params![stale_secs],
    )?;
    Ok(rows)
}

/// Batch R: return (id, local_path, proxy_path) for every include=1 clip in
/// sort_order. Used by get_proxy_readiness_cmd to mirror render.py's
/// per-clip proxy reuse gate (height + fps) against the live filesystem.
pub fn get_included_clips_with_proxy(
    project_id: &str,
) -> Result<Vec<(String, String, Option<String>)>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let mut stmt = conn.prepare(
        "SELECT id, local_path, proxy_path FROM clips
         WHERE project_id = ?1
           AND include = 1
         ORDER BY sort_order ASC",
    )?;
    let rows: Vec<(String, String, Option<String>)> = stmt
        .query_map(params![project_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

/// Update the thumbnail data for a clip (raw base64 JPEG, no data URI prefix).
pub fn update_clip_thumbnail(clip_id: &str, thumbnail_data: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "UPDATE clips SET thumbnail_data = ?1 WHERE id = ?2",
        params![thumbnail_data, clip_id],
    )?;
    Ok(())
}

/// Update the waveform PNG data for a clip (raw base64 PNG, no data URI prefix).
pub fn update_clip_waveform(clip_id: &str, waveform_data: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "UPDATE clips SET waveform_data = ?1 WHERE id = ?2",
        params![waveform_data, clip_id],
    )?;
    Ok(())
}

/// Insert a new cut row created by the user in the Trimmer (multi-cut model, Batch A).
/// Cut rows have include=1 and represent a specific trim selection of a source clip.
/// Source rows (include=0) are the pantry templates and are never modified by this function.
pub fn add_clip_cut(cut: &Clip) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "INSERT INTO clips (id, project_id, filename, local_path, duration_ms, width, height,
         has_audio, thumbnail_data, waveform_data, codec_name, proxy_path, sort_order, created_at,
         in_ms, out_ms, include)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 1)",
        params![
            cut.id,
            cut.project_id,
            cut.filename,
            cut.local_path,
            cut.duration_ms,
            cut.width,
            cut.height,
            cut.has_audio as i64,
            cut.thumbnail_data,
            cut.waveform_data,
            cut.codec_name,
            cut.proxy_path,
            cut.sort_order,
            cut.created_at,
            cut.in_ms,
            cut.out_ms,
        ],
    )?;
    Ok(())
}

/// Delete a single clip row by id. Used to remove cut rows from the filmstrip.
pub fn delete_clip(clip_id: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute("DELETE FROM clips WHERE id = ?1", params![clip_id])?;
    Ok(())
}

/// #241: proxy paths for the vacuum. Returns (all referenced, kept-alive).
/// "Kept-alive" = referenced by a clip of a project that was active within `active_days`
/// (PROJECT level: newest of project created_at, ANY of its clips' created_at, any job
/// updated_at, or any of its clips queued/encoding). A shared proxy is kept while ANY such
/// project references it. Timestamps are ISO-8601 with a T, so every comparison wraps the
/// column in datetime() (rust-tauri.md rule).
pub fn get_proxy_refs_for_vacuum(
    active_days: u32,
) -> Result<(Vec<String>, Vec<String>), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    let all: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT proxy_path FROM clips WHERE proxy_path IS NOT NULL AND proxy_path != ''",
        )?;
        let rows = stmt.query_map([], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
        rows
    };
    let window = format!("-{} days", active_days);
    let active: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT c.proxy_path FROM clips c
             LEFT JOIN projects p ON p.id = c.project_id
             WHERE c.proxy_path IS NOT NULL AND c.proxy_path != ''
               AND ( datetime(p.created_at) > datetime('now', ?1)
                  OR EXISTS (SELECT 1 FROM clips c2 WHERE c2.project_id = c.project_id
                             AND ( c2.proxy_status IN ('queued','encoding')
                                OR datetime(c2.created_at) > datetime('now', ?1) ))
                  OR EXISTS (SELECT 1 FROM jobs j WHERE j.project_id = c.project_id
                             AND datetime(j.updated_at) > datetime('now', ?1)) )",
        )?;
        let rows = stmt.query_map(params![window], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
        rows
    };
    Ok((all, active))
}

/// Returns true if the project has any clip with width >= 3840 or height >= 2160.
pub fn has_4k_clips(project_id: &str) -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM clips WHERE project_id = ?1 AND (width >= 3840 OR height >= 2160)",
        params![project_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

/// Update sort_order for a list of clip IDs. Caller passes clips in desired order;
/// each clip gets sort_order = its index in the list.
pub fn reorder_clips(clip_ids: &[String]) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute_batch("BEGIN")?;
    for (i, id) in clip_ids.iter().enumerate() {
        conn.execute(
            "UPDATE clips SET sort_order = ?1 WHERE id = ?2",
            params![i as i64, id],
        )?;
    }
    conn.execute_batch("COMMIT")?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Job helpers
// ---------------------------------------------------------------------------

pub fn insert_job(job: &Job) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.execute(
        "INSERT INTO jobs (id, project_id, status, progress_pct, local_output_path, settings_json, error_message, analysis_summary, created_at, updated_at, current_stage)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            job.id,
            job.project_id,
            job.status,
            job.progress_pct,
            job.local_output_path,
            job.settings_json,
            job.error_message,
            job.analysis_summary,
            job.created_at,
            job.updated_at,
            job.current_stage,
        ],
    )?;
    Ok(())
}

pub fn update_job_analysis(job_id: &str, analysis_summary: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let ts = now();
    conn.execute(
        "UPDATE jobs SET analysis_summary = ?1, updated_at = ?2 WHERE id = ?3",
        params![analysis_summary, ts, job_id],
    )?;
    Ok(())
}

/// #252: a job's live status only moves while the row is still active
/// ('pending' / 'processing'). A late PROGRESS line can therefore never flip a
/// failed / done row back to 'processing'. Returns Ok(true) when the row was
/// changed, Ok(false) when it was already terminal, Err on a real DB error
/// (never confuse the two: a busy DB is not "already terminal").
fn update_job_progress_on(conn: &Connection, job_id: &str, progress_pct: i64, status: &str, ts: &str) -> Result<bool, rusqlite::Error> {
    let n = conn.execute(
        "UPDATE jobs SET progress_pct = ?1, status = ?2, updated_at = ?3
         WHERE id = ?4 AND status IN ('pending','processing')",
        params![progress_pct, status, ts, job_id],
    )?;
    Ok(n > 0)
}

pub fn update_job_progress(job_id: &str, progress_pct: i64, status: &str) -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    update_job_progress_on(&conn, job_id, progress_pct, status, &now())
}

/// Batch U1: persist the live pipeline stage so the Render screen can restore
/// the human-readable label when re-attaching to an in-flight render.
/// #142: also persists the "Step N of M" position (both None when the stage
/// line carried no step/total, e.g. the one untagged early "Preparing clips" call).
pub fn update_job_stage(
    job_id: &str,
    stage: &str,
    step: Option<i64>,
    total: Option<i64>,
) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let ts = now();
    conn.execute(
        "UPDATE jobs SET current_stage = ?1, current_stage_step = ?2, current_stage_total = ?3, updated_at = ?4 WHERE id = ?5",
        params![stage, step, total, ts, job_id],
    )?;
    Ok(())
}

/// #252: terminal writes (done / failed) win only once. They apply only while
/// the row is still active, so a cancel that already marked the row failed is
/// not overwritten by a DONE line already sitting in the pipe, and a generic
/// "pipeline exited" message cannot overwrite "Render cancelled". Ok(true) =
/// this call decided the outcome; Ok(false) = someone else already did.
fn update_job_done_on(conn: &Connection, job_id: &str, output_path: &str, ts: &str) -> Result<bool, rusqlite::Error> {
    let n = conn.execute(
        "UPDATE jobs SET status = 'done', progress_pct = 100, local_output_path = ?1, updated_at = ?2
         WHERE id = ?3 AND status IN ('pending','processing')",
        params![output_path, ts, job_id],
    )?;
    Ok(n > 0)
}

fn update_job_error_on(conn: &Connection, job_id: &str, error_message: &str, ts: &str) -> Result<bool, rusqlite::Error> {
    let n = conn.execute(
        "UPDATE jobs SET status = 'failed', error_message = ?1, updated_at = ?2
         WHERE id = ?3 AND status IN ('pending','processing')",
        params![error_message, ts, job_id],
    )?;
    Ok(n > 0)
}

pub fn update_job_done(job_id: &str, output_path: &str) -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    update_job_done_on(&conn, job_id, output_path, &now())
}

pub fn update_job_error(job_id: &str, error_message: &str) -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    update_job_error_on(&conn, job_id, error_message, &now())
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

pub fn get_project_with_clips(project_id: &str) -> Result<ProjectWithClips, rusqlite::Error> {
    let conn = Connection::open(db_path())?;

    let project = conn.query_row(
        "SELECT id, name, created_at FROM projects WHERE id = ?1",
        params![project_id],
        |row| Ok(Project {
            id: row.get(0)?,
            name: row.get(1)?,
            created_at: row.get(2)?,
        }),
    )?;

    let mut stmt = conn.prepare(
        // Column index map:
        //  0:id  1:project_id  2:filename  3:local_path  4:duration_ms
        //  5:width  6:height  7:has_audio  8:thumbnail_data  9:sort_order
        // 10:created_at  11:in_ms  12:out_ms  13:focal_x  14:focal_y
        // 15:zoom_mode  16:include  17:proxy_path  18:waveform_data  19:codec_name
        // 20:clip_volume  21:proxy_status
        "SELECT id, project_id, filename, local_path, duration_ms, width, height,
                has_audio, thumbnail_data, sort_order, created_at,
                in_ms, out_ms, focal_x, focal_y, zoom_mode, include, proxy_path, waveform_data,
                codec_name, clip_volume, proxy_status
         FROM clips WHERE project_id = ?1 ORDER BY sort_order ASC",
    )?;
    let clips: Vec<Clip> = stmt
        .query_map(params![project_id], |row| {
            let has_audio_int: i64 = row.get(7)?;
            Ok(Clip {
                id: row.get(0)?,              // 0
                project_id: row.get(1)?,      // 1
                filename: row.get(2)?,        // 2
                local_path: row.get(3)?,      // 3
                duration_ms: row.get(4)?,     // 4
                width: row.get(5)?,           // 5
                height: row.get(6)?,          // 6
                has_audio: has_audio_int != 0, // 7
                thumbnail_data: row.get(8)?,  // 8
                sort_order: row.get(9)?,      // 9
                created_at: row.get(10)?,     // 10
                in_ms: row.get(11)?,          // 11
                out_ms: row.get(12)?,         // 12
                focal_x: row.get(13)?,        // 13
                focal_y: row.get(14)?,        // 14
                zoom_mode: row.get(15)?,      // 15
                include: row.get::<_, Option<i64>>(16)?.unwrap_or(0), // 16 — default 0 (explicit-add)
                proxy_path: row.get(17)?,     // 17
                waveform_data: row.get(18)?,  // 18
                codec_name: row.get(19)?,     // 19
                clip_volume: row.get::<_, Option<f64>>(20)?.unwrap_or(1.0), // 20 — default 1.0
                proxy_status: row.get(21)?,   // 21 — Batch N: NULL | "queued" | "done"
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(ProjectWithClips { project, clips })
}

/// Generic key/value read from the `settings` table (#13: last-used export folder).
pub fn get_setting(key: &str) -> Result<Option<String>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![key],
        |row| row.get(0),
    )
    .optional()
}

/// Generic key/value upsert into the `settings` table.
pub fn set_setting(key: &str, value: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    // #188: this is now the hot write path for every rc_* render pref. Two
    // rushcut.exe share the file -- wait out a transient lock, don't error.
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// Read the entire `settings` KV table (#188). Used once at renderer startup to
/// hydrate the render-pref write-through cache. Tiny table (a handful of rows per
/// project), so a full scan is fine.
pub fn get_all_settings() -> Result<Vec<(String, String)>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    // Two rushcut.exe share this file (#89); a pipeline/proxy write can hold the
    // lock briefly. Wait it out rather than surfacing SQLITE_BUSY as a hard error
    // (which would strand the renderer session on the localStorage fallback).
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Delete a single `settings` key (#188: `removeRenderPref` -> `delete_setting_cmd`).
/// No error if the key is absent.
pub fn delete_setting(key: &str) -> Result<(), rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute("DELETE FROM settings WHERE key = ?1", params![key])?;
    Ok(())
}

/// One-time localStorage -> `settings` migration (#188). Atomic: every entry AND
/// the completion marker commit together in one transaction, or nothing does --
/// an interrupted migration rolls back cleanly and re-runs next launch.
/// `INSERT OR IGNORE` so a pre-existing DB row ALWAYS wins over a (possibly stale)
/// localStorage value -- after migration, SQLite is the source of truth. The
/// caller skips this entirely once `marker_key` is present in the hydrated cache,
/// so re-entry is both guarded and harmless.
pub fn migrate_render_prefs(
    entries: &[(String, String)],
    marker_key: &str,
) -> Result<(), rusqlite::Error> {
    let mut conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    let tx = conn.transaction()?;
    for (k, v) in entries {
        tx.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            params![k, v],
        )?;
    }
    tx.execute(
        "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, 'done')",
        params![marker_key],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn get_job(job_id: &str) -> Result<Job, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.query_row(
        "SELECT id, project_id, status, progress_pct, local_output_path, settings_json, error_message, analysis_summary, created_at, updated_at, current_stage, current_stage_step, current_stage_total
         FROM jobs WHERE id = ?1",
        params![job_id],
        map_job_row,
    )
}

/// Shared rusqlite row -> Job mapper (column order must match the SELECT lists below).
fn map_job_row(row: &rusqlite::Row) -> Result<Job, rusqlite::Error> {
    Ok(Job {
        id: row.get(0)?,
        project_id: row.get(1)?,
        status: row.get(2)?,
        progress_pct: row.get(3)?,
        local_output_path: row.get(4)?,
        settings_json: row.get(5)?,
        error_message: row.get(6)?,
        analysis_summary: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        current_stage: row.get(10)?,
        current_stage_step: row.get(11)?,
        current_stage_total: row.get(12)?,
    })
}

/// Most recent in-flight job (pending or processing) for a project, if any.
/// Batch T5: lets the Render screen re-attach to a render still in progress.
pub fn get_active_job(project_id: &str) -> Result<Option<Job>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.query_row(
        "SELECT id, project_id, status, progress_pct, local_output_path, settings_json, error_message, analysis_summary, created_at, updated_at, current_stage, current_stage_step, current_stage_total
         FROM jobs WHERE project_id = ?1 AND status IN ('pending', 'processing')
         ORDER BY created_at DESC LIMIT 1",
        params![project_id],
        map_job_row,
    )
    .optional()
}

/// [#198] True when ANY render job, in ANY project and from either app instance sharing
/// this DB, is pending or processing. Background proxy upgrades use it so they never
/// compete with a render for the GPU encoder (the 10-minute render limit).
pub fn has_active_job() -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    // Two rushcut.exe share this file: wait out a brief lock instead of reading it as "render active".
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM jobs WHERE status IN ('pending', 'processing')",
        [],
        |row| row.get(0),
    )?;
    Ok(n > 0)
}

/// [#287] A job left 'pending'/'processing' by a crash counts as finished once it has been
/// idle this long (a live pipeline refreshes updated_at with every STAGE/PROGRESS line).
/// Bounds how long a dead row can block the temp/WSL sweeps. Named constant on purpose:
/// a silent retention change is the known failure of age-based cleanup.
pub const CRASHED_JOB_LIMIT_SECS: i64 = 6 * 3600;
/// [#287] A proxy encode claim younger than this is a live encode (same figure as the startup
/// claim reset, reset_all_encoding_claims(900)).
const PROXY_CLAIM_FRESH_SECS: i64 = 900;

/// [#287] Ids of jobs that are genuinely in flight: pending/processing AND not yet past
/// `limit_secs` idle. A row whose timestamps cannot be parsed is treated as live (the
/// conservative reading: never infer "dead" from garbage).
fn live_job_ids_on(conn: &Connection, limit_secs: i64) -> Result<Vec<String>, rusqlite::Error> {
    let clause = format!("-{} seconds", limit_secs);
    let mut stmt = conn.prepare(
        "SELECT id FROM jobs WHERE status IN ('pending','processing')
           AND (COALESCE(datetime(updated_at), datetime(created_at)) IS NULL
                OR COALESCE(datetime(updated_at), datetime(created_at)) > datetime('now', ?1))",
    )?;
    let rows = stmt.query_map(params![clause], |r| r.get::<_, String>(0))?;
    rows.collect()
}

/// [#287] Connection-level body of [`any_work_in_flight`] (testable on a scratch connection):
/// a live render job, OR a background proxy encode/upgrade with a fresh claim.
fn any_work_in_flight_on(conn: &Connection, limit_secs: i64) -> Result<bool, rusqlite::Error> {
    if !live_job_ids_on(conn, limit_secs)?.is_empty() {
        return Ok(true);
    }
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM clips WHERE proxy_status IN ('queued','encoding')
           AND proxy_claimed_at IS NOT NULL
           AND proxy_claimed_at > CAST(strftime('%s','now') AS INTEGER) - ?1",
        params![PROXY_CLAIM_FRESH_SECS],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

/// [#287] True while ANY render or background proxy work is in flight, read from the shared
/// DB (not in-memory state), so the second rushcut.exe is covered. Err = unreadable: callers
/// must treat that as "in flight" and delete nothing.
pub fn any_work_in_flight() -> Result<bool, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    any_work_in_flight_on(&conn, CRASHED_JOB_LIMIT_SECS)
}

/// [#287] Job ids the temp sweep must leave alone (live pending/processing jobs). Every other
/// job id, terminal or unknown to the DB, is eligible once past retention.
pub fn live_job_ids() -> Result<Vec<String>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    live_job_ids_on(&conn, CRASHED_JOB_LIMIT_SECS)
}

/// Batch U1c: every job still marked 'processing' that is older than `min_age_secs`.
/// Used by the startup self-heal in setup() to reconcile jobs whose binary was killed
/// mid-render while the WSL pipeline kept running. ONE param, called twice by the caller:
/// 60s for the file-exists->done scan (a finished file is proof at any age) and 900s for
/// the file-missing->failed scan (matches reset_all_encoding_claims; never clobbers a
/// live render in the other binary on the two-instances-share-one-DB model).
pub fn get_stuck_processing_jobs(min_age_secs: i64) -> Result<Vec<Job>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    let mut stmt = conn.prepare(
        "SELECT id, project_id, status, progress_pct, local_output_path, settings_json, error_message, analysis_summary, created_at, updated_at, current_stage, current_stage_step, current_stage_total
         FROM jobs WHERE status = 'processing' AND datetime(created_at) < datetime('now', ?1)
         ORDER BY created_at ASC",
    )?;
    let age_clause = format!("-{} seconds", min_age_secs);
    let rows = stmt.query_map(params![age_clause], map_job_row)?;
    rows.collect()
}

/// [#235] Startup self-heal for a job row left in 'pending'. start_job inserts the row as
/// 'pending' and it only becomes 'processing' on the pipeline's first PROGRESS line, so an app
/// kill or a hung pipeline before that point left a row nothing ever reconciled: has_active_job()
/// stayed true (every background proxy upgrade skipped) and start_job re-attached to the dead
/// job instead of starting a render. A live pipeline prints its first STAGE line about 6 s after
/// spawn and every later STAGE/PROGRESS line refreshes updated_at, so a 'pending' row whose
/// updated_at is older than `min_age_secs` (900 at the call site, as the 'processing' heal and
/// reset_all_encoding_claims use) has no live pipeline behind it. updated_at is the clock, not
/// created_at, so a render still emitting stage lines in the other app instance is never touched;
/// a malformed updated_at falls back to created_at, and a row with neither parseable is left
/// alone. Returns the ids it failed. 'processing' rows are not this function's business.
pub fn fail_stale_pending_jobs(min_age_secs: i64) -> Result<Vec<String>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    // Two rushcut.exe share this file: wait out a brief lock instead of failing the heal.
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    fail_stale_pending_jobs_on(&conn, min_age_secs, &|p| std::path::Path::new(p).exists())
}

/// Connection-level body of [`fail_stale_pending_jobs`] (testable on a scratch connection).
/// `output_exists` guards the one case where failing would be wrong: a finished output file.
fn fail_stale_pending_jobs_on(
    conn: &Connection,
    min_age_secs: i64,
    output_exists: &dyn Fn(&str) -> bool,
) -> Result<Vec<String>, rusqlite::Error> {
    const STALE: &str = "status = 'pending'
         AND COALESCE(datetime(updated_at), datetime(created_at)) < datetime('now', ?1)";
    let age_clause = format!("-{} seconds", min_age_secs);
    let stale: Vec<(String, Option<String>)> = {
        let mut stmt = conn.prepare(&format!("SELECT id, local_output_path FROM jobs WHERE {}", STALE))?;
        let rows = stmt.query_map(params![age_clause], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let mut failed = Vec::new();
    for (id, out) in stale {
        if out.as_deref().map(output_exists).unwrap_or(false) {
            continue; // a finished file exists: leave the row, never call it failed
        }
        // Same predicate again in the UPDATE: a job that moved on since the SELECT is not touched.
        let n = conn.execute(
            &format!(
                "UPDATE jobs SET status = 'failed', error_message = ?2, updated_at = ?3
                 WHERE id = ?4 AND {}",
                STALE
            ),
            params![age_clause, "Render did not start -- please try again", now(), id],
        )?;
        if n == 1 {
            failed.push(id);
        }
    }
    Ok(failed)
}

/// Most recent completed render (status 'done' with an output path) for a project, if any.
/// Batch T5: the Render screen shows this instead of auto-rendering a fresh job.
pub fn get_latest_render(project_id: &str) -> Result<Option<Job>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    conn.query_row(
        "SELECT id, project_id, status, progress_pct, local_output_path, settings_json, error_message, analysis_summary, created_at, updated_at, current_stage, current_stage_step, current_stage_total
         FROM jobs WHERE project_id = ?1 AND status = 'done' AND local_output_path IS NOT NULL
         ORDER BY created_at DESC LIMIT 1",
        params![project_id],
        map_job_row,
    )
    .optional()
}

pub fn list_projects() -> Result<Vec<ProjectSummary>, rusqlite::Error> {
    let conn = Connection::open(db_path())?;
    // Mark jobs that have been stuck in "processing" for over 60 minutes as failed.
    // Catches pipelines that crashed without emitting an error event.
    conn.execute(
        "UPDATE jobs SET status = 'failed', error_message = 'Pipeline timed out (no response for 60 min)'
         WHERE status = 'processing' AND datetime(created_at) < datetime('now', '-60 minutes')",
        [],
    )?;
    let mut stmt = conn.prepare(
        "SELECT
            p.id, p.name, p.created_at,
            (SELECT COUNT(DISTINCT local_path) FROM clips WHERE project_id = p.id) as file_count,
            (SELECT COUNT(*) FROM clips WHERE project_id = p.id AND include = 1) as cut_count,
            (SELECT id FROM jobs WHERE project_id = p.id ORDER BY created_at DESC LIMIT 1) as last_job_id,
            (SELECT status FROM jobs WHERE project_id = p.id ORDER BY created_at DESC LIMIT 1) as last_job_status,
            (SELECT thumbnail_data FROM clips WHERE project_id = p.id ORDER BY sort_order ASC LIMIT 1) as first_clip_thumbnail
         FROM projects p
         ORDER BY p.created_at DESC",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ProjectSummary {
                id: row.get(0)?,
                name: row.get(1)?,
                created_at: row.get(2)?,
                file_count: row.get(3)?,
                cut_count: row.get(4)?,
                last_job_id: row.get(5)?,
                last_job_status: row.get(6)?,
                first_clip_thumbnail: row.get(7)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

pub fn now() -> String {
    // ISO-8601 UTC without chrono dep — uses std time
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // Simple RFC-3339 approximation sufficient for sorting/display
    let s = secs;
    let sec = s % 60;
    let min = (s / 60) % 60;
    let hour = (s / 3600) % 24;
    let days = s / 86400;
    // days since epoch -> year/month/day (good enough for 2020-2099)
    let (year, month, day) = days_to_ymd(days);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", year, month, day, hour, min, sec)
}

fn days_to_ymd(mut days: u64) -> (u64, u64, u64) {
    days += 719468;
    let era = days / 146097;
    let doe = days % 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

#[cfg(test)]
mod stale_pending_tests {
    use super::fail_stale_pending_jobs_on;
    use rusqlite::Connection;

    const OLD: &str = "2020-01-01T00:00:00Z";
    const FRESH: &str = "2099-01-01T00:00:00Z"; // never older than now - 900 s

    // In-memory jobs table with the columns the heal reads/writes and the real unique index.
    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE jobs (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, local_output_path TEXT,
                                error_message TEXT, created_at TEXT, updated_at TEXT);
             CREATE UNIQUE INDEX idx_jobs_active_per_project ON jobs(project_id)
                 WHERE status IN ('pending','processing');",
        ).unwrap();
        c
    }
    fn add(c: &Connection, id: &str, project: &str, status: &str, created: &str, updated: &str, out: Option<&str>) {
        c.execute(
            "INSERT INTO jobs (id, project_id, status, local_output_path, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6)",
            rusqlite::params![id, project, status, out, created, updated],
        ).unwrap();
    }
    fn status(c: &Connection, id: &str) -> String {
        c.query_row("SELECT status FROM jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap()
    }
    // The has_active_job() predicate.
    fn active(c: &Connection) -> i64 {
        c.query_row("SELECT COUNT(*) FROM jobs WHERE status IN ('pending','processing')", [], |r| r.get(0)).unwrap()
    }
    fn no_file(_: &str) -> bool { false }

    #[test]
    fn stale_pending_is_failed_frees_the_project_and_is_idempotent() {
        let c = db();
        add(&c, "dead", "p1", "pending", OLD, OLD, None);
        // The bug this fixes: the dead row counts as an active render and holds the project's slot.
        assert_eq!(active(&c), 1);
        assert!(c.execute("INSERT INTO jobs (id, project_id, status) VALUES ('new','p1','pending')", []).is_err(),
                "a new render for the project is rejected while the dead row is active");
        let failed = fail_stale_pending_jobs_on(&c, 900, &no_file).unwrap();
        assert_eq!(failed, vec!["dead".to_string()]);
        assert_eq!(status(&c, "dead"), "failed");
        let msg: String = c.query_row("SELECT error_message FROM jobs WHERE id='dead'", [], |r| r.get(0)).unwrap();
        assert!(msg.is_ascii() && msg.contains("try again"));
        assert_eq!(active(&c), 0, "has_active_job() is false again");
        c.execute("INSERT INTO jobs (id, project_id, status, created_at, updated_at) VALUES ('new','p1','pending','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z')", []).unwrap();
        assert!(fail_stale_pending_jobs_on(&c, 900, &no_file).unwrap().is_empty(), "second run changes nothing");
        assert_eq!(status(&c, "new"), "pending");
    }

    #[test]
    fn negative_cases_are_never_touched() {
        let c = db();
        add(&c, "fresh", "p1", "pending", FRESH, FRESH, None);                 // just started
        add(&c, "live", "p2", "pending", OLD, FRESH, None);                    // old row, but still emitting stage lines
        add(&c, "proc", "p3", "processing", OLD, OLD, None);                   // 'processing' has its own heal
        add(&c, "done", "p4", "done", OLD, OLD, None);
        add(&c, "unk", "p5", "pending", "garbage", "garbage", None);           // age unknowable: leave it
        add(&c, "file", "p6", "pending", OLD, OLD, Some("C:/out.mp4"));        // finished output exists
        let failed = fail_stale_pending_jobs_on(&c, 900, &|p| p == "C:/out.mp4").unwrap();
        assert!(failed.is_empty(), "nothing here may be failed, got {:?}", failed);
        for (id, st) in [("fresh","pending"),("live","pending"),("proc","processing"),("done","done"),("unk","pending"),("file","pending")] {
            assert_eq!(status(&c, id), st, "{}", id);
        }
    }

    #[test]
    fn malformed_updated_at_falls_back_to_created_at() {
        let c = db();
        add(&c, "m", "p1", "pending", OLD, "garbage", None);
        assert_eq!(fail_stale_pending_jobs_on(&c, 900, &no_file).unwrap(), vec!["m".to_string()]);
    }

    #[test]
    fn real_timestamps_either_side_of_900_seconds() {
        // Guards the unit of the age clause (seconds, not minutes) with timestamps in the real
        // now() format, 60 s and 1000 s ago, rather than the far-past / far-future constants.
        let c = db();
        for (id, project, secs) in [("young", "p1", 60), ("old", "p2", 1000)] {
            let ts: String = c.query_row(
                &format!("SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now','-{} seconds')", secs), [], |r| r.get(0)).unwrap();
            add(&c, id, project, "pending", &ts, &ts, None);
        }
        assert_eq!(fail_stale_pending_jobs_on(&c, 900, &no_file).unwrap(), vec!["old".to_string()]);
        assert_eq!(status(&c, "young"), "pending");
    }

    #[test]
    fn age_boundary_follows_the_threshold() {
        let c = db();
        add(&c, "a", "p1", "pending", OLD, OLD, None);
        // A threshold far larger than the row's age spares it.
        assert!(fail_stale_pending_jobs_on(&c, 40 * 365 * 24 * 3600, &no_file).unwrap().is_empty());
        assert_eq!(status(&c, "a"), "pending");
    }
}

#[cfg(test)]
mod terminal_state_tests {
    use super::{update_job_done_on, update_job_error_on, update_job_progress_on};
    use rusqlite::Connection;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE jobs (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, progress_pct INTEGER,
                                local_output_path TEXT, error_message TEXT, updated_at TEXT);",
        ).unwrap();
        c
    }
    fn add(c: &Connection, id: &str, status: &str) {
        c.execute("INSERT INTO jobs (id, project_id, status, progress_pct) VALUES (?1,'p',?2,0)", rusqlite::params![id, status]).unwrap();
    }
    fn st(c: &Connection, id: &str) -> (String, i64, Option<String>) {
        c.query_row("SELECT status, progress_pct, error_message FROM jobs WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    }

    #[test]
    fn normal_render_goes_pending_processing_done() {
        let c = db();
        add(&c, "j", "pending");
        assert!(update_job_progress_on(&c, "j", 10, "processing", "t").unwrap());
        assert_eq!(st(&c, "j").0, "processing");
        assert!(update_job_progress_on(&c, "j", 60, "processing", "t").unwrap());
        assert!(update_job_done_on(&c, "j", "C:/o.mp4", "t").unwrap());
        assert_eq!(st(&c, "j"), ("done".to_string(), 100, None));
    }

    #[test]
    fn late_progress_cannot_revive_a_failed_or_done_row() {
        let c = db();
        add(&c, "f", "processing");
        assert!(update_job_error_on(&c, "f", "boom", "t").unwrap());
        assert!(!update_job_progress_on(&c, "f", 55, "processing", "t").unwrap());
        assert_eq!(st(&c, "f"), ("failed".to_string(), 0, Some("boom".to_string())));
        add(&c, "d", "processing");
        assert!(update_job_done_on(&c, "d", "C:/o.mp4", "t").unwrap());
        assert!(!update_job_progress_on(&c, "d", 5, "processing", "t").unwrap());
        assert_eq!(st(&c, "d").0, "done");
    }

    #[test]
    fn cancel_then_generic_exit_error_keeps_render_cancelled_and_reports_no_change() {
        let c = db();
        add(&c, "j", "processing");
        assert!(update_job_error_on(&c, "j", "Render cancelled", "t").unwrap());
        // run_pipeline's later "Pipeline exited with status" write must not win or emit.
        assert!(!update_job_error_on(&c, "j", "Pipeline exited with status: 15", "t").unwrap());
        assert_eq!(st(&c, "j").2.as_deref(), Some("Render cancelled"));
    }

    #[test]
    fn cancel_then_done_already_in_pipe_stays_cancelled_and_done_after_cancel_is_a_noop() {
        let c = db();
        add(&c, "j", "processing");
        assert!(update_job_error_on(&c, "j", "Render cancelled", "t").unwrap());
        assert!(!update_job_done_on(&c, "j", "C:/o.mp4", "t").unwrap());
        assert_eq!(st(&c, "j").0, "failed");
        // Other order: done first, then a cancel is a no-op (no kill, no event upstream).
        add(&c, "k", "processing");
        assert!(update_job_done_on(&c, "k", "C:/o.mp4", "t").unwrap());
        assert!(!update_job_error_on(&c, "k", "Render cancelled", "t").unwrap());
        assert_eq!(st(&c, "k").0, "done");
    }

    #[test]
    fn genuine_failure_is_written_once() {
        let c = db();
        add(&c, "j", "processing");
        assert!(update_job_error_on(&c, "j", "ffmpeg died", "t").unwrap());
        assert!(!update_job_error_on(&c, "j", "Pipeline exited with status: 1", "t").unwrap());
        assert_eq!(st(&c, "j").2.as_deref(), Some("ffmpeg died"));
    }
}

#[cfg(test)]
mod in_flight_tests {
    use super::{any_work_in_flight_on, live_job_ids_on, CRASHED_JOB_LIMIT_SECS};
    use rusqlite::Connection;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE jobs (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, created_at TEXT, updated_at TEXT);
             CREATE TABLE clips (id TEXT PRIMARY KEY, proxy_status TEXT, proxy_claimed_at INTEGER);",
        ).unwrap();
        c
    }
    fn ago(c: &Connection, secs: i64) -> String {
        c.query_row(&format!("SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now','-{} seconds')", secs), [], |r| r.get(0)).unwrap()
    }
    fn job(c: &Connection, id: &str, status: &str, created: &str, updated: &str) {
        c.execute("INSERT INTO jobs VALUES (?1,'p',?2,?3,?4)", rusqlite::params![id, status, created, updated]).unwrap();
    }
    fn claim(c: &Connection, id: &str, status: &str, claimed_ago: Option<i64>) {
        let at: Option<i64> = claimed_ago.map(|s| c.query_row(
            &format!("SELECT CAST(strftime('%s','now') AS INTEGER) - {}", s), [], |r| r.get(0)).unwrap());
        c.execute("INSERT INTO clips VALUES (?1,?2,?3)", rusqlite::params![id, status, at]).unwrap();
    }

    #[test]
    fn idle_db_is_not_in_flight() {
        let c = db();
        job(&c, "done", "done", &ago(&c, 99999), &ago(&c, 99999));
        job(&c, "failed", "failed", &ago(&c, 99999), &ago(&c, 99999));
        assert!(!any_work_in_flight_on(&c, CRASHED_JOB_LIMIT_SECS).unwrap());
        assert!(live_job_ids_on(&c, CRASHED_JOB_LIMIT_SECS).unwrap().is_empty());
    }

    #[test]
    fn live_and_crashed_jobs_either_side_of_the_limit() {
        let c = db();
        let limit = CRASHED_JOB_LIMIT_SECS;
        job(&c, "live", "processing", &ago(&c, limit * 2), &ago(&c, 60));         // old row, still emitting
        job(&c, "young", "pending", &ago(&c, limit - 600), &ago(&c, limit - 600)); // just inside the limit
        job(&c, "crashed", "processing", &ago(&c, limit + 600), &ago(&c, limit + 600)); // past the limit
        let mut live = live_job_ids_on(&c, limit).unwrap();
        live.sort();
        assert_eq!(live, vec!["live".to_string(), "young".to_string()]);
        assert!(any_work_in_flight_on(&c, limit).unwrap());
    }

    #[test]
    fn only_a_crashed_job_does_not_block_forever() {
        let c = db();
        job(&c, "crashed", "processing", &ago(&c, CRASHED_JOB_LIMIT_SECS + 600), &ago(&c, CRASHED_JOB_LIMIT_SECS + 600));
        assert!(!any_work_in_flight_on(&c, CRASHED_JOB_LIMIT_SECS).unwrap());
    }

    #[test]
    fn unparseable_timestamps_count_as_live() {
        let c = db();
        job(&c, "garbage", "processing", "garbage", "garbage");
        assert!(any_work_in_flight_on(&c, CRASHED_JOB_LIMIT_SECS).unwrap());
    }

    #[test]
    fn proxy_work_counts_only_with_a_fresh_claim() {
        let c = db();
        claim(&c, "stale", "encoding", Some(5000));   // abandoned claim
        claim(&c, "nullq", "queued", None);           // queued, never claimed
        claim(&c, "donec", "done", Some(10));         // finished
        assert!(!any_work_in_flight_on(&c, CRASHED_JOB_LIMIT_SECS).unwrap());
        claim(&c, "fresh", "encoding", Some(30));
        assert!(any_work_in_flight_on(&c, CRASHED_JOB_LIMIT_SECS).unwrap());
    }
}

#[cfg(test)]
mod owned_output_paths_tests {
    use super::{owned_output_paths, OutputClaim};

    fn job(project: &str, status: &str, path: &str, created: &str) -> OutputClaim {
        OutputClaim { project_id: project.into(), status: status.into(), path: path.into(), created_at: created.into() }
    }
    const P: &str = r"C:\films\trip-01.mp4";

    #[test]
    fn unshared_paths_are_kept_whatever_the_status() {
        let rows = [job("a", "failed", P, "1"), job("b", "done", r"C:\films\trip-02.mp4", "2")];
        assert_eq!(owned_output_paths(&rows, "a"), vec![P.to_string()]);
    }
    #[test]
    fn failed_then_reused_belongs_to_the_later_film() {
        let rows = [job("a", "failed", P, "1"), job("b", "done", P, "2")];
        assert!(owned_output_paths(&rows, "a").is_empty());
        assert_eq!(owned_output_paths(&rows, "b"), vec![P.to_string()]);
    }
    #[test]
    fn two_films_or_a_running_job_keep_the_file() {
        for status in ["done", "pending", "processing"] {
            let rows = [job("a", "done", P, "2"), job("b", status, P, "1")];
            assert!(owned_output_paths(&rows, "a").is_empty(), "{status}");
        }
    }
    #[test]
    fn a_later_failed_job_keeps_the_file() {
        // it may have written a film before being marked failed
        let rows = [job("a", "done", P, "1"), job("b", "failed", P, "2")];
        assert!(owned_output_paths(&rows, "a").is_empty());
        assert!(owned_output_paths(&rows, "b").is_empty());
    }
    #[test]
    fn spelling_differences_are_one_file() {
        for other in [r"c:\FILMS\Trip-01.mp4", "C:/films/trip-01.mp4", r"\\?\C:\films\trip-01.mp4"] {
            let rows = [job("a", "failed", P, "1"), job("b", "done", other, "2")];
            assert!(owned_output_paths(&rows, "a").is_empty(), "{other}");
        }
    }
}
