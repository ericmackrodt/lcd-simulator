/**
 * Main-thread client for the WASM worker.
 * Creates the worker, waits for ready, and exposes async processImageData.
 */

import WasmWorker from "./wasm-worker?worker";

const worker = new WasmWorker();

let readyResolve: () => void;
let readyReject: (err: unknown) => void;
export const wasmReady: Promise<void> = new Promise((resolve, reject) => {
  readyResolve = resolve;
  readyReject = reject;
});

let _buffer: ArrayBuffer | null = null;
let _view: Uint8Array | null = null;

// Only init lifecycle: ready / error
worker.addEventListener(
  "message",
  (e: MessageEvent<{ type: string; error?: string }>) => {
    const d = e.data;
    if (d?.type === "ready") readyResolve();
    else if (d?.type === "error")
      readyReject(new Error(d?.error ?? "Worker init failed"));
  }
);

worker.addEventListener("error", (e) => {
  readyReject(e);
});

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Run one LCD frame on the provided ImageData in the worker.
 * Returns the modified ImageData (do not use the input after calling).
 * Reuses a single buffer when dimensions are unchanged.
 */
export function processImageData(
  imageData: ImageData,
  monitorType: number,
  horizontalViewAngle: number,
  verticalViewAngle: number,
  colorDepth: number,
  crosstalkStrength: number,
  backlightBleedPercent: number,
  unevenBacklightBleed: number,
  saturation: number,
  backlightKelvin: number,
  enableDither: boolean,
  enableMatrixOverlay: boolean,
  enablePixelGrid: boolean
): Promise<ImageData> {
  const { width, height, data } = imageData;
  const pixelBytes = width * height * 4;

  if (!_buffer || _buffer.byteLength < pixelBytes) {
    _buffer = new ArrayBuffer(pixelBytes);
    _view = new Uint8Array(_buffer);
  }
  _view!.set(data);

  const bufferToSend = _buffer!;
  _buffer = null;
  _view = null;

  return new Promise<ImageData>((resolve, reject) => {
    const onDone = (
      e: MessageEvent<{ type: string; buffer?: ArrayBuffer }>
    ) => {
      if (e.data?.type !== "done") return;
      worker.removeEventListener("message", onDone);
      const buffer = e.data.buffer;
      if (!buffer || buffer.byteLength < pixelBytes) {
        reject(
          new Error(
            `Worker returned invalid buffer (got ${
              buffer?.byteLength ?? 0
            }, need ${pixelBytes})`
          )
        );
        return;
      }
      _buffer = buffer;
      _view = new Uint8Array(buffer);
      const result = new ImageData(width, height);
      result.data.set(_view.subarray(0, pixelBytes));
      resolve(result);
    };

    worker.addEventListener("message", onDone);
    worker.postMessage(
      {
        type: "process",
        buffer: bufferToSend,
        width,
        height,
        monitorType,
        horizontalViewAngle,
        verticalViewAngle,
        colorDepth,
        crosstalkStrength,
        backlightBleedPercent,
        unevenBacklightBleed,
        saturation,
        backlightKelvin,
        enableDither: enableDither ? 1 : 0,
        enableMatrixOverlay: enableMatrixOverlay ? 1 : 0,
        enablePixelGrid: enablePixelGrid ? 1 : 0,
      },
      [bufferToSend]
    );
  });
}
