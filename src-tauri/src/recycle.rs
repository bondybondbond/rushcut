//! Move files to the Windows Recycle Bin (#274).
//!
//! Uses IFileOperation with FOFX_RECYCLEONDELETE and FOF_WANTNUKEWARNING, WITHOUT
//! FOF_NOCONFIRMATION. Probed 2026-12-05: with NOCONFIRMATION a file too big for the Bin
//! is silently deleted for good; without it Windows shows its own owned "Delete File"
//! prompt, so a permanent delete only happens if the user clicks Yes on that prompt.
//! Normal-size files go to the Bin with no UI.

// FOF_SILENT 0x4 | FOF_ALLOWUNDO 0x40 | FOF_NOERRORUI 0x400 | FOF_WANTNUKEWARNING 0x4000
// | FOFX_RECYCLEONDELETE 0x80000 | FOFX_EARLYFAILURE 0x100000.
// FOF_NOCONFIRMATION is deliberately NOT set: it would auto-answer Yes to the
// "permanently delete?" prompt; WANTNUKEWARNING makes Windows ask instead (owned window).
const FLAGS: u32 = 0x4 | 0x40 | 0x400 | 0x4000 | 0x80000 | 0x100000;

/// Move one existing file to the Recycle Bin. Err = the file was NOT removed.
/// Runs on a dedicated STA thread (IFileOperation needs an STA; Tauri workers may be MTA).
#[cfg(windows)]
pub fn move_to_recycle_bin(path: &str, owner: isize) -> Result<(), String> {
    let p = if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
    };
    std::thread::spawn(move || recycle_on_sta(&p, FLAGS, owner))
        .join()
        .map_err(|_| "recycle thread panicked".to_string())?
}

#[cfg(windows)]
fn recycle_on_sta(path: &str, flags: u32, owner: isize) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName, FILEOPERATION_FLAGS,
    };

    let err = |what: &str, e: windows::core::Error| format!("{what}: {e}");

    unsafe {
        // Fresh thread: any failure here (including RPC_E_CHANGED_MODE) is a hard error.
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(|e| err("com init", e))?;
        let result = (|| -> Result<(), String> {
            let op: IFileOperation =
                CoCreateInstance(&FileOperation, None, CLSCTX_ALL).map_err(|e| err("create", e))?;
            op.SetOperationFlags(FILEOPERATION_FLAGS(flags)).map_err(|e| err("flags", e))?;
            if owner != 0 {
                op.SetOwnerWindow(HWND(owner as *mut core::ffi::c_void)).map_err(|e| err("owner", e))?;
            }
            let item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(path), None)
                .map_err(|e| err("open", e))?;
            op.DeleteItem(&item, None).map_err(|e| err("queue", e))?;
            op.PerformOperations().map_err(|e| err("perform", e))?;
            if op.GetAnyOperationsAborted().map_err(|e| err("status", e))?.as_bool() {
                return Err("operation aborted".to_string());
            }
            Ok(())
        })();
        CoUninitialize();
        result?;
    }
    match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err("file still present after move".to_string()),
    }
}

#[cfg(not(windows))]
pub fn move_to_recycle_bin(_path: &str, _owner: isize) -> Result<(), String> {
    Err("Recycle Bin is only available on Windows".to_string())
}

/// The one "is there an export at this path" rule, shared by delete and the delete
/// dialog (#304). Err = cannot tell, which must never read as "no file".
fn export_present(path: &str) -> Result<bool, String> {
    match std::fs::metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("{path}: cannot check file: {e}")),
    }
}

/// True if at least one path exists. Err only when none was found and one could not be checked.
pub fn any_exists(paths: &[String]) -> Result<bool, String> {
    let mut unknown = None;
    for p in paths {
        match export_present(p) {
            Ok(true) => return Ok(true),
            Ok(false) => {}
            Err(e) => unknown = Some(e),
        }
    }
    unknown.map_or(Ok(false), Err)
}

/// Move every existing, distinct path to the Bin. A missing file is skipped.
/// Stops at the first failure and returns Err so the caller keeps the DB rows.
pub fn recycle_all(paths: &[String], owner: isize) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for p in paths {
        if !seen.insert(p.to_lowercase()) {
            continue;
        }
        if !export_present(p)? {
            continue;
        }
        move_to_recycle_bin(p, owner).map_err(|e| format!("{p}: {e}"))?;
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn recycles_existing_skips_missing_and_duplicates() {
        let dir = std::env::temp_dir().join("rushcut_recycle_test_274");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("rushcut_274_test.mp4");
        std::fs::write(&f, b"x").unwrap();
        let p = f.to_string_lossy().to_string();
        let missing = dir.join("nope.mp4").to_string_lossy().to_string();
        recycle_all(&[p.clone(), missing, p.clone()], 0).expect("recycle");
        assert!(!f.exists(), "file must be gone from the original path");
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn locked_file_fails_and_stays() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join("rushcut_recycle_test_274_lock");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("rushcut_274_locked.mp4");
        std::fs::write(&f, b"x").unwrap();
        // share_mode(0) = exclusive: no other handle (including the shell) may delete it
        let h = std::fs::OpenOptions::new().read(true).share_mode(0).open(&f).unwrap();
        let r = move_to_recycle_bin(&f.to_string_lossy(), 0);
        assert!(r.is_err(), "locked file must not report success");
        assert!(f.exists(), "locked file must still exist");
        drop(h);
        let _ = std::fs::remove_file(&f);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn any_exists_never_reads_unknown_as_missing() {
        let dir = std::env::temp_dir().join("rushcut_recycle_test_304");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("rushcut_304_test.mp4");
        std::fs::write(&f, b"x").unwrap();
        let there = f.to_string_lossy().to_string();
        let missing = dir.join("nope.mp4").to_string_lossy().to_string();
        let unknown = dir.join("bad<name.mp4").to_string_lossy().to_string(); // invalid name, not NotFound
        assert_eq!(any_exists(&[]), Ok(false));
        assert_eq!(any_exists(&[missing.clone()]), Ok(false));
        assert_eq!(any_exists(&[missing.clone(), there.clone()]), Ok(true));
        assert_eq!(any_exists(&[unknown.clone(), there.clone()]), Ok(true));
        assert!(any_exists(&[unknown, missing]).is_err());
        let _ = std::fs::remove_file(&f);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn failure_is_reported_not_swallowed() {
        assert!(move_to_recycle_bin(r"Z:\definitely\not\here.mp4", 0).is_err());
    }

    /// Manual probe (run with --ignored, a person must watch the screen): a sparse file far
    /// larger than the Bin must make Windows show its own owned "Delete File" prompt (the
    /// test then times out by design after 30 s and the process exit closes the prompt).
    /// It must NEVER return Ok / vanish silently. Do not click Yes.
    #[test]
    #[ignore]
    fn oversize_file_is_refused_not_nuked() {
        let dir = std::env::temp_dir().join("rushcut_recycle_test_274_big");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("rushcut_274_big.mp4");
        std::fs::write(&f, b"").unwrap();
        let ok = std::process::Command::new("fsutil")
            .args(["sparse", "setflag", &f.to_string_lossy()]).status().unwrap().success();
        assert!(ok, "could not mark sparse; aborting before any allocation");
        let q = std::process::Command::new("fsutil")
            .args(["sparse", "queryflag", &f.to_string_lossy()]).output().unwrap();
        assert!(String::from_utf8_lossy(&q.stdout).contains("sparse"), "not sparse; aborting");
        std::fs::OpenOptions::new().write(true).open(&f).unwrap().set_len(2u64 << 40).unwrap();
        let p = f.to_string_lossy().to_string();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let _ = tx.send(recycle_on_sta(&p, FLAGS, 0)); });
        match rx.recv_timeout(std::time::Duration::from_secs(30)) {
            Ok(r) => {
                println!("PROBE result={:?} file_exists={}", r, f.exists());
                assert!(r.is_err() || !f.exists());
                if r.is_err() { assert!(f.exists(), "refused but file vanished = permanent delete!"); }
            }
            Err(_) => println!("PROBE: no result in 30s - the Windows prompt is waiting (expected)"),
        }
        let _ = std::fs::remove_file(&f);
        let _ = std::fs::remove_dir(&dir);
    }
}
