// Run: pnpm exec tsx src/utils/mediaSrc.selftest.ts
import assert from "node:assert/strict";
import { previewName, videoSrc } from "./mediaSrc";

const dir = "C:\\Users\\x\\AppData\\Roaming\\rushcut\\proxies\\";
assert.equal(previewName(`${dir}0123456789abcdef.mp4`), "0123456789abcdef.mp4");
assert.equal(previewName("C:/a/rushcut/proxies/0123456789ABCDEF.mp4"), "0123456789ABCDEF.mp4");

for (const other of [
  "C:\\clips\\DJI_0001.MP4",
  "C:\\clips\\0123456789abcdef.mp4",
  `${dir}0123456789abcdef.tmp.mp4`,
  `${dir}0123456789abcde.mp4`,
  `${dir}sub\\0123456789abcdef.mp4`,
  "C:\\proxies\\0123456789abcdef.mp4",
]) {
  assert.equal(previewName(other), null, other);
}
// Which route each kind of file takes.
(globalThis as any).window = {
  __TAURI_INTERNALS__: { convertFileSrc: (p: string, protocol = "asset") => `${protocol}:${p}` },
};
assert.equal(videoSrc(`${dir}0123456789abcdef.mp4`), "preview:0123456789abcdef.mp4");
assert.equal(videoSrc("C:\\clips\\DJI_0001.MP4"), "asset:C:\\clips\\DJI_0001.MP4");
console.log("mediaSrc: all checks passed");
