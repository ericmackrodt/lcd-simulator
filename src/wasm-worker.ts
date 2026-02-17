/**
 * Web Worker: runs WASM processFrame off the main thread.
 * Imports wasm-init so it loads and uses the same WASM module.
 */

import { wasmReady, processPixels } from "./wasm-init";

// Signal ready when WASM has loaded
wasmReady
  .then(() => self.postMessage({ type: "ready" }))
  .catch((err) => self.postMessage({ type: "error", error: String(err) }));

type ProcessMessage = {
  type: "process";
  buffer: ArrayBuffer;
  width: number;
  height: number;
  monitorType: number;
  horizontalViewAngle: number;
  verticalViewAngle: number;
  colorDepth: number;
  crosstalkStrength: number;
  backlightBleedPercent: number;
  unevenBacklightBleed: number;
  saturation: number;
  backlightKelvin: number;
  enableDither: number;
  enableMatrixOverlay: number;
  enablePixelGrid: number;
};

let _dataView: Uint8Array | null = null;

self.onmessage = async (e: MessageEvent<ProcessMessage>) => {
  const msg = e.data;
  if (msg.type !== "process") return;

  await wasmReady;

  const {
    buffer,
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
    enableDither,
    enableMatrixOverlay,
    enablePixelGrid,
  } = msg;

  // View over the transferred buffer; processPixels writes into it in place.
  if (!_dataView || _dataView.buffer !== buffer) {
    _dataView = new Uint8Array(buffer);
  }
  processPixels(
    _dataView,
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
    enableDither !== 0,
    enableMatrixOverlay !== 0,
    enablePixelGrid !== 0
  );

  // Copy result out so we send a fresh buffer with the modified pixels.
  const byteLength = width * height * 4;
  const outBuffer = new ArrayBuffer(byteLength);
  new Uint8Array(outBuffer).set(_dataView.subarray(0, byteLength));
  (
    self as unknown as { postMessage(m: unknown, t?: Transferable[]): void }
  ).postMessage({ type: "done", buffer: outBuffer }, [outBuffer]);
};
