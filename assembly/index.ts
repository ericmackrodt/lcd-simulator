/**
 * LCD Simulator — AssemblyScript  (SIMD + planar signal array edition)
 *
 * Memory layout:
 *   [0 … 4096)       Static data
 *   [4096 … +4N)     RGBA pixel buffer
 *   [+4N … +8N)      Signal R plane  (f32, planar)
 *   [+8N … +12N)     Signal G plane
 *   [+12N … +16N)    Signal B plane
 *   [+16N … +20N)    Crosstalk R plane  (precomputed f32)
 *   [+20N … +24N)    Crosstalk G plane
 *   [+24N … +28N)    Crosstalk B plane
 *   N = frameWidth × frameHeight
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
let pixelBufferOffset:   i32 = 0;
let signalRByteOffset:   i32 = 0;
let signalGByteOffset:   i32 = 0;
let signalBByteOffset:   i32 = 0;
let crosstalkRByteOffset: i32 = 0;
let crosstalkGByteOffset: i32 = 0;
let crosstalkBByteOffset: i32 = 0;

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
  return pixelBufferOffset;
}

export function requiredPages(width: i32, height: i32): i32 {
  return (4096 + width * height * 28 + 65535) >> 16;
}

// prettier-ignore
const BAYER_DITHER_MATRIX: StaticArray<f32> = [
   0.0/16.0-0.5,  8.0/16.0-0.5,  2.0/16.0-0.5, 10.0/16.0-0.5,
  12.0/16.0-0.5,  4.0/16.0-0.5, 14.0/16.0-0.5,  6.0/16.0-0.5,
   3.0/16.0-0.5, 11.0/16.0-0.5,  1.0/16.0-0.5,  9.0/16.0-0.5,
  15.0/16.0-0.5,  7.0/16.0-0.5, 13.0/16.0-0.5,  5.0/16.0-0.5,
];

// prettier-ignore
const CRYSTAL_TINT_RED: StaticArray<f32> = [
  0.96, 0.92, 0.6, 0.5,  1.0,  1.0,  1.0,  1.0,  0.98
];
// prettier-ignore
const CRYSTAL_TINT_GREEN: StaticArray<f32> = [
  1.06, 0.95, 0.7, 1.0,  0.75, 1.0,  1.04, 1.02, 1.0
];
// prettier-ignore
const CRYSTAL_TINT_BLUE: StaticArray<f32> = [
  0.92, 1.08, 1.0, 0.6,  0.3,  1.0,  0.94, 0.98, 1.02
];

@inline
function bayerThreshold(row: i32, col: i32): f32 {
  return BAYER_DITHER_MATRIX[(row & 3) * 4 + (col & 3)];
}
@inline
function luma(r: f32, g: f32, b: f32): f32 {
  return r * 0.299 + g * 0.587 + b * 0.114;
}
@inline
function isMonochrome(t: i32): bool {
  return t == MONITOR_MONO_BLUE || t == MONITOR_MONO_GREEN
      || t == MONITOR_MONO_AMBER || t == MONITOR_MONO_WHITE;
}
@inline
function clampByte(v: f32): u8 {
  if (v <= 0.0) return 0;
  if (v >= 255.0) return 255;
  return u8(v);
}

// ─── Pass 1: Build planar signal array ───────────────────────────────────────

function buildSignalArray(
  width: i32, height: i32,
  monitorType: i32, colorDepth: i32,
  satFactor: f32, enableDither: bool
): void {
  const isMono: bool = isMonochrome(monitorType);
  const hasCDR: bool = colorDepth != COLOR_DEPTH_ORIGINAL;
  let qStep: f32 = 0.0;
  let dStep: f32 = 0.0;
  if (hasCDR) {
    let qLevels: f32 = 256.0;
    if      (colorDepth == COLOR_DEPTH_16_COLORS)  qLevels = 4.0;
    else if (colorDepth == COLOR_DEPTH_256_COLORS) qLevels = 8.0;
    else if (colorDepth == COLOR_DEPTH_12_BIT)     qLevels = 16.0;
    else if (colorDepth == COLOR_DEPTH_16_BIT)     qLevels = 32.0;
    qStep = 255.0 / (qLevels - 1.0);
    dStep = qStep;
  }

  const N: i32 = width * height;
  for (let i: i32 = 0; i < N; i++) {
    const row: i32 = i / width;
    const col: i32 = i - row * width;
    const rgba: i32 = pixelBufferOffset + i * 4;

    let r: f32 = f32(load<u8>(rgba));
    let g: f32 = f32(load<u8>(rgba + 1));
    let b: f32 = f32(load<u8>(rgba + 2));

    if (hasCDR) {
      if (enableDither) {
        const n: f32 = bayerThreshold(row, col) * dStep;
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
    if (isMono) {
      const grey: f32 = luma(r, g, b);
      r = grey; g = grey; b = grey;
    }

    const off: i32 = i * 4;
    store<f32>(signalRByteOffset + off, r);
    store<f32>(signalGByteOffset + off, g);
    store<f32>(signalBByteOffset + off, b);
  }
}

// ─── Pass 1.5: Precompute crosstalk planes  O(14N) ───────────────────────────
// Stores (h_avg + v_avg) per pixel per channel into crosstalk planes.
// Additive use: ctValue * 0.15 * (strength/100)
// Subtractive:  luma(ct) / 255 * (strength/100)

function precomputeCrosstalkArray(width: i32, height: i32): void {
  // Horizontal pass
  for (let row: i32 = 0; row < height; row++) {
    const rowBase: i32 = row * width;
    for (let col: i32 = 0; col < width; col++) {
      let hR: f32 = 0.0, hG: f32 = 0.0, hB: f32 = 0.0;
      let hCount: i32 = 0;
      for (let d: i32 = -3; d <= 3; d++) {
        if (d == 0) continue;
        const nc: i32 = col + d;
        if (nc >= 0 && nc < width) {
          const noff: i32 = (rowBase + nc) * 4;
          hR += load<f32>(signalRByteOffset + noff);
          hG += load<f32>(signalGByteOffset + noff);
          hB += load<f32>(signalBByteOffset + noff);
          hCount++;
        }
      }
      const pixOff: i32 = (rowBase + col) * 4;
      if (hCount > 0) {
        const inv: f32 = 1.0 / f32(hCount);
        store<f32>(crosstalkRByteOffset + pixOff, hR * inv);
        store<f32>(crosstalkGByteOffset + pixOff, hG * inv);
        store<f32>(crosstalkBByteOffset + pixOff, hB * inv);
      } else {
        store<f32>(crosstalkRByteOffset + pixOff, 0.0);
        store<f32>(crosstalkGByteOffset + pixOff, 0.0);
        store<f32>(crosstalkBByteOffset + pixOff, 0.0);
      }
    }
  }
  // Vertical pass — accumulate v_avg onto existing h_avg
  for (let row: i32 = 0; row < height; row++) {
    const rowBase: i32 = row * width;
    for (let col: i32 = 0; col < width; col++) {
      let vR: f32 = 0.0, vG: f32 = 0.0, vB: f32 = 0.0;
      let vCount: i32 = 0;
      for (let d: i32 = -3; d <= 3; d++) {
        if (d == 0) continue;
        const nr: i32 = row + d;
        if (nr >= 0 && nr < height) {
          const noff: i32 = (nr * width + col) * 4;
          vR += load<f32>(signalRByteOffset + noff);
          vG += load<f32>(signalGByteOffset + noff);
          vB += load<f32>(signalBByteOffset + noff);
          vCount++;
        }
      }
      if (vCount > 0) {
        const inv: f32 = 1.0 / f32(vCount);
        const pixOff: i32 = (rowBase + col) * 4;
        store<f32>(crosstalkRByteOffset + pixOff, load<f32>(crosstalkRByteOffset + pixOff) + vR * inv);
        store<f32>(crosstalkGByteOffset + pixOff, load<f32>(crosstalkGByteOffset + pixOff) + vG * inv);
        store<f32>(crosstalkBByteOffset + pixOff, load<f32>(crosstalkBByteOffset + pixOff) + vB * inv);
      }
    }
  }
}

// ─── CCFL colour temperature ──────────────────────────────────────────────────

let ccflR: f32 = 255.0;
let ccflG: f32 = 255.0;
let ccflB: f32 = 255.0;

function computeCCFL(kelvin: f32): void {
  const ks: f32 = kelvin / 100.0;
  ccflR = kelvin <= 6600.0 ? 255.0 :
    Mathf.max(0.0, Mathf.min(255.0, 329.698727446 * Mathf.pow(ks - 60.0, -0.1332047592)));
  ccflG = kelvin <= 6600.0
    ? Mathf.max(0.0, Mathf.min(255.0, 99.4708025861 * Mathf.log(ks) - 161.1195681661))
    : Mathf.max(0.0, Mathf.min(255.0, 288.1221695283 * Mathf.pow(ks - 60.0, -0.0755148492)));
  ccflB = kelvin >= 6600.0 ? 255.0 : kelvin <= 1900.0 ? 0.0 :
    Mathf.max(0.0, Mathf.min(255.0, 138.5177312231 * Mathf.log(ks - 10.0) - 305.0447927307));
}

// ─── Scalar render helpers ────────────────────────────────────────────────────

// Backlight scalar helper — writes into _blR/_blG/_blB globals
let _blR: f32 = 0.0;
let _blG: f32 = 0.0;
let _blB: f32 = 0.0;

@inline
function computeBacklightVecs(
  blR: f32, blG: f32, blB: f32,
  enableMatrix: bool, enableGrid: bool,
  col: i32, row: i32
): void {
  _blR = blR; _blG = blG; _blB = blB;
  if (enableMatrix && ((col & 3) == 0 || (row & 3) == 0)) {
    _blR *= 0.88; _blG *= 0.88; _blB *= 0.88;
  }
  if (enableGrid && ((col & 1) == 0 || (row & 1) == 0)) {
    _blR *= 0.85; _blG *= 0.85; _blB *= 0.85;
  }
}


@inline
function transmitS(bl: f32, blocking: f32, crystEff: f32): f32 {
  return bl * (1.0 - blocking * crystEff);
}

@inline
function subtractXTS(
  blocking: f32, ctR: f32, ctG: f32, ctB: f32, ctScale: f32
): f32 {
  const lum: f32 = (ctR + ctG + ctB) / f32(765.0);
  const crf: f32 = lum * ctScale;
  return blocking > crf ? blocking - crf : 0.0;
}

@inline
function writePixel(oR: f32, oG: f32, oB: f32, pixelIdx: i32): void {
  const base: i32 = pixelBufferOffset + pixelIdx * 4;
  store<u8>(base,     clampByte(oR));
  store<u8>(base + 1, clampByte(oG));
  store<u8>(base + 2, clampByte(oB));
}

// Passive-matrix viewing angle effect — scalar
@inline
function passiveAngleScalar(
  hva: f32, vva: f32, col: i32, row: i32, width: i32, height: i32
): f32 {
  let combined: f32 = 0.0;
  if (hva != 0.0) {
    const colNorm: f32 = f32(col) / f32(width);
    const fac: f32 = hva < 0.0 ? colNorm : 1.0 - colNorm;
    const h: f32 = Mathf.sqrt(fac * Mathf.abs(hva) / 100.0) * 1.5;
    combined = h;
  }
  if (vva != 0.0) {
    const vNorm: f32 = f32(row) / f32(height);
    const aInt: f32 = Mathf.abs(vva) / 100.0;
    const linV: f32 = vva < 0.0 ? vNorm * aInt : (1.0 - vNorm) * aInt;
    const v: f32 = Mathf.sqrt(linV) * 1.5;
    if (v > combined) combined = v;
  }
  return combined;
}

@inline
function tnHorizDarkenScalar(hva: f32, col: i32, width: i32): f32 {
  if (hva == 0.0) return 0.0;
  const colNorm: f32 = f32(col) / f32(width);
  const fac: f32 = hva < 0.0 ? colNorm : 1.0 - colNorm;
  const raw: f32 = Mathf.sqrt(fac * Mathf.abs(hva) / 90.0);
  return raw < 1.0 ? raw : 1.0;
}


@inline
function tnVertInvert(vva: f32, row: i32, height: i32): f32 {
  if (vva == 0.0) return 0.0;
  const vNorm: f32 = f32(row) / f32(height);
  const linV:  f32 = vva < 0.0 ? vNorm * (Mathf.abs(vva) / 90.0) : (1.0 - vNorm) * (Mathf.abs(vva) / 90.0);
  return Mathf.sqrt(linV) * 1.5;
}

// ─── Render: Early TFT ───────────────────────────────────────────────────────

function renderTFT(
  width: i32, height: i32, hva: f32, vva: f32,
  bleedPct: f32, unevenBleed: f32,
  blR: f32, blG: f32, blB: f32,
  tR: f32, tG: f32, tB: f32,
  enableMatrix: bool, enableGrid: bool
): void {
  const crystEff: f32 = 1.0 - bleedPct / 100.0;
  const invH: f32 = 1.0 / f32(height);

  for (let row: i32 = 0; row < height; row++) {
    const rowBase: i32 = row * width;
    const falloff: f32 = unevenBleed > 0.0
      ? 1.0 - f32(height - 1 - row) * invH * (unevenBleed / 100.0) : 1.0;

    const vInv: f32 = tnVertInvert(vva, row, height);
    const vStr: f32 = vInv * 0.95;
    const vPt:  f32 = 1.0 - vStr;
    const vBr:  f32 = 1.0 - vInv * 0.7;

    for (let col: i32 = 0; col < width; col++) {
      const idx: i32 = rowBase + col;
      const off: i32 = idx * 4;
      const sr: f32 = load<f32>(signalRByteOffset + off);
      const sg: f32 = load<f32>(signalGByteOffset + off);
      const sb: f32 = load<f32>(signalBByteOffset + off);

      const bR = blR * falloff; const bG = blG * falloff; const bB = blB * falloff;
      computeBacklightVecs(bR, bG, bB, enableMatrix, enableGrid, col, row);

      let oR = transmitS(_blR, (255.0 - sr) / 255.0, crystEff);
      let oG = transmitS(_blG, (255.0 - sg) / 255.0, crystEff);
      let oB = transmitS(_blB, (255.0 - sb) / 255.0, crystEff);

      if (hva != 0.0) {
        const hd: f32 = tnHorizDarkenScalar(hva, col, width) * 0.95;
        oR *= 1.0 - hd; oG *= 1.0 - hd; oB *= 1.0 - hd;
      }
      if (vInv > 0.0) {
        oR = ((255.0 - oR) * vStr + oR * vPt) * vBr;
        oG = ((255.0 - oG) * vStr + oG * vPt) * vBr;
        oB = ((255.0 - oB) * vStr + oB * vPt) * vBr;
      }
      writePixel(oR * tR, oG * tG, oB * tB, idx);
    }
  }
}

// ─── Render: STN Color / STN Blue ────────────────────────────────────────────

function renderSTN(
  width: i32, height: i32, hva: f32, vva: f32,
  bleedPct: f32, unevenBleed: f32, ctStrength: f32,
  blR: f32, blG: f32, blB: f32,
  tR: f32, tG: f32, tB: f32,
  enableMatrix: bool, enableGrid: bool,
  darkSR: f32, darkSG: f32, darkSB: f32,
  lightSR: f32, lightSG: f32, lightSB: f32
): void {
  const crystEff: f32 = 1.0 - bleedPct / 100.0;
  const ctS: f32 = ctStrength / 100.0;
  const addSc: f32 = 0.15 * ctS;
  const invH: f32 = 1.0 / f32(height);

  for (let row: i32 = 0; row < height; row++) {
    const rowBase: i32 = row * width;
    const falloff: f32 = unevenBleed > 0.0
      ? 1.0 - f32(height - 1 - row) * invH * (unevenBleed / 100.0) : 1.0;

    for (let col: i32 = 0; col < width; col++) {
      const idx: i32 = rowBase + col;
      const off: i32 = idx * 4;
      const sr: f32 = load<f32>(signalRByteOffset + off);
      const sg: f32 = load<f32>(signalGByteOffset + off);
      const sb: f32 = load<f32>(signalBByteOffset + off);

      let ctR: f32 = 0.0, ctG: f32 = 0.0, ctB: f32 = 0.0;
      if (ctStrength > 0.0) {
        ctR = load<f32>(crosstalkRByteOffset + off);
        ctG = load<f32>(crosstalkGByteOffset + off);
        ctB = load<f32>(crosstalkBByteOffset + off);
      }

      let blkR = subtractXTS((255.0 - sr) / 255.0, ctR, ctG, ctB, ctS);
      let blkG = subtractXTS((255.0 - sg) / 255.0, ctR, ctG, ctB, ctS);
      let blkB = subtractXTS((255.0 - sb) / 255.0, ctR, ctG, ctB, ctS);

      const bR = blR * falloff; const bG = blG * falloff; const bB = blB * falloff;
      computeBacklightVecs(bR, bG, bB, enableMatrix, enableGrid, col, row);
      let oR = transmitS(_blR, blkR, crystEff);
      let oG = transmitS(_blG, blkG, crystEff);
      let oB = transmitS(_blB, blkB, crystEff);

      if (hva != 0.0 || vva != 0.0) {
        const ae: f32 = passiveAngleScalar(hva, vva, col, row, width, height);
        if (ae > 0.0) {
          const bright: f32 = (sr + sg + sb) / 3.0;
          const isDark: bool = bright < 128.0;
          oR = Mathf.max(0.0, Mathf.min(255.0, oR + ae * (isDark ? darkSR : lightSR)));
          oG = Mathf.max(0.0, Mathf.min(255.0, oG + ae * (isDark ? darkSG : lightSG)));
          oB = Mathf.max(0.0, Mathf.min(255.0, oB + ae * (isDark ? darkSB : lightSB)));
          const bl: f32 = 1.0 - ae * 0.5;
          oR *= bl; oG *= bl; oB *= bl;
        }
      }
      if (ctStrength > 0.0) {
        oR += ctR * addSc; oG += ctG * addSc; oB += ctB * addSc;
      }
      writePixel(oR * tR, oG * tG, oB * tB, idx);
    }
  }
}

// ─── Render: Monochrome passive-matrix ───────────────────────────────────────

function renderMonochrome(
  width: i32, height: i32, hva: f32, vva: f32,
  bleedPct: f32, unevenBleed: f32, ctStrength: f32,
  blR: f32, blG: f32, blB: f32,
  tR: f32, tG: f32, tB: f32,
  enableMatrix: bool, enableGrid: bool
): void {
  const crystEff: f32 = 1.0 - bleedPct / 100.0;
  const ctS: f32 = ctStrength / 100.0;
  const invH: f32 = 1.0 / f32(height);

  for (let row: i32 = 0; row < height; row++) {
    const rowBase: i32 = row * width;
    const falloff: f32 = unevenBleed > 0.0
      ? 1.0 - f32(height - 1 - row) * invH * (unevenBleed / 100.0) : 1.0;

    for (let col: i32 = 0; col < width; col++) {
      const idx: i32 = rowBase + col;
      const off: i32 = idx * 4;
      const sr: f32 = load<f32>(signalRByteOffset + off);

      let blk: f32 = (255.0 - sr) / 255.0;
      if (ctStrength > 0.0) {
        const ctR: f32 = load<f32>(crosstalkRByteOffset + off);
        const ctG: f32 = load<f32>(crosstalkGByteOffset + off);
        const ctB: f32 = load<f32>(crosstalkBByteOffset + off);
        blk = subtractXTS(blk, ctR, ctG, ctB, ctS);
      }

      const bR = blR * falloff; const bG = blG * falloff; const bB = blB * falloff;
      computeBacklightVecs(bR, bG, bB, enableMatrix, enableGrid, col, row);
      let oR = transmitS(_blR, blk, crystEff);
      let oG = transmitS(_blG, blk, crystEff);
      let oB = transmitS(_blB, blk, crystEff);

      if (hva != 0.0 || vva != 0.0) {
        const ae: f32 = passiveAngleScalar(hva, vva, col, row, width, height);
        if (ae > 0.0) {
          const invAmt: f32 = ae * 0.3;
          const brightLoss: f32 = 1.0 - ae * 0.4;
          oR = (oR + invAmt * (128.0 - oR)) * brightLoss;
          oG = (oG + invAmt * (128.0 - oG)) * brightLoss;
          oB = (oB + invAmt * (128.0 - oB)) * brightLoss;
        }
      }
      writePixel(oR * tR, oG * tG, oB * tB, idx);
    }
  }
}

// ─── Render: CSTN / Handheld ─────────────────────────────────────────────────

function renderCSTNHandheld(
  width: i32, height: i32, hva: f32, vva: f32,
  bleedPct: f32, unevenBleed: f32, ctStrength: f32,
  blR: f32, blG: f32, blB: f32,
  tR: f32, tG: f32, tB: f32,
  enableMatrix: bool, enableGrid: bool
): void {
  const crystEff: f32 = 1.0 - bleedPct / 100.0;
  const ctS: f32 = ctStrength / 100.0;
  const addSc: f32 = 0.15 * ctS;
  const invH: f32 = 1.0 / f32(height);

  for (let row: i32 = 0; row < height; row++) {
    const rowBase: i32 = row * width;
    const falloff: f32 = unevenBleed > 0.0
      ? 1.0 - f32(height - 1 - row) * invH * (unevenBleed / 100.0) : 1.0;

    for (let col: i32 = 0; col < width; col++) {
      const idx: i32 = rowBase + col;
      const off: i32 = idx * 4;
      const sr: f32 = load<f32>(signalRByteOffset + off);
      const sg: f32 = load<f32>(signalGByteOffset + off);
      const sb: f32 = load<f32>(signalBByteOffset + off);

      let ctR: f32 = 0.0, ctG: f32 = 0.0, ctB: f32 = 0.0;
      if (ctStrength > 0.0) {
        ctR = load<f32>(crosstalkRByteOffset + off);
        ctG = load<f32>(crosstalkGByteOffset + off);
        ctB = load<f32>(crosstalkBByteOffset + off);
      }

      let blkR = subtractXTS((255.0 - sr) / 255.0, ctR, ctG, ctB, ctS);
      let blkG = subtractXTS((255.0 - sg) / 255.0, ctR, ctG, ctB, ctS);
      let blkB = subtractXTS((255.0 - sb) / 255.0, ctR, ctG, ctB, ctS);

      const bR = blR * falloff; const bG = blG * falloff; const bB = blB * falloff;
      computeBacklightVecs(bR, bG, bB, enableMatrix, enableGrid, col, row);
      let oR = transmitS(_blR, blkR, crystEff);
      let oG = transmitS(_blG, blkG, crystEff);
      let oB = transmitS(_blB, blkB, crystEff);

      if (hva != 0.0 || vva != 0.0) {
        const ae: f32 = passiveAngleScalar(hva, vva, col, row, width, height);
        if (ae > 0.0) {
          oR = Mathf.max(0.0, Mathf.min(255.0, oR + ae * 70.0));
          oG = Mathf.max(0.0, Mathf.min(255.0, oG + ae * 60.0));
          oB = Mathf.max(0.0, Mathf.min(255.0, oB - ae * 45.0));
          const bl: f32 = 1.0 - ae * 0.5;
          oR *= bl; oG *= bl; oB *= bl;
        }
      }
      if (ctStrength > 0.0) {
        oR += ctR * addSc; oG += ctG * addSc; oB += ctB * addSc;
      }
      writePixel(oR * tR, oG * tG, oB * tB, idx);
    }
  }
}

// ─── Dispatcher ──────────────────────────────────────────────────────────────

export function processFrame(
  width: i32, height: i32,
  monitorType: i32,
  hva: f32, vva: f32,
  colorDepth: i32, ctStrength: f32,
  bleedPct: f32, unevenBleed: f32,
  saturation: f32, kelvin: f32,
  enableDither: i32, enableMatrix: i32, enableGrid: i32
): void {
  if (width != frameWidth || height != frameHeight) init(width, height);

  computeCCFL(kelvin);
  buildSignalArray(width, height, monitorType, colorDepth, saturation / 100.0, enableDither != 0);

  if (monitorType != MONITOR_EARLY_TFT && ctStrength > 0.0) {
    precomputeCrosstalkArray(width, height);
  }

  const tR: f32 = CRYSTAL_TINT_RED[monitorType];
  const tG: f32 = CRYSTAL_TINT_GREEN[monitorType];
  const tB: f32 = CRYSTAL_TINT_BLUE[monitorType];

  if (monitorType == MONITOR_EARLY_TFT) {
    renderTFT(width, height, hva, vva, bleedPct, unevenBleed,
      ccflR, ccflG, ccflB, tR, tG, tB, enableMatrix != 0, enableGrid != 0);
  } else if (monitorType == MONITOR_STN_COLOR) {
    renderSTN(width, height, hva, vva, bleedPct, unevenBleed, ctStrength,
      ccflR, ccflG, ccflB, tR, tG, tB, enableMatrix != 0, enableGrid != 0,
      -100.0, -50.0, 150.0,  80.0, 130.0, -80.0);
  } else if (monitorType == MONITOR_STN_BLUE) {
    renderSTN(width, height, hva, vva, bleedPct, unevenBleed, ctStrength,
      ccflR, ccflG, ccflB, tR, tG, tB, enableMatrix != 0, enableGrid != 0,
       80.0, -50.0, 130.0, -70.0, -40.0, 160.0);
  } else if (isMonochrome(monitorType)) {
    renderMonochrome(width, height, hva, vva, bleedPct, unevenBleed, ctStrength,
      ccflR, ccflG, ccflB, tR, tG, tB, enableMatrix != 0, enableGrid != 0);
  } else {
    renderCSTNHandheld(width, height, hva, vva, bleedPct, unevenBleed, ctStrength,
      ccflR, ccflG, ccflB, tR, tG, tB, enableMatrix != 0, enableGrid != 0);
  }
}