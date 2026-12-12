/**
 * Every frame the WebView actually draws, over raw CDP (Page.startScreencast), for checks that
 * element state cannot make: what was on screen, not which <video> said it was showing.
 */
const CDP = "http://127.0.0.1:9223"; // the isolated QA instance only

export async function startScreencast(): Promise<{ count: () => number; stop: () => Promise<string[]> }> {
  const targets = (await (await fetch(`${CDP}/json`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("screencast: no page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("screencast: connect failed"));
  });
  let id = 0;
  const send = (method: string, params: object = {}) => ws.send(JSON.stringify({ id: ++id, method, params }));
  const frames: string[] = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.method !== "Page.screencastFrame") return;
    frames.push(msg.params.data);
    send("Page.screencastFrameAck", { sessionId: msg.params.sessionId });
  };
  send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 640, everyNthFrame: 1 });
  return {
    count: () => frames.length,
    stop: async () => {
      send("Page.stopScreencast");
      ws.close();
      return frames;
    },
  };
}

/** Grey 16x9 thumbnail of the preview area of each frame, decoded in the page. */
export async function frameSignatures(frames: string[]): Promise<number[][]> {
  return (await browser.executeAsync((list: string[], done: (r: number[][]) => void) => {
    const v = Array.from(document.querySelectorAll("video")).find((x) => x.src) as HTMLVideoElement;
    const box = v.getBoundingClientRect();
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 9;
    const g = canvas.getContext("2d", { willReadFrequently: true })!;
    void (async () => {
      const out: number[][] = [];
      for (const data of list) {
        const img = new Image();
        img.src = `data:image/jpeg;base64,${data}`;
        await img.decode();
        const k = img.width / window.innerWidth;
        // the middle of the preview: clear of the letterbox, the card text is small within it
        g.drawImage(img, (box.left + box.width * 0.2) * k, (box.top + box.height * 0.1) * k,
          box.width * 0.6 * k, box.height * 0.8 * k, 0, 0, 16, 9);
        const px = g.getImageData(0, 0, 16, 9).data;
        const sig: number[] = [];
        for (let i = 0; i < px.length; i += 4) sig.push((px[i] + px[i + 1] + px[i + 2]) / 3);
        out.push(sig);
      }
      done(out);
    })();
  }, frames)) as number[][];
}

export const distance = (a: number[], b: number[]) => a.reduce((s, x, i) => s + Math.abs(x - b[i]), 0) / a.length;

/** A card (one colour, some text) or a black screen: nearly every cell matches the middle value. */
export const isFlat = (a: number[]) => {
  const median = [...a].sort((x, y) => x - y)[a.length >> 1];
  return a.filter((x) => Math.abs(x - median) < 8).length >= a.length * 0.8;
};
