// @ts-nocheck — AssemblyScript dialect; use asc to compile.
/**
 * LCD Simulator — AssemblyScript
 *
 * Single-pass render: signal quantisation, blocking, backlight, tint,
 * and viewing-angle all computed in one pixel loop.
 *
 * Crosstalk requires a separate precompute pass (separable box filter),
 * but uses a sliding-window column-accumulator to keep both sub-passes
 * fully row-sequential (no column-stride cache misses).
 *
 * Memory layout (N = width × height):
 *   [0 … 4096)               Static / Bayer matrix
 *   [4096 … +4N)             RGBA pixel buffer  ← JS reads/writes here
 *   [+4N … +8N)              Signal R  (f32, planar)
 *   [+8N … +12N)             Signal G
 *   [+12N … +16N)            Signal B
 *   [+16N … +20N)            Crosstalk R (precomputed, only when ct>0)
 *   [+20N … +24N)            Crosstalk G
 *   [+24N … +28N)            Crosstalk B
 *   [+28N … +28N+W*4)        Scratch sumR  (sliding-window accumulators)
 *   [+28N+W*4 … +W*8)        Scratch sumG
 *   [+28N+W*8 … +W*12)       Scratch sumB
 *   [+28N+W*12 … +W*16)      h-angle weight per column (f32)
 *   [+28N+W*16 … +W*16+H*4)  v-angle weight per row    (f32)
 */

export const MONITOR_STN_COLOR:    i32 = 0;
export const MONITOR_STN_BLUE:     i32 = 1;
export const MONITOR_MONO_BLUE:    i32 = 2;
export const MONITOR_MONO_GREEN:   i32 = 3;
export const MONITOR_MONO_AMBER:   i32 = 4;
export const MONITOR_MONO_WHITE:   i32 = 5;
export const MONITOR_HANDHELD:     i32 = 6;
export const MONITOR_CSTN:         i32 = 7;
export const MONITOR_EARLY_TFT:    i32 = 8;

export const COLOR_DEPTH_ORIGINAL:   i32 = 256;
export const COLOR_DEPTH_16_COLORS:  i32 = 4;
export const COLOR_DEPTH_256_COLORS: i32 = 8;
export const COLOR_DEPTH_12_BIT:     i32 = 12;
export const COLOR_DEPTH_16_BIT:     i32 = 16;

let frameWidth:  i32 = 0;
let frameHeight: i32 = 0;
let pixelBufferOffset:    i32 = 0;
let signalRByteOffset:    i32 = 0;
let signalGByteOffset:    i32 = 0;
let signalBByteOffset:    i32 = 0;
let crosstalkRByteOffset: i32 = 0;
let crosstalkGByteOffset: i32 = 0;
let crosstalkBByteOffset: i32 = 0;
let scratchSumROffset:    i32 = 0;
let scratchSumGOffset:    i32 = 0;
let scratchSumBOffset:    i32 = 0;
let hAngleOffset:         i32 = 0;
let vAngleOffset:         i32 = 0;

export function init(width: i32, height: i32): i32 {
  frameWidth  = width;
  frameHeight = height;
  const N: i32 = width * height;
  pixelBufferOffset    = 4096;
  signalRByteOffset    = pixelBufferOffset    + N * 4;
  signalGByteOffset    = signalRByteOffset    + N * 4;
  signalBByteOffset    = signalGByteOffset    + N * 4;
  crosstalkRByteOffset = signalBByteOffset    + N * 4;
  crosstalkGByteOffset = crosstalkRByteOffset + N * 4;
  crosstalkBByteOffset = crosstalkGByteOffset + N * 4;
  scratchSumROffset    = crosstalkBByteOffset + N * 4;
  scratchSumGOffset    = scratchSumROffset    + width * 4;
  scratchSumBOffset    = scratchSumGOffset    + width * 4;
  hAngleOffset         = scratchSumBOffset    + width * 4;
  vAngleOffset         = hAngleOffset         + width * 4;
  return pixelBufferOffset;
}

export function requiredPages(width: i32, height: i32): i32 {
  const total: i32 = 4096 + width * height * 28 + width * 16 + height * 4;
  return (total + 65535) >> 16;
}

// ─── Static tables ────────────────────────────────────────────────────────────

// prettier-ignore
const BAYER_DITHER_MATRIX: StaticArray<f32> = [
   0.0/16.0-0.5,  8.0/16.0-0.5,  2.0/16.0-0.5, 10.0/16.0-0.5,
  12.0/16.0-0.5,  4.0/16.0-0.5, 14.0/16.0-0.5,  6.0/16.0-0.5,
   3.0/16.0-0.5, 11.0/16.0-0.5,  1.0/16.0-0.5,  9.0/16.0-0.5,
  15.0/16.0-0.5,  7.0/16.0-0.5, 13.0/16.0-0.5,  5.0/16.0-0.5,
];
// prettier-ignore
const CRYSTAL_TINT_RED:   StaticArray<f32> = [0.96,0.92,0.6,0.5,1.0,1.0,1.0,1.0,0.98];
// prettier-ignore
const CRYSTAL_TINT_GREEN: StaticArray<f32> = [1.06,0.95,0.7,1.0,0.75,1.0,1.04,1.02,1.0];
// prettier-ignore
const CRYSTAL_TINT_BLUE:  StaticArray<f32> = [0.92,1.08,1.0,0.6,0.3,1.0,0.94,0.98,1.02];

// ─── Helpers ─────────────────────────────────────────────────────────────────

@inline function luma(r: f32, g: f32, b: f32): f32 { return r*0.299+g*0.587+b*0.114; }
@inline function isMono(t: i32): bool { return t==2||t==3||t==4||t==5; }
@inline function clampByte(v: f32): u8 { return v<=0.0?0:v>=255.0?255:u8(v); }

// ─── Crosstalk precompute (only pass that can't be merged) ────────────────────
// Separable ±1 box blur of the input pixel buffer, stored in crosstalk planes.
// Both sub-passes are fully row-sequential (no column-stride jumps).

function precomputeCrosstalk(width: i32, height: i32): void {
  // Horizontal pass: ±1 neighbours, row-sequential
  for (let row: i32 = 0; row < height; row++) {
    const rb: i32 = row * width;
    // First pixel: only right neighbour
    let off: i32 = rb * 4;
    if (width > 1) {
      const r1: i32 = (rb + 1) * 4;
      store<f32>(crosstalkRByteOffset + off, load<f32>(signalRByteOffset + r1));
      store<f32>(crosstalkGByteOffset + off, load<f32>(signalGByteOffset + r1));
      store<f32>(crosstalkBByteOffset + off, load<f32>(signalBByteOffset + r1));
    } else {
      store<f32>(crosstalkRByteOffset + off, 0.0);
      store<f32>(crosstalkGByteOffset + off, 0.0);
      store<f32>(crosstalkBByteOffset + off, 0.0);
    }
    // Interior pixels: average of left and right
    for (let col: i32 = 1; col < width - 1; col++) {
      const lOff: i32 = (rb + col - 1) * 4;
      const rOff: i32 = (rb + col + 1) * 4;
      off = (rb + col) * 4;
      store<f32>(crosstalkRByteOffset + off, (load<f32>(signalRByteOffset+lOff) + load<f32>(signalRByteOffset+rOff)) * 0.5);
      store<f32>(crosstalkGByteOffset + off, (load<f32>(signalGByteOffset+lOff) + load<f32>(signalGByteOffset+rOff)) * 0.5);
      store<f32>(crosstalkBByteOffset + off, (load<f32>(signalBByteOffset+lOff) + load<f32>(signalBByteOffset+rOff)) * 0.5);
    }
    // Last pixel: only left neighbour
    if (width > 1) {
      const lOff: i32 = (rb + width - 2) * 4;
      off = (rb + width - 1) * 4;
      store<f32>(crosstalkRByteOffset + off, load<f32>(signalRByteOffset + lOff));
      store<f32>(crosstalkGByteOffset + off, load<f32>(signalGByteOffset + lOff));
      store<f32>(crosstalkBByteOffset + off, load<f32>(signalBByteOffset + lOff));
    }
  }

  // Vertical pass: sliding ±1 row window, row-sequential via column accumulators
  // Seed with row 0 only
  for (let col: i32 = 0; col < width; col++) {
    const off: i32 = col * 4;
    store<f32>(scratchSumROffset + off, load<f32>(signalRByteOffset + off));
    store<f32>(scratchSumGOffset + off, load<f32>(signalGByteOffset + off));
    store<f32>(scratchSumBOffset + off, load<f32>(signalBByteOffset + off));
  }
  if (height > 1) {
    // Also add row 1 to seed
    for (let col: i32 = 0; col < width; col++) {
      const off: i32 = col * 4;
      const r1off: i32 = (width + col) * 4;
      store<f32>(scratchSumROffset + off, load<f32>(scratchSumROffset + off) + load<f32>(signalRByteOffset + r1off));
      store<f32>(scratchSumGOffset + off, load<f32>(scratchSumGOffset + off) + load<f32>(signalGByteOffset + r1off));
      store<f32>(scratchSumBOffset + off, load<f32>(scratchSumBOffset + off) + load<f32>(signalBByteOffset + r1off));
    }
  }
  let windowBot: i32 = height > 1 ? 1 : 0;

  for (let row: i32 = 0; row < height; row++) {
    // Expand window to row+1
    if (row + 1 > windowBot && row + 1 < height) {
      const addBase: i32 = (row + 1) * width;
      for (let col: i32 = 0; col < width; col++) {
        const off: i32 = col * 4;
        const src: i32 = (addBase + col) * 4;
        store<f32>(scratchSumROffset+off, load<f32>(scratchSumROffset+off) + load<f32>(signalRByteOffset+src));
        store<f32>(scratchSumGOffset+off, load<f32>(scratchSumGOffset+off) + load<f32>(signalGByteOffset+src));
        store<f32>(scratchSumBOffset+off, load<f32>(scratchSumBOffset+off) + load<f32>(signalBByteOffset+src));
      }
      windowBot = row + 1;
    }
    // Accumulate v-contribution into crosstalk planes
    const vN: i32 = (windowBot - (row > 0 ? row - 1 : 0) + 1) - 1; // window size minus center
    if (vN > 0) {
      const inv: f32 = 1.0 / f32(vN);
      const rowBase: i32 = row * width;
      for (let col: i32 = 0; col < width; col++) {
        const coff: i32 = (rowBase + col) * 4;
        const soff: i32 = col * 4;
        const cR: f32 = load<f32>(signalRByteOffset + coff);
        const cG: f32 = load<f32>(signalGByteOffset + coff);
        const cB: f32 = load<f32>(signalBByteOffset + coff);
        store<f32>(crosstalkRByteOffset+coff, load<f32>(crosstalkRByteOffset+coff) + (load<f32>(scratchSumROffset+soff)-cR)*inv);
        store<f32>(crosstalkGByteOffset+coff, load<f32>(crosstalkGByteOffset+coff) + (load<f32>(scratchSumGOffset+soff)-cG)*inv);
        store<f32>(crosstalkBByteOffset+coff, load<f32>(crosstalkBByteOffset+coff) + (load<f32>(scratchSumBOffset+soff)-cB)*inv);
      }
    }
    // Drop row-1 from window
    if (row > 0) {
      const dropBase: i32 = (row - 1) * width;
      for (let col: i32 = 0; col < width; col++) {
        const off: i32 = col * 4;
        const src: i32 = (dropBase + col) * 4;
        store<f32>(scratchSumROffset+off, load<f32>(scratchSumROffset+off) - load<f32>(signalRByteOffset+src));
        store<f32>(scratchSumGOffset+off, load<f32>(scratchSumGOffset+off) - load<f32>(signalGByteOffset+src));
        store<f32>(scratchSumBOffset+off, load<f32>(scratchSumBOffset+off) - load<f32>(signalBByteOffset+src));
      }
    }
  }
}

// ─── CCFL colour temperature ──────────────────────────────────────────────────

let ccflR: f32=255.0, ccflG: f32=255.0, ccflB: f32=255.0;

function computeCCFL(k: f32): void {
  const ks: f32=k/100.0;
  ccflR = k<=6600.0?255.0:Mathf.max(0.0,Mathf.min(255.0,329.698727446*Mathf.pow(ks-60.0,-0.1332047592)));
  ccflG = k<=6600.0
    ?Mathf.max(0.0,Mathf.min(255.0,99.4708025861*Mathf.log(ks)-161.1195681661))
    :Mathf.max(0.0,Mathf.min(255.0,288.1221695283*Mathf.pow(ks-60.0,-0.0755148492)));
  ccflB = k>=6600.0?255.0:k<=1900.0?0.0:Mathf.max(0.0,Mathf.min(255.0,138.5177312231*Mathf.log(ks-10.0)-305.0447927307));
}

// ─── Angle weight precompute (O(W+H), negligible) ────────────────────────────

function buildAngleWeights(width: i32, height: i32, hva: f32, vva: f32, isTN: bool): void {
  if (hva != 0.0) {
    const absH: f32=Mathf.abs(hva);
    for (let col: i32=0; col<width; col++) {
      const cn: f32=f32(col)/f32(width);
      const fac: f32=hva<0.0?cn:1.0-cn;
      let w: f32=Mathf.sqrt(fac*absH/(isTN?90.0:100.0))*(isTN?0.95:1.5);
      if (isTN && w>0.95) w=0.95;
      store<f32>(hAngleOffset+col*4, w);
    }
  } else {
    for (let col: i32=0; col<width; col++) store<f32>(hAngleOffset+col*4, 0.0);
  }
  if (vva != 0.0) {
    const absV: f32=Mathf.abs(vva);
    for (let row: i32=0; row<height; row++) {
      const vn: f32=f32(row)/f32(height);
      const fac: f32=vva<0.0?vn:1.0-vn;
      store<f32>(vAngleOffset+row*4, Mathf.sqrt(fac*absV/(isTN?90.0:100.0))*1.5);
    }
  } else {
    for (let row: i32=0; row<height; row++) store<f32>(vAngleOffset+row*4, 0.0);
  }
}

// ─── Main render: single pass over all pixels ─────────────────────────────────
//
// All per-pixel work happens here in one loop:
//   - read RGBA from pixel buffer
//   - quantise (colour depth reduction + dither)
//   - saturation adjust
//   - crystal blocking
//   - crosstalk subtraction (reads precomputed plane)
//   - backlight transmission
//   - matrix/grid overlay
//   - viewing angle
//   - tint
//   - write RGBA back

export function processFrame(
  width: i32, height: i32, monitorType: i32,
  hva: f32, vva: f32, colorDepth: i32, ctStrength: f32,
  bleedPct: f32, unevenBleed: f32, saturation: f32, kelvin: f32,
  enableDither: i32, enableMatrix: i32, enableGrid: i32
): void {
  if (width != frameWidth || height != frameHeight) init(width, height);
  computeCCFL(kelvin);

  const hasAngle: bool = hva != 0.0 || vva != 0.0;
  const isTN:     bool = monitorType == MONITOR_EARLY_TFT;
  const mono:     bool = isMono(monitorType);
  const hasCT:    bool = ctStrength > 0.0 && !isTN;
  const doDither: bool = enableDither != 0;
  const doMatrix: bool = enableMatrix != 0;
  const doGrid:   bool = enableGrid != 0;

  if (hasAngle) buildAngleWeights(width, height, hva, vva, isTN);

  // Colour depth quantisation step size
  const hasCDR: bool = colorDepth != COLOR_DEPTH_ORIGINAL;
  let qStep: f32 = 0.0;
  let dStep: f32 = 0.0;
  if (hasCDR) {
    let levels: f32 = 256.0;
    if      (colorDepth == 4)  levels = 4.0;
    else if (colorDepth == 8)  levels = 8.0;
    else if (colorDepth == 12) levels = 16.0;
    else if (colorDepth == 16) levels = 32.0;
    qStep = 255.0 / (levels - 1.0);
    dStep = qStep;
  }

  const satFactor: f32 = saturation / 100.0;
  const ctS:  f32 = ctStrength / 100.0;
  const eff:  f32 = 1.0 - bleedPct / 100.0;          // crystal efficiency
  const addSc: f32 = 0.15 * ctS;                      // additive crosstalk scale
  const invH: f32 = 1.0 / f32(height);

  const tR: f32 = CRYSTAL_TINT_RED[monitorType];
  const tG: f32 = CRYSTAL_TINT_GREEN[monitorType];
  const tB: f32 = CRYSTAL_TINT_BLUE[monitorType];

  // STN birefringence shift parameters (dark/light pixel colour shift at angle)
  let dkSR: f32=0.0, dkSG: f32=0.0, dkSB: f32=0.0;
  let ltSR: f32=0.0, ltSG: f32=0.0, ltSB: f32=0.0;
  if (monitorType == MONITOR_STN_COLOR) {
    dkSR=-100.0; dkSG=-50.0; dkSB=150.0;
    ltSR=80.0;   ltSG=130.0; ltSB=-80.0;
  } else if (monitorType == MONITOR_STN_BLUE) {
    dkSR=80.0;  dkSG=-50.0; dkSB=130.0;
    ltSR=-70.0; ltSG=-40.0; ltSB=160.0;
  }

  // Build signal planes + run crosstalk precompute (two sub-passes, row-sequential)
  // We need signal planes populated before crosstalk can be computed.
  // These are the only two passes that can't be merged into the main render loop.
  for (let i: i32 = 0; i < width * height; i++) {
    const row: i32 = i / width;
    const col: i32 = i - row * width;
    const rgba: i32 = pixelBufferOffset + i * 4;
    let r: f32 = f32(load<u8>(rgba));
    let g: f32 = f32(load<u8>(rgba + 1));
    let b: f32 = f32(load<u8>(rgba + 2));
    if (hasCDR) {
      if (doDither) {
        const n: f32 = BAYER_DITHER_MATRIX[(row & 3) * 4 + (col & 3)] * dStep;
        r = Mathf.max(0.0, Mathf.min(255.0, r + n));
        g = Mathf.max(0.0, Mathf.min(255.0, g + n));
        b = Mathf.max(0.0, Mathf.min(255.0, b + n));
      }
      r = Mathf.round(r / qStep) * qStep;
      g = Mathf.round(g / qStep) * qStep;
      b = Mathf.round(b / qStep) * qStep;
    }
    if (satFactor != 1.0) {
      const l: f32 = luma(r, g, b);
      r = Mathf.max(0.0, Mathf.min(255.0, l + (r - l) * satFactor));
      g = Mathf.max(0.0, Mathf.min(255.0, l + (g - l) * satFactor));
      b = Mathf.max(0.0, Mathf.min(255.0, l + (b - l) * satFactor));
    }
    if (mono) { const grey: f32 = luma(r, g, b); r = grey; g = grey; b = grey; }
    const off: i32 = i * 4;
    store<f32>(signalRByteOffset + off, r);
    store<f32>(signalGByteOffset + off, g);
    store<f32>(signalBByteOffset + off, b);
  }

  if (hasCT) precomputeCrosstalk(width, height);

  // ── Main render loop: everything else in one pass ─────────────────────────
  for (let row: i32 = 0; row < height; row++) {
    const rowBase: i32 = row * width;
    const falloff: f32 = unevenBleed > 0.0
      ? 1.0 - f32(height - 1 - row) * invH * (unevenBleed / 100.0) : 1.0;

    // Per-row backlight (scaled by falloff)
    let blR: f32 = ccflR * falloff;
    let blG: f32 = ccflG * falloff;
    let blB: f32 = ccflB * falloff;

    // TN vertical angle (per-row, precomputed weight)
    const vw: f32 = hasAngle ? load<f32>(vAngleOffset + row * 4) : 0.0;
    const tnVStr: f32 = vw * 0.95;
    const tnVPt:  f32 = 1.0 - tnVStr;
    const tnVBr:  f32 = 1.0 - vw * 0.7;

    for (let col: i32 = 0; col < width; col++) {
      const idx: i32 = rowBase + col;
      const off: i32 = idx * 4;

      // Read signal
      let sr: f32 = load<f32>(signalRByteOffset + off);
      let sg: f32 = load<f32>(signalGByteOffset + off);
      let sb: f32 = load<f32>(signalBByteOffset + off);

      // Crystal blocking: how much of the backlight is stopped
      let blkR: f32 = (255.0 - sr) / 255.0;
      let blkG: f32 = (255.0 - sg) / 255.0;
      let blkB: f32 = (255.0 - sb) / 255.0;

      // Crosstalk: reduce blocking (makes dark areas less dark = ghosting)
      if (hasCT) {
        const ctR: f32 = load<f32>(crosstalkRByteOffset + off);
        const ctG: f32 = load<f32>(crosstalkGByteOffset + off);
        const ctB: f32 = load<f32>(crosstalkBByteOffset + off);
        const lum: f32 = (ctR + ctG + ctB) / 765.0;
        const crf: f32 = lum * ctS;
        blkR = blkR > crf ? blkR - crf : 0.0;
        blkG = blkG > crf ? blkG - crf : 0.0;
        blkB = blkB > crf ? blkB - crf : 0.0;
      }

      // Backlight modulated by matrix/grid overlay
      let curBlR: f32 = blR;
      let curBlG: f32 = blG;
      let curBlB: f32 = blB;
      if (doMatrix && ((col & 3) == 0 || (row & 3) == 0)) {
        curBlR *= 0.88; curBlG *= 0.88; curBlB *= 0.88;
      }
      if (doGrid && ((col & 1) == 0 || (row & 1) == 0)) {
        curBlR *= 0.85; curBlG *= 0.85; curBlB *= 0.85;
      }

      // Backlight transmission through crystal
      let oR: f32 = curBlR * (1.0 - blkR * eff);
      let oG: f32 = curBlG * (1.0 - blkG * eff);
      let oB: f32 = curBlB * (1.0 - blkB * eff);

      // Viewing angle effects
      if (hasAngle) {
        const hw: f32 = load<f32>(hAngleOffset + col * 4);

        if (isTN) {
          // TN: horizontal darkening + vertical inversion
          if (hw > 0.0) { oR *= 1.0 - hw; oG *= 1.0 - hw; oB *= 1.0 - hw; }
          if (tnVStr > 0.0) {
            oR = ((255.0 - oR) * tnVStr + oR * tnVPt) * tnVBr;
            oG = ((255.0 - oG) * tnVStr + oG * tnVPt) * tnVBr;
            oB = ((255.0 - oB) * tnVStr + oB * tnVPt) * tnVBr;
          }
        } else {
          // Passive matrix: colour shift + brightness loss
          const ae: f32 = hw > vw ? hw : vw;
          if (ae > 0.0) {
            if (mono) {
              // Monochrome: contrast loss
              const invAmt: f32 = ae * 0.3; const bl: f32 = 1.0 - ae * 0.4;
              oR = (oR + invAmt * (128.0 - oR)) * bl;
              oG = (oG + invAmt * (128.0 - oG)) * bl;
              oB = (oB + invAmt * (128.0 - oB)) * bl;
            } else if (monitorType == MONITOR_HANDHELD || monitorType == MONITOR_CSTN) {
              // CSTN: yellowish shift
              oR = Mathf.max(0.0, Mathf.min(255.0, oR + ae * 70.0));
              oG = Mathf.max(0.0, Mathf.min(255.0, oG + ae * 60.0));
              oB = Mathf.max(0.0, Mathf.min(255.0, oB - ae * 45.0));
              const bl: f32 = 1.0 - ae * 0.5; oR *= bl; oG *= bl; oB *= bl;
            } else {
              // STN: birefringence colour shift (dark vs light pixels differ)
              const bright: f32 = (sr + sg + sb) / 3.0;
              const dark: bool = bright < 128.0;
              oR = Mathf.max(0.0, Mathf.min(255.0, oR + ae * (dark ? dkSR : ltSR)));
              oG = Mathf.max(0.0, Mathf.min(255.0, oG + ae * (dark ? dkSG : ltSG)));
              oB = Mathf.max(0.0, Mathf.min(255.0, oB + ae * (dark ? dkSB : ltSB)));
              const bl: f32 = 1.0 - ae * 0.5; oR *= bl; oG *= bl; oB *= bl;
            }
          }
        }
      }

      // Additive crosstalk bleed (makes adjacent colours bleed into each other)
      if (hasCT && (monitorType == MONITOR_STN_COLOR || monitorType == MONITOR_STN_BLUE ||
                    monitorType == MONITOR_HANDHELD   || monitorType == MONITOR_CSTN)) {
        const ctR: f32 = load<f32>(crosstalkRByteOffset + off);
        const ctG: f32 = load<f32>(crosstalkGByteOffset + off);
        const ctB: f32 = load<f32>(crosstalkBByteOffset + off);
        oR += ctR * addSc; oG += ctG * addSc; oB += ctB * addSc;
      }

      // Tint + write
      const base: i32 = pixelBufferOffset + off;
      store<u8>(base,     clampByte(oR * tR));
      store<u8>(base + 1, clampByte(oG * tG));
      store<u8>(base + 2, clampByte(oB * tB));
      // alpha unchanged (already 255 from JS side)
    }
  }
}