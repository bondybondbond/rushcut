//! #329: `preview://` -- serves preview copies to the window's <video> elements.
//!
//! Tauri's built-in asset protocol answers each range request with at most 1,000 KiB, on the
//! window thread. Chromium waits 25 ms after a short reply before asking for the rest, so a heavy
//! 4K preview copy (220-530 Mbps peaks) starved and playback froze for 1-3 s. This route replies
//! with up to `MAX_REPLY` and reads the file off the window thread.
//!
//! It can only ever read `<16 hex>.mp4` directly inside the preview-copy folder. Originals, music
//! and exported films stay on the asset protocol.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use tauri::http::{header, Method, Request, Response, StatusCode};

pub const SCHEME: &str = "preview";
/// 4 MiB per 25 ms Chromium retry is about 1.3 Gbps, well over the 530 Mbps peaks measured on real
/// copies (#329: 0 freezes in 70 runs; 1,000 KiB replies froze).
pub const MAX_REPLY: u64 = 4 * 1024 * 1024;

/// The same folder the proxy writer uses (lib.rs): `%APPDATA%\rushcut\proxies`.
pub fn proxy_dir() -> Option<PathBuf> {
    std::env::var("APPDATA").ok().map(|a| PathBuf::from(a).join("rushcut").join("proxies"))
}

/// A preview copy's file name and nothing else: 16 hex digits + ".mp4". No separators, no
/// encoded bytes, no staging (`*.tmp.mp4`) or backup files.
fn is_preview_name(name: &str) -> bool {
    match name.strip_suffix(".mp4") {
        Some(stem) => stem.len() == 16 && stem.bytes().all(|b| b.is_ascii_hexdigit()),
        None => false,
    }
}

/// One `bytes=` range as (first, last), both inclusive and inside the file. None = refuse.
fn parse_range(value: &str, len: u64) -> Option<(u64, u64)> {
    let spec = value.strip_prefix("bytes=")?;
    if len == 0 || spec.contains(',') {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
    let (start, end) = if a.is_empty() {
        // suffix range: the last N bytes
        if !digits(b) {
            return None;
        }
        let n: u64 = b.parse().ok()?;
        if n == 0 {
            return None;
        }
        (len.saturating_sub(n), len - 1)
    } else {
        if !digits(a) {
            return None;
        }
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() {
            len - 1
        } else {
            if !digits(b) {
                return None;
            }
            b.parse::<u64>().ok()?.min(len - 1)
        };
        (start, end)
    };
    if start >= len || end < start {
        return None;
    }
    Some((start, end.min(start + MAX_REPLY - 1)))
}

fn status(code: StatusCode) -> Response<Vec<u8>> {
    let mut r = Response::new(Vec::new());
    *r.status_mut() = code;
    r
}

/// Answer one request. The file is opened, read and closed here, so no handle outlives a reply
/// and a background copy upgrade can rename a new file over this one.
pub fn serve(dir: &Path, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let head = request.method() == Method::HEAD;
    if !head && request.method() != Method::GET {
        return status(StatusCode::METHOD_NOT_ALLOWED);
    }
    // The raw path, never percent-decoded: a real preview name has nothing to decode.
    let name = request.uri().path().strip_prefix('/').unwrap_or("");
    if !is_preview_name(name) {
        return status(StatusCode::FORBIDDEN);
    }
    let Ok(mut file) = File::open(dir.join(name)) else {
        return status(StatusCode::NOT_FOUND);
    };
    let meta = match file.metadata() {
        Ok(m) if m.is_file() => m,
        _ => return status(StatusCode::NOT_FOUND),
    };
    let len = meta.len();
    // Changes when the copy is replaced. Seen live (#329): a player then stops with a read error, as
    // it does on the asset route, rather than joining old and new bytes.
    let stamp = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let base = Response::builder()
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::ETAG, format!("\"{len:x}-{stamp:x}\""));
    if head {
        return base
            .header(header::CONTENT_LENGTH, len)
            .body(Vec::new())
            .unwrap_or_else(|_| status(StatusCode::INTERNAL_SERVER_ERROR));
    }
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| parse_range(v, len));
    let Some((start, end)) = range else {
        // A <video> always asks for a range; a whole multi-GB file is never sent.
        let mut r = status(StatusCode::RANGE_NOT_SATISFIABLE);
        if let Ok(v) = format!("bytes */{len}").parse() {
            r.headers_mut().insert(header::CONTENT_RANGE, v);
        }
        return r;
    };
    let count = end - start + 1;
    let mut buf = Vec::with_capacity(count as usize);
    let read = file
        .seek(SeekFrom::Start(start))
        .and_then(|_| (&mut file).take(count).read_to_end(&mut buf));
    if read.is_err() || buf.len() as u64 != count {
        return status(StatusCode::INTERNAL_SERVER_ERROR);
    }
    base.status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
        .header(header::CONTENT_LENGTH, count)
        .body(buf)
        .unwrap_or_else(|_| status(StatusCode::INTERNAL_SERVER_ERROR))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(dir: &Path, path: &str, range: Option<&str>) -> Response<Vec<u8>> {
        let mut b = Request::builder().uri(format!("http://preview.localhost{path}"));
        if let Some(r) = range {
            b = b.header(header::RANGE, r);
        }
        serve(dir, &b.body(Vec::new()).unwrap())
    }

    fn head_of(r: &Response<Vec<u8>>, h: header::HeaderName) -> String {
        r.headers().get(h).and_then(|v| v.to_str().ok()).unwrap_or("").to_string()
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=4-6", 10), Some((4, 6)));
        assert_eq!(parse_range("bytes=4-99", 10), Some((4, 9)));
        assert_eq!(parse_range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(parse_range("bytes=-30", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=9-9", 10), Some((9, 9)));
        let big = 10 * MAX_REPLY;
        assert_eq!(parse_range("bytes=0-", big), Some((0, MAX_REPLY - 1)));
        assert_eq!(parse_range("bytes=5-", big), Some((5, MAX_REPLY + 4)));
        for bad in ["bytes=10-", "bytes=6-4", "bytes=-0", "bytes=-", "bytes=a-", "bytes=+1-",
                    "bytes=0-1,3-4", "items=0-1", "bytes=1"] {
            assert_eq!(parse_range(bad, 10), None, "{bad}");
        }
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    #[test]
    fn only_preview_names_in_the_folder() {
        let root = std::env::temp_dir().join(format!("rc329-{}", uuid::Uuid::new_v4()));
        let dir = root.join("proxies");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("0123456789abcdef.mp4"), b"0123456789").unwrap();
        std::fs::write(dir.join("0123456789abcdef.tmp.mp4"), b"x").unwrap();
        std::fs::write(root.join("0123456789abcdee.mp4"), b"outside").unwrap();

        let ok = get(&dir, "/0123456789abcdef.mp4", Some("bytes=2-4"));
        assert_eq!(ok.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(ok.body(), b"234");
        assert_eq!(head_of(&ok, header::CONTENT_RANGE), "bytes 2-4/10");
        assert_eq!(head_of(&ok, header::CONTENT_LENGTH), "3");

        for bad in ["/0123456789abcdef.tmp.mp4", "/../0123456789abcdee.mp4",
                    "/%2e%2e%2f0123456789abcdee.mp4", "/..%5c0123456789abcdee.mp4",
                    "/sub/0123456789abcdef.mp4", "/0123456789abcde.mp4",
                    "/0123456789abcdeff.mp4", "/0123456789abcdeg.mp4", "/rushcut.db", "/"] {
            assert_eq!(get(&dir, bad, Some("bytes=0-")).status(), StatusCode::FORBIDDEN, "{bad}");
        }
        assert_eq!(get(&dir, "/ffffffffffffffff.mp4", Some("bytes=0-")).status(), StatusCode::NOT_FOUND);
        let past = get(&dir, "/0123456789abcdef.mp4", Some("bytes=10-"));
        assert_eq!(past.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(head_of(&past, header::CONTENT_RANGE), "bytes */10");
        assert_eq!(get(&dir, "/0123456789abcdef.mp4", None).status(), StatusCode::RANGE_NOT_SATISFIABLE);

        // A replaced copy gets a new ETag, and a served file can be renamed over (no held handle).
        let first = head_of(&ok, header::ETAG);
        std::fs::write(dir.join("new.bin"), b"abcdefghijkl").unwrap();
        std::fs::rename(dir.join("new.bin"), dir.join("0123456789abcdef.mp4")).unwrap();
        let after = get(&dir, "/0123456789abcdef.mp4", Some("bytes=0-"));
        assert_ne!(head_of(&after, header::ETAG), first);
        assert_eq!(after.body(), b"abcdefghijkl");

        // A background upgrade must also be able to swap while a reply is mid-read (file open).
        let held = File::open(dir.join("0123456789abcdef.mp4")).unwrap();
        std::fs::write(dir.join("new2.bin"), b"zz").unwrap();
        std::fs::rename(dir.join("new2.bin"), dir.join("0123456789abcdef.mp4")).unwrap();
        drop(held);

        std::fs::remove_dir_all(&root).unwrap();
    }
}
