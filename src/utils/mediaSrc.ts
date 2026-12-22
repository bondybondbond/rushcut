/**
 * #329: the one place that turns a video file path into a <video> address.
 *
 * Preview copies go through the app's own `preview://` route (src-tauri/src/preview_media.rs):
 * the built-in asset protocol sends at most 1,000 KiB per request, which froze heavy 4K copies.
 * Everything else (original clips) keeps the asset protocol.
 *
 * Every load of a clip video AND every "is this the original?" comparison must use this, or a
 * good preview copy is mistaken for the original and the fallback breaks.
 */
import { convertFileSrc } from "@tauri-apps/api/core";

/** The file name when `path` is a preview copy (`...\rushcut\proxies\<16 hex>.mp4`), else null. */
export function previewName(path: string): string | null {
  const m = /[\\/]rushcut[\\/]proxies[\\/]([0-9a-f]{16}\.mp4)$/i.exec(path);
  return m ? m[1] : null;
}

export function videoSrc(path: string): string {
  const name = previewName(path);
  return name ? convertFileSrc(name, "preview") : convertFileSrc(path);
}
