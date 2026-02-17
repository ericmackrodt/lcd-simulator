/**
 * WASM loader for the LCD simulator.
 * Pixel buffer lives at WASM byte offset 0.
 * JS writes ImageData there, calls processFrame(), reads the result back.
 */
import wasmUrl from "./main.wasm?url";

// ─── WASM exports shape ────────────────────────────────────────────────────────

interface LCDWasmExports {
  memory: WebAssembly.Memory;
  init(width: number, height: number): number;
  requiredPages(width: number, height: number): number;
  // Argument order must exactly match the AssemblyScript processFrame() signature.
  processFrame(
    width: number,
    height: number,
    monitorType: number,
    horizontalViewAngle: number,
    verticalViewAngle: number,
    colorDepth: number,
    crosstalkStrength: number,
    backlightBleedPercent: number,
    unevenBacklightBleed: number,
    saturation: number,
    backlightKelvin: number,
    enableDither: number,
    enableMatrixOverlay: number,
    enablePixelGrid: number
  ): void;
}

// ─── State ────────────────────────────────────────────────────────────────────

let wasmExports: LCDWasmExports | null = null;
let lastInitWidth = 0;
let lastInitHeight = 0;
// Byte offset in WASM memory where the pixel buffer starts.
// init() returns this value — it's past the static data (Bayer matrix, tint tables).
let pixelBufferOffset = 0;

// ─── Load ─────────────────────────────────────────────────────────────────────

export const wasmReady: Promise<void> = (async () => {
  const res = await fetch(wasmUrl);
  if (!res.ok)
    throw new Error(`Failed to fetch WASM: ${res.status} ${res.statusText}`);

  const buffer = await res.arrayBuffer();

  const magic = new Uint8Array(buffer, 0, 4);
  if (
    magic[0] !== 0x00 ||
    magic[1] !== 0x61 ||
    magic[2] !== 0x73 ||
    magic[3] !== 0x6d
  ) {
    throw new Error(
      `"${wasmUrl}" is not a WASM binary — run asbuild first. ` +
        `Got: ${JSON.stringify(
          String.fromCharCode(...new Uint8Array(buffer, 0, 20))
        )}`
    );
  }

  const { instance } = await WebAssembly.instantiate(buffer, {
    env: {
      abort(_msg: number, _file: number, line: number, col: number): void {
        throw new Error(`WASM abort at ${line}:${col}`);
      },
    },
  });

  wasmExports = instance.exports as unknown as LCDWasmExports;
})();

// ─── Memory management ────────────────────────────────────────────────────────

function ensureMemoryAndInit(width: number, height: number): void {
  const exp = wasmExports!;
  const pagesNeeded = exp.requiredPages(width, height);
  const pagesAllocated = exp.memory.buffer.byteLength >>> 16;
  if (pagesNeeded > pagesAllocated)
    exp.memory.grow(pagesNeeded - pagesAllocated);
  if (width !== lastInitWidth || height !== lastInitHeight) {
    pixelBufferOffset = exp.init(width, height);
    lastInitWidth = width;
    lastInitHeight = height;
  }
}

// Reused view over WASM pixel buffer to avoid per-frame allocations
let wasmView: Uint8Array | null = null;
let wasmViewBytes = 0;

/**
 * Run one LCD frame on a raw pixel buffer (RGBA, width × height × 4 bytes).
 * No-op if WASM hasn't loaded yet. Reuses internal views when dimensions unchanged.
 */
export function processPixels(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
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
): void {
  if (!wasmExports) return;

  const pixelBytes = width * height * 4;
  ensureMemoryAndInit(width, height);

  if (pixelBytes !== wasmViewBytes) {
    wasmView = new Uint8Array(
      wasmExports.memory.buffer,
      pixelBufferOffset,
      pixelBytes
    );
    wasmViewBytes = pixelBytes;
  }
  wasmView!.set(data);

  wasmExports.processFrame(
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
    enableDither ? 1 : 0,
    enableMatrixOverlay ? 1 : 0,
    enablePixelGrid ? 1 : 0
  );

  data.set(wasmView!);
}
