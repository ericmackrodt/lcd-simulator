export enum MonitorType {
  STN_COLOR = "stn-color",
  STN_BLUE = "stn-blue",
  MONOCHROME_BLUE = "monochrome-blue",
  MONOCHROME_GREEN = "monochrome-green",
  MONOCHROME_AMBER = "monochrome-amber",
  MONOCHROME_WHITE = "monochrome-white",
  HANDHELD = "handheld",
  CSTN = "cstn",
  EARLY_TFT = "early-tft",
}

type ScalingMode = "centered" | "stretched" | "aspect";

export enum ColorDepth {
  ORIGINAL = 256,
  COLORS_16 = 4,
  COLOR_256 = 8,
  BITS_12 = 12,
  BITS_16 = 16,
}

type RGB = { r: number; g: number; b: number };

type CrystalFunction = (
  pixel: RGB,
  horizontalViewAngle: number,
  verticalViewAngle: number,
  col: number,
  row: number,
  width: number,
  height: number,
  backlightColor: RGB,
  backlightBleed: number,
  unevenBleedIntensity: number,
  signal: RGB,
  signalArray: RGB[],
  crosstalk: number
) => RGB;

type MonitorTypeConfig = {
  name: string;
  crystalTint: RGB;
  signal: (pixelColor: RGB) => RGB;
  crystal: CrystalFunction;
};

// Apply monochrome conversion FIRST (signal is monochrome in real mono LCDs)
// Mutates signal in place to avoid allocation
function makeSignalPixelMonochrome(signal: RGB): RGB {
  const gray = signal.r * 0.299 + signal.g * 0.587 + signal.b * 0.114;
  signal.r = gray;
  signal.g = gray;
  signal.b = gray;
  return signal;
}

function getSignalColor(data: Uint8ClampedArray, idx: number): RGB {
  return {
    r: data[idx],
    g: data[idx + 1],
    b: data[idx + 2],
  };
}

// 4x4 Bayer ordered dither matrix (pre-computed, normalized to -0.5..+0.5)
// prettier-ignore
const BAYER_MATRIX_4X4 = [
  [ 0/16 - 0.5,  8/16 - 0.5,  2/16 - 0.5, 10/16 - 0.5],
  [12/16 - 0.5,  4/16 - 0.5, 14/16 - 0.5,  6/16 - 0.5],
  [ 3/16 - 0.5, 11/16 - 0.5,  1/16 - 0.5,  9/16 - 0.5],
  [15/16 - 0.5,  7/16 - 0.5, 13/16 - 0.5,  5/16 - 0.5],
];

// Apply color depth reduction to the signal
function applySignalColorDepth(
  signal: RGB,
  colorDepth: ColorDepth,
  enableDither: boolean,
  row: number,
  col: number
): RGB {
  if (colorDepth === ColorDepth.ORIGINAL) {
    return signal;
  }

  let levels;
  switch (colorDepth) {
    case ColorDepth.COLORS_16:
      levels = 4;
      break;
    case ColorDepth.COLOR_256:
      levels = 8;
      break;
    case ColorDepth.BITS_12:
      levels = 16;
      break;
    case ColorDepth.BITS_16:
      levels = 32;
      break;
    default:
      levels = 256;
  }

  // Apply dithering BEFORE quantizing (if enabled)
  let workingSignal = signal;
  if (enableDither) {
    const threshold = BAYER_MATRIX_4X4[row & 3][col & 3]; // Bitwise mod 4
    const ditherAmount = 255 / (levels - 1); // Scale to quantization step size
    const noise = threshold * ditherAmount;
    workingSignal = {
      r: Math.max(0, Math.min(255, signal.r + noise)),
      g: Math.max(0, Math.min(255, signal.g + noise)),
      b: Math.max(0, Math.min(255, signal.b + noise)),
    };
  }

  // NOW quantize to limited color depth
  const step = 255 / (levels - 1);
  return {
    r: Math.round(workingSignal.r / step) * step,
    g: Math.round(workingSignal.g / step) * step,
    b: Math.round(workingSignal.b / step) * step,
  };
}

// Reusable output object for sampleCrosstalk - avoids allocation per call
const _crosstalkOut: RGB = { r: 0, g: 0, b: 0 };

// Crosstalk: In passive-matrix displays, activating one pixel affects nearby pixels
// in the same row/column because they share electrodes. This was a serious problem
// in STN displays but is minimal in active-matrix TFT displays.
// Helper function to sample signal crosstalk at a pixel position
// Crosstalk is ELECTRICAL - neighboring pixel signals bleed through passive matrix electrodes
// This causes the crystal to respond to the wrong signal, reducing contrast
// WARNING: Returns a shared object - read values before calling again
function sampleCrosstalk(
  signals: RGB[],
  width: number,
  height: number,
  col: number,
  row: number,
  strength: number
): RGB {
  if (strength === 0) {
    _crosstalkOut.r = 0;
    _crosstalkOut.g = 0;
    _crosstalkOut.b = 0;
    return _crosstalkOut;
  }

  const bleedAmount = 0.15 * (strength / 100); // Max 15% signal bleed at 100%
  let hR = 0,
    hG = 0,
    hB = 0,
    hCount = 0;
  let vR = 0,
    vG = 0,
    vB = 0,
    vCount = 0;

  // Horizontal crosstalk (same row, ±3 pixels)
  const rowBase = row * width;
  for (let offset = -3; offset <= 3; offset++) {
    if (offset === 0) continue;
    const sampleCol = col + offset;
    if (sampleCol >= 0 && sampleCol < width) {
      const sample = signals[rowBase + sampleCol];
      hR += sample.r;
      hG += sample.g;
      hB += sample.b;
      hCount++;
    }
  }

  // Vertical crosstalk (same column, ±3 pixels)
  for (let offset = -3; offset <= 3; offset++) {
    if (offset === 0) continue;
    const sampleRow = row + offset;
    if (sampleRow >= 0 && sampleRow < height) {
      const sample = signals[sampleRow * width + col];
      vR += sample.r;
      vG += sample.g;
      vB += sample.b;
      vCount++;
    }
  }

  // Write averaged bleed into reusable output
  _crosstalkOut.r =
    ((hCount > 0 ? hR / hCount : 0) + (vCount > 0 ? vR / vCount : 0)) *
    bleedAmount;
  _crosstalkOut.g =
    ((hCount > 0 ? hG / hCount : 0) + (vCount > 0 ? vG / vCount : 0)) *
    bleedAmount;
  _crosstalkOut.b =
    ((hCount > 0 ? hB / hCount : 0) + (vCount > 0 ? vB / vCount : 0)) *
    bleedAmount;
  return _crosstalkOut;
}

// Mutates color in place: transforms blocking values → transmitted light values
function applyBacklightBleed(
  color: RGB,
  backlightColor: RGB,
  backlightBleed: number,
  unevenBleedIntensity: number // Kept for compatibility but no longer used
): RGB {
  // BACKLIGHT BLEED: crystal can't block perfectly
  const bleedReduction = 1 - backlightBleed / 100;

  // Compute block using scalars BEFORE overwriting color
  const blockR = color.r * bleedReduction;
  const blockG = color.g * bleedReduction;
  const blockB = color.b * bleedReduction;

  // FINAL OUTPUT: backlight × (what crystal lets through)
  color.r = backlightColor.r * (1 - blockR);
  color.g = backlightColor.g * (1 - blockG);
  color.b = backlightColor.b * (1 - blockB);
  return color;
}

const applyMonochromeViewingAngle: CrystalFunction = (
  pixel,
  horizontalViewAngle,
  verticalViewAngle,
  col,
  row,
  width,
  height
) => {
  // MONOCHROME: Only brightness/contrast loss + gray-scale inversion
  // NO color shifts - all pixels have the same tint (blue/green/amber/white)
  // Nothing to shift between!
  let effect = 0;

  // Horizontal
  if (horizontalViewAngle !== 0) {
    const hPos = col / width;
    const angleIntensity = Math.abs(horizontalViewAngle) / 100;
    const linearEffect =
      horizontalViewAngle < 0
        ? hPos * angleIntensity
        : (1 - hPos) * angleIntensity;
    // Exponential falloff - gets MUCH worse at extreme angles
    effect = Math.pow(linearEffect, 0.7) * 1.2;
  }

  // Vertical
  if (verticalViewAngle !== 0) {
    const vPos = row / height;
    const angleIntensity = Math.abs(verticalViewAngle) / 100;
    const linearEffect =
      verticalViewAngle < 0
        ? vPos * angleIntensity
        : (1 - vPos) * angleIntensity;
    const vEffect = Math.pow(linearEffect, 0.7) * 1.4;
    effect = Math.max(effect, vEffect);
  }

  if (effect > 0) {
    // Gray-scale inversion: light grays become darker, dark grays become lighter
    const inversionAmount = effect * 0.8;
    // Overall brightness loss - severe at extreme angles
    const brightnessLoss = 1 - effect * 0.6;

    // Mutate pixel in place - combine inversion and brightness in one step
    pixel.r = (pixel.r + (128 - pixel.r) * inversionAmount) * brightnessLoss;
    pixel.g = (pixel.g + (128 - pixel.g) * inversionAmount) * brightnessLoss;
    pixel.b = (pixel.b + (128 - pixel.b) * inversionAmount) * brightnessLoss;
  }

  return pixel;
};

function getColorViewingAngleEffect(
  horizontalViewAngle: number,
  verticalViewAngle: number,
  col: number,
  row: number,
  width: number,
  height: number
): number {
  // NOT rainbow - the WHOLE screen shifts toward one color at angles
  let effect = 0;

  // Horizontal - only affects based on horizontal position
  if (horizontalViewAngle !== 0) {
    const hPos = col / width;
    const angleIntensity = Math.abs(horizontalViewAngle) / 100;
    const linearEffect =
      horizontalViewAngle < 0
        ? hPos * angleIntensity
        : (1 - hPos) * angleIntensity;
    effect = Math.pow(linearEffect, 0.5) * 1.5;
  }

  // Vertical - only affects based on vertical position
  if (verticalViewAngle !== 0) {
    const vPos = row / height;
    const angleIntensity = Math.abs(verticalViewAngle) / 100;
    const linearEffect =
      verticalViewAngle < 0
        ? vPos * angleIntensity
        : (1 - vPos) * angleIntensity;
    const vEffect = Math.pow(linearEffect, 0.5) * 1.5;
    effect = Math.max(effect, vEffect);
  }

  return effect;
}

// TN (Twisted Nematic) horizontal viewing angle: darkening only
// Entire screen is affected at any angle > 0°
// Exponential curve can exceed 100%, then clamped
// This creates a dynamic "saturated" dark band at far edge at extreme angles
function getTNHorizontalEffect(
  horizontalViewAngle: number,
  col: number,
  width: number
): number {
  if (horizontalViewAngle === 0) return 0;

  // Position on screen: 0 at left, 1 at right
  const hPos = col / width;

  // Normalize angle to 0-1 (0° = 0, 90° = 1)
  const angleIntensity = Math.abs(horizontalViewAngle) / 90;

  // EXACT same formula as STN Color:
  // Direct linear relationship between position and effect
  const linearEffect =
    horizontalViewAngle < 0
      ? hPos * angleIntensity
      : (1 - hPos) * angleIntensity;

  // Square root makes low angles strong
  const effect = Math.pow(linearEffect, 0.5);

  // Clamp at 1.0 (which becomes 95% darkening)
  return Math.min(effect, 1.0);
}

// TN (Twisted Nematic) vertical viewing angle: color inversion
// EXACTLY like horizontal, but with inversion instead of just darkening
function getTNVerticalEffect(
  verticalViewAngle: number,
  row: number,
  height: number
): number {
  if (verticalViewAngle === 0) return 0;

  // Position on screen: 0 at top, 1 at bottom
  const vPos = row / height;

  // Normalize angle to 0-1 (0° = 0, 90° = 1)
  const angleIntensity = Math.abs(verticalViewAngle) / 90;

  // Same formula as STN Color and horizontal:
  // Near edge has 0% effect, far edge gets full effect
  const linearEffect =
    verticalViewAngle < 0 ? vPos * angleIntensity : (1 - vPos) * angleIntensity;

  // Square root makes low angles strong, then boost by 1.5
  return Math.pow(linearEffect, 0.5) * 1.5;
}

const applyCSTNHandheldViewingAngle: CrystalFunction = (
  pixel,
  horizontalViewAngle,
  verticalViewAngle,
  col,
  row,
  width,
  height,
  backlightColor,
  backlightBleed,
  unevenBleedIntensity,
  signal,
  signalArray,
  crosstalk
) => {
  const effect = getColorViewingAngleEffect(
    horizontalViewAngle,
    verticalViewAngle,
    col,
    row,
    width,
    height
  );

  let final: RGB = pixel; // Direct reference, no copy

  // Uniform color shift based on display type
  if (effect > 0) {
    // CSTN/Handheld: yellowish shift - MUCH MORE VISIBLE
    final.r += effect * 70;
    final.g += effect * 60;
    final.b -= effect * 45;

    // Clamp
    if (final.r < 0) final.r = 0;
    else if (final.r > 255) final.r = 255;
    if (final.g < 0) final.g = 0;
    else if (final.g > 255) final.g = 255;
    if (final.b < 0) final.b = 0;
    else if (final.b > 255) final.b = 255;

    // Severe brightness loss back to 50%
    const brightnessLoss = 1 - effect * 0.5;
    final.r *= brightnessLoss;
    final.g *= brightnessLoss;
    final.b *= brightnessLoss;
  }

  // Apply crosstalk - read values immediately since sampleCrosstalk returns shared object
  if (crosstalk > 0) {
    const bleed = sampleCrosstalk(
      signalArray,
      width,
      height,
      col,
      row,
      crosstalk
    );
    final.r += bleed.r;
    final.g += bleed.g;
    final.b += bleed.b;
  }

  return final;
};

// Shared crystal function for all monochrome display types
// Mutates pixel in place - no allocations
const monochromePassiveCrystal: CrystalFunction = (
  pixel,
  horizontalViewAngle,
  verticalViewAngle,
  col,
  row,
  width,
  height,
  backlightColor,
  backlightBleed,
  unevenBleedIntensity,
  signal,
  signalArray,
  crosstalk
) => {
  // CROSSTALK: neighboring signals prevent proper blocking in passive-matrix
  if (crosstalk > 0) {
    const neighborSignal = sampleCrosstalk(
      signalArray,
      width,
      height,
      col,
      row,
      crosstalk
    );
    const transparency =
      (neighborSignal.r + neighborSignal.g + neighborSignal.b) / (3 * 255);
    const crosstalkFactor = transparency * (crosstalk / 100);
    pixel.r = Math.max(0, pixel.r - crosstalkFactor);
    pixel.g = Math.max(0, pixel.g - crosstalkFactor);
    pixel.b = Math.max(0, pixel.b - crosstalkFactor);
  }

  // BACKLIGHT BLEED (mutates pixel in place)
  applyBacklightBleed(
    pixel,
    backlightColor,
    backlightBleed,
    unevenBleedIntensity
  );

  return applyMonochromeViewingAngle(
    pixel,
    horizontalViewAngle,
    verticalViewAngle,
    col,
    row,
    width,
    height,
    backlightColor,
    backlightBleed,
    unevenBleedIntensity,
    signal,
    signalArray,
    crosstalk
  );
};

const MONITOR_TYPES: Record<MonitorType, MonitorTypeConfig> = {
  [MonitorType.STN_COLOR]: {
    name: "STN Color (Green Mode)",
    crystalTint: { r: 0.96, g: 1.06, b: 0.92 }, // Yellow-green birefringence (more visible),
    signal: (pixelColor: RGB) => {
      return pixelColor;
    },
    crystal: (
      pixel,
      horizontalViewAngle,
      verticalViewAngle,
      col,
      row,
      width,
      height,
      backlightColor,
      backlightBleed,
      unevenBleedIntensity,
      signal,
      signalArray,
      crosstalk
    ) => {
      // CROSSTALK: neighboring signals prevent proper blocking in passive-matrix
      if (crosstalk > 0) {
        const neighborSignal = sampleCrosstalk(
          signalArray,
          width,
          height,
          col,
          row,
          crosstalk
        );
        // Read values immediately - sampleCrosstalk returns shared object
        const transparency =
          (neighborSignal.r + neighborSignal.g + neighborSignal.b) / (3 * 255);
        const crosstalkFactor = transparency * (crosstalk / 100);
        pixel.r = Math.max(0, pixel.r - crosstalkFactor);
        pixel.g = Math.max(0, pixel.g - crosstalkFactor);
        pixel.b = Math.max(0, pixel.b - crosstalkFactor);
      }

      // BACKLIGHT BLEED: crystal can't block perfectly (mutates pixel in place)
      applyBacklightBleed(
        pixel,
        backlightColor,
        backlightBleed,
        unevenBleedIntensity
      );

      const effect = getColorViewingAngleEffect(
        horizontalViewAngle,
        verticalViewAngle,
        col,
        row,
        width,
        height
      );

      // Viewing angle color shift (mutate pixel directly, no spread copy)
      if (effect > 0) {
        const signalBrightness = (signal.r + signal.g + signal.b) / 3;
        const isDark = signalBrightness < 128;

        if (isDark) {
          pixel.r -= effect * 100;
          pixel.g -= effect * 50;
          pixel.b += effect * 150;
        } else {
          pixel.r += effect * 80;
          pixel.g += effect * 130;
          pixel.b -= effect * 80;
        }

        if (pixel.r < 0) pixel.r = 0;
        else if (pixel.r > 255) pixel.r = 255;
        if (pixel.g < 0) pixel.g = 0;
        else if (pixel.g > 255) pixel.g = 255;
        if (pixel.b < 0) pixel.b = 0;
        else if (pixel.b > 255) pixel.b = 255;

        const brightnessLoss = 1 - effect * 0.5;
        pixel.r *= brightnessLoss;
        pixel.g *= brightnessLoss;
        pixel.b *= brightnessLoss;
      }

      // Apply additive crosstalk
      if (crosstalk > 0) {
        const bleed = sampleCrosstalk(
          signalArray,
          width,
          height,
          col,
          row,
          crosstalk
        );
        pixel.r += bleed.r;
        pixel.g += bleed.g;
        pixel.b += bleed.b;
      }

      return pixel;
    },
  },
  [MonitorType.STN_BLUE]: {
    name: "STN Color (Blue Mode)",
    crystalTint: { r: 0.92, g: 0.95, b: 1.08 }, // Blue-purple birefringence (more visible)
    signal: (pixelColor: RGB) => {
      return pixelColor;
    },
    crystal: (
      pixel,
      horizontalViewAngle,
      verticalViewAngle,
      col,
      row,
      width,
      height,
      backlightColor,
      backlightBleed,
      unevenBleedIntensity,
      signal,
      signalArray,
      crosstalk
    ) => {
      // CROSSTALK: neighboring signals prevent proper blocking in passive-matrix
      if (crosstalk > 0) {
        const neighborSignal = sampleCrosstalk(
          signalArray,
          width,
          height,
          col,
          row,
          crosstalk
        );
        const transparency =
          (neighborSignal.r + neighborSignal.g + neighborSignal.b) / (3 * 255);
        const crosstalkFactor = transparency * (crosstalk / 100);
        pixel.r = Math.max(0, pixel.r - crosstalkFactor);
        pixel.g = Math.max(0, pixel.g - crosstalkFactor);
        pixel.b = Math.max(0, pixel.b - crosstalkFactor);
      }

      // BACKLIGHT BLEED (mutates pixel in place)
      applyBacklightBleed(
        pixel,
        backlightColor,
        backlightBleed,
        unevenBleedIntensity
      );

      const effect = getColorViewingAngleEffect(
        horizontalViewAngle,
        verticalViewAngle,
        col,
        row,
        width,
        height
      );

      if (effect > 0) {
        const signalBrightness = (signal.r + signal.g + signal.b) / 3;
        const isDark = signalBrightness < 128;

        if (isDark) {
          pixel.r += effect * 80;
          pixel.g -= effect * 50;
          pixel.b += effect * 130;
        } else {
          pixel.r -= effect * 70;
          pixel.g -= effect * 40;
          pixel.b += effect * 160;
        }

        if (pixel.r < 0) pixel.r = 0;
        else if (pixel.r > 255) pixel.r = 255;
        if (pixel.g < 0) pixel.g = 0;
        else if (pixel.g > 255) pixel.g = 255;
        if (pixel.b < 0) pixel.b = 0;
        else if (pixel.b > 255) pixel.b = 255;

        const brightnessLoss = 1 - effect * 0.5;
        pixel.r *= brightnessLoss;
        pixel.g *= brightnessLoss;
        pixel.b *= brightnessLoss;
      }

      if (crosstalk > 0) {
        const bleed = sampleCrosstalk(
          signalArray,
          width,
          height,
          col,
          row,
          crosstalk
        );
        pixel.r += bleed.r;
        pixel.g += bleed.g;
        pixel.b += bleed.b;
      }

      return pixel;
    },
  },
  [MonitorType.MONOCHROME_BLUE]: {
    name: "Monochrome Blue (ThinkPad)",
    crystalTint: { r: 0.6, g: 0.7, b: 1.0 },
    signal: (signalColor: RGB) => {
      return makeSignalPixelMonochrome(signalColor);
    },
    crystal: monochromePassiveCrystal,
  },
  [MonitorType.MONOCHROME_GREEN]: {
    name: "Monochrome Green (P1 Terminal)",
    crystalTint: { r: 0.5, g: 1.0, b: 0.6 },
    signal: (signalColor: RGB) => {
      return makeSignalPixelMonochrome(signalColor);
    },
    crystal: monochromePassiveCrystal,
  },
  [MonitorType.MONOCHROME_AMBER]: {
    name: "Monochrome Amber (P3 Ergonomic)",
    crystalTint: { r: 1.0, g: 0.75, b: 0.3 },
    signal: (signalColor: RGB) => {
      return makeSignalPixelMonochrome(signalColor);
    },
    crystal: monochromePassiveCrystal,
  },
  [MonitorType.MONOCHROME_WHITE]: {
    name: "Monochrome White/Gray",
    crystalTint: { r: 1.0, g: 1.0, b: 1.0 },
    signal: (signalColor: RGB) => {
      return makeSignalPixelMonochrome(signalColor);
    },
    crystal: monochromePassiveCrystal,
  },
  [MonitorType.HANDHELD]: {
    name: "Windows CE Handheld (DSTN)",
    crystalTint: { r: 1.0, g: 1.04, b: 0.94 }, // Subtle warm tint (more visible)
    signal: (pixelColor: RGB) => {
      return pixelColor;
    },
    crystal: (
      pixel,
      horizontalViewAngle,
      verticalViewAngle,
      col,
      row,
      width,
      height,
      backlightColor,
      backlightBleed,
      unevenBleedIntensity,
      signal,
      signalArray,
      crosstalk
    ) => {
      // DSTN is passive-matrix - has crosstalk like other passive displays
      if (crosstalk > 0) {
        const neighborSignal = sampleCrosstalk(
          signalArray,
          width,
          height,
          col,
          row,
          crosstalk
        );
        const transparency =
          (neighborSignal.r + neighborSignal.g + neighborSignal.b) / (3 * 255);
        const crosstalkFactor = transparency * (crosstalk / 100);
        pixel.r = Math.max(0, pixel.r - crosstalkFactor);
        pixel.g = Math.max(0, pixel.g - crosstalkFactor);
        pixel.b = Math.max(0, pixel.b - crosstalkFactor);
      }

      // BACKLIGHT BLEED (mutates pixel in place)
      applyBacklightBleed(
        pixel,
        backlightColor,
        backlightBleed,
        unevenBleedIntensity
      );

      return applyCSTNHandheldViewingAngle(
        pixel,
        horizontalViewAngle,
        verticalViewAngle,
        col,
        row,
        width,
        height,
        backlightColor,
        backlightBleed,
        unevenBleedIntensity,
        signal,
        signalArray,
        crosstalk
      );
    },
  },
  [MonitorType.CSTN]: {
    name: "Color Laptop (CSTN)",
    crystalTint: { r: 1.0, g: 1.02, b: 0.98 }, // Very subtle warm tint
    signal: (pixelColor: RGB) => {
      return pixelColor;
    },
    crystal: (
      pixel,
      horizontalViewAngle,
      verticalViewAngle,
      col,
      row,
      width,
      height,
      backlightColor,
      backlightBleed,
      unevenBleedIntensity,
      signal,
      signalArray,
      crosstalk
    ) => {
      // CROSSTALK: neighboring signals prevent proper blocking in passive-matrix
      if (crosstalk > 0) {
        const neighborSignal = sampleCrosstalk(
          signalArray,
          width,
          height,
          col,
          row,
          crosstalk
        );
        const transparency =
          (neighborSignal.r + neighborSignal.g + neighborSignal.b) / (3 * 255);
        const crosstalkFactor = transparency * (crosstalk / 100);
        pixel.r = Math.max(0, pixel.r - crosstalkFactor);
        pixel.g = Math.max(0, pixel.g - crosstalkFactor);
        pixel.b = Math.max(0, pixel.b - crosstalkFactor);
      }

      // BACKLIGHT BLEED (mutates pixel in place)
      applyBacklightBleed(
        pixel,
        backlightColor,
        backlightBleed,
        unevenBleedIntensity
      );

      return applyCSTNHandheldViewingAngle(
        pixel,
        horizontalViewAngle,
        verticalViewAngle,
        col,
        row,
        width,
        height,
        backlightColor,
        backlightBleed,
        unevenBleedIntensity,
        signal,
        signalArray,
        crosstalk
      );
    },
  },
  [MonitorType.EARLY_TFT]: {
    name: "Early TFT (TN)",
    crystalTint: { r: 0.98, g: 1.0, b: 1.02 }, // Neutral with slight cool
    signal: (pixelColor: RGB) => {
      return pixelColor;
    },
    crystal: (
      pixel,
      horizontalViewAngle,
      verticalViewAngle,
      col,
      row,
      width,
      height,
      backlightColor,
      backlightBleed,
      unevenBleedIntensity,
      signal,
      signalArray,
      crosstalk // TFT has NO crosstalk - each pixel has own transistor
    ) => {
      // TFT = Active-matrix: each pixel has its own transistor
      // This ELIMINATES crosstalk - pixels are electrically isolated

      // BACKLIGHT BLEED (mutates pixel in place)
      applyBacklightBleed(
        pixel,
        backlightColor,
        backlightBleed,
        unevenBleedIntensity
      );

      // TN VIEWING ANGLES
      const hEffect = getTNHorizontalEffect(horizontalViewAngle, col, width);
      const vEffect = getTNVerticalEffect(verticalViewAngle, row, height);

      // HORIZONTAL: Progressive darkening only (mutate in place)
      if (hEffect > 0) {
        const darken = 1 - hEffect * 0.95;
        pixel.r *= darken;
        pixel.g *= darken;
        pixel.b *= darken;
      }

      // VERTICAL: Color inversion + darkening (mutate in place)
      if (vEffect > 0) {
        const inversionStrength = vEffect * 0.95;
        const oneMinusInv = 1 - inversionStrength;
        const darken = 1 - vEffect * 0.7;

        // Combine inversion and darkening in one step using scalars
        pixel.r =
          ((255 - pixel.r) * inversionStrength + pixel.r * oneMinusInv) *
          darken;
        pixel.g =
          ((255 - pixel.g) * inversionStrength + pixel.g * oneMinusInv) *
          darken;
        pixel.b =
          ((255 - pixel.b) * inversionStrength + pixel.b * oneMinusInv) *
          darken;
      }

      return pixel;
    },
  },
} as const;

function kelvinToRGB(kelvin: number): RGB {
  // Convert Kelvin temperature to RGB values
  // Based on Tanner Helland's algorithm for black body radiation
  const temp = kelvin / 100;

  let r: number;
  let g: number;
  let b: number;

  // Calculate red
  if (kelvin <= 6600) {
    r = 255;
  } else {
    r = temp - 60;
    r = 329.698727446 * Math.pow(r, -0.1332047592);
    r = Math.max(0, Math.min(255, r));
  }

  // Calculate green
  if (kelvin <= 6600) {
    g = temp;
    g = 99.4708025861 * Math.log(g) - 161.1195681661;
    g = Math.max(0, Math.min(255, g));
  } else {
    g = temp - 60;
    g = 288.1221695283 * Math.pow(g, -0.0755148492);
    g = Math.max(0, Math.min(255, g));
  }

  // Calculate blue
  if (kelvin >= 6600) {
    b = 255;
  } else if (kelvin <= 1900) {
    b = 0;
  } else {
    b = temp - 10;
    b = 138.5177312231 * Math.log(b) - 305.0447927307;
    b = Math.max(0, Math.min(255, b));
  }

  return { r, g, b };
}

export class LCDSimulator {
  private _ctx: CanvasRenderingContext2D | null = null;
  private _originalImage: HTMLImageElement | HTMLVideoElement | null = null;
  private _currentMonitorType: MonitorType = MonitorType.STN_COLOR;
  private _viewAngle: number = 0;
  private _verticalViewAngle: number = 0;
  private _colorDepth: ColorDepth = ColorDepth.COLOR_256;
  private _crosstalk: number = 50; // Crosstalk strength (passive-matrix displays only)
  private _enableSimulation: boolean = true;
  private _backlightBleed: number = 35; // Backlight bleed (crystal can't fully block light)
  private _saturation: number = 100; // Signal saturation: 0=grayscale, 100=normal, 200=max
  private _unevenBacklightBleed: number = 30; // Strength of uneven backlight effect (0-100)
  private _backlightKelvin: number = 6500; // CCFL color temperature in Kelvin (3000-10000)
  private _enableDither: boolean = true;
  private _enablePixelGrid: boolean = true;
  private _enableMatrixOverlay: boolean = true; // New separate control
  private _safeAreaPixels: number = 10; // Black border area on LCD panel
  private _resolutionPixels: [number, number] = [800, 600]; // Default resolution
  private _scalingMode: ScalingMode = "stretched"; // Default scaling mode

  // Performance: pre-allocated signal array (object pool, reused each frame)
  private _signalPool: RGB[] = [];
  private _signalPoolSize: number = 0;

  // Performance: cached bound render to avoid allocation per rAF
  private _boundRender: () => void;

  constructor(private canvas: HTMLCanvasElement) {
    this._ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    // Physical pixel structure options (static, no animations)
    this._enableMatrixOverlay = true;
    this._enablePixelGrid = false;

    // Cache the bound render to avoid creating a new function each frame
    this._boundRender = this.render.bind(this);

    // Set initial canvas size based on default resolution
    this.updateResolution();

    requestAnimationFrame(this._boundRender);
  }

  private updateResolution() {
    // Parse resolution
    const [width, height] = this._resolutionPixels;

    // Set canvas to display resolution plus LCD border
    this.canvas.width = width + this._safeAreaPixels * 2;
    this.canvas.height = height + this._safeAreaPixels * 2;

    // Resize signal pool to match new resolution
    this.resizeSignalPool(this.canvas.width * this.canvas.height);
  }

  // Pre-allocate RGB objects for the signal array so we don't create
  // ~500K objects per frame. Objects are reused - only their r/g/b values change.
  private resizeSignalPool(size: number) {
    if (size <= this._signalPoolSize) return;
    // Grow the pool
    for (let i = this._signalPoolSize; i < size; i++) {
      this._signalPool[i] = { r: 0, g: 0, b: 0 };
    }
    this._signalPoolSize = size;
  }

  public get signal(): HTMLImageElement | HTMLVideoElement | null {
    return this._originalImage;
  }
  public set signal(source: HTMLImageElement | HTMLVideoElement | null) {
    this._originalImage = source;
  }

  public get displayMode(): MonitorType {
    return this._currentMonitorType;
  }
  public set displayMode(mode: MonitorType) {
    if (this._currentMonitorType !== mode) {
      this._currentMonitorType = mode;
    }
  }

  public get resolution(): [number, number] {
    return this._resolutionPixels;
  }
  public set resolution(resolution: [number, number]) {
    this._resolutionPixels = resolution;
    this.updateResolution();
  }

  public get scalingMode(): ScalingMode {
    return this._scalingMode;
  }
  public set scalingMode(mode: ScalingMode) {
    if (this._scalingMode !== mode) {
      this._scalingMode = mode;
    }
  }

  public get colorDepth(): ColorDepth {
    return this._colorDepth;
  }
  public set colorDepth(depth: ColorDepth) {
    if (this._colorDepth !== depth) {
      this._colorDepth = depth;
    }
  }

  public get horizontalViewAngle(): number {
    return this._viewAngle;
  }
  public set horizontalViewAngle(angle: number) {
    angle = Math.max(-100, Math.min(100, angle));
    if (this._viewAngle !== angle) {
      this._viewAngle = angle;
    }
  }

  public get verticalViewAngle(): number {
    return this._verticalViewAngle;
  }
  public set verticalViewAngle(angle: number) {
    angle = Math.max(-100, Math.min(100, angle));
    if (this._verticalViewAngle !== angle) {
      this._verticalViewAngle = angle;
    }
  }

  public get crosstalk(): number {
    return this._crosstalk;
  }
  public set crosstalk(strength: number) {
    strength = Math.max(0, Math.min(100, strength));
    if (this._crosstalk !== strength) {
      this._crosstalk = strength;
    }
  }

  public get backlightBleed(): number {
    return this._backlightBleed;
  }
  public set backlightBleed(bleed: number) {
    bleed = Math.max(0, Math.min(100, bleed));
    if (this._backlightBleed !== bleed) {
      this._backlightBleed = bleed;
    }
  }

  public get unevenBacklightBleed(): number {
    return this._unevenBacklightBleed;
  }
  public set unevenBacklightBleed(bleed: number) {
    bleed = Math.max(0, Math.min(100, bleed));
    if (this._unevenBacklightBleed !== bleed) {
      this._unevenBacklightBleed = bleed;
    }
  }

  public get saturation(): number {
    return this._saturation;
  }
  public set saturation(value: number) {
    value = Math.max(0, Math.min(200, value));
    if (this._saturation !== value) {
      this._saturation = value;
    }
  }

  public get backlightKelvin(): number {
    return this._backlightKelvin;
  }
  public set backlightKelvin(kelvin: number) {
    kelvin = Math.max(3000, Math.min(10000, kelvin));
    if (this._backlightKelvin !== kelvin) {
      this._backlightKelvin = kelvin;
    }
  }

  public get enableDither(): boolean {
    return this._enableDither;
  }
  public set enableDither(enable: boolean) {
    if (this._enableDither !== enable) {
      this._enableDither = enable;
    }
  }

  public get enableMatrixOverlay(): boolean {
    return this._enableMatrixOverlay;
  }
  public set enableMatrixOverlay(enable: boolean) {
    if (this._enableMatrixOverlay !== enable) {
      this._enableMatrixOverlay = enable;
    }
  }

  public get enablePixelGrid(): boolean {
    return this._enablePixelGrid;
  }
  public set enablePixelGrid(enable: boolean) {
    if (this._enablePixelGrid !== enable) {
      this._enablePixelGrid = enable;
    }
  }

  public get enableSimulation(): boolean {
    return this._enableSimulation;
  }
  public set enableSimulation(enable: boolean) {
    if (this._enableSimulation !== enable) {
      this._enableSimulation = enable;
    }
  }

  private render() {
    if (!this._ctx) {
      return;
    }

    // Always render every frame - video sources need continuous updates
    // and the perf wins come from zero-allocation pixel processing, not frame skipping

    // SINGLE UNIFIED RENDER FLOW
    const [displayWidth, displayHeight] = this._resolutionPixels;

    // Fill entire canvas with black for full-screen effects
    this._ctx.fillStyle = "rgb(0, 0, 0)";
    this._ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

    // Draw the image/video signal (if we have one) in the center area
    if (this._originalImage) {
      let drawX: number = 0;
      let drawY: number = 0;
      let drawWidth: number = 0;
      let drawHeight: number = 0;

      const sourceWidth =
        (this._originalImage as HTMLVideoElement).videoWidth ||
        this._originalImage.width;
      const sourceHeight =
        (this._originalImage as HTMLVideoElement).videoHeight ||
        this._originalImage.height;

      switch (this._scalingMode) {
        case "centered":
          drawWidth = sourceWidth;
          drawHeight = sourceHeight;
          drawX = this._safeAreaPixels + (displayWidth - drawWidth) / 2;
          drawY = this._safeAreaPixels + (displayHeight - drawHeight) / 2;
          break;

        case "stretched":
          drawX = this._safeAreaPixels;
          drawY = this._safeAreaPixels;
          drawWidth = displayWidth;
          drawHeight = displayHeight;
          break;

        case "aspect": {
          const imageAspect = sourceWidth / sourceHeight;
          const displayAspect = displayWidth / displayHeight;

          if (imageAspect > displayAspect) {
            drawWidth = displayWidth;
            drawHeight = displayWidth / imageAspect;
          } else {
            drawHeight = displayHeight;
            drawWidth = displayHeight * imageAspect;
          }

          drawX = this._safeAreaPixels + (displayWidth - drawWidth) / 2;
          drawY = this._safeAreaPixels + (displayHeight - drawHeight) / 2;
          break;
        }
      }

      this._ctx.drawImage(
        this._originalImage,
        drawX,
        drawY,
        drawWidth,
        drawHeight
      );
    }

    // Skip simulation processing if disabled
    if (!this._enableSimulation) {
      requestAnimationFrame(this._boundRender);
      return;
    }

    // STEP 2: Apply LCD characteristics - SINGLE PASS RENDERING
    const imageData = this._ctx.getImageData(
      0,
      0,
      this.canvas.width,
      this.canvas.height
    );
    const data = imageData.data;
    const width = imageData.width;
    const height = imageData.height;
    const monitorType = MONITOR_TYPES[this._currentMonitorType];

    // Pre-calculate backlight color from Kelvin (once per frame)
    const backlightColor = kelvinToRGB(this._backlightKelvin);
    const blR = backlightColor.r;
    const blG = backlightColor.g;
    const blB = backlightColor.b;

    // Cache frequently accessed values to avoid repeated property lookups
    const colorDepth = this._colorDepth;
    const enableDither = this._enableDither;
    const viewAngle = this._viewAngle;
    const verticalViewAngle = this._verticalViewAngle;
    const backlightBleed = this._backlightBleed;
    const unevenBleed = this._unevenBacklightBleed;
    const crosstalk = this._crosstalk;
    const saturationFactor = this._saturation / 100; // 0=gray, 1=normal, 2=max
    const crystalTint = monitorType.crystalTint;
    const crystalFn = monitorType.crystal;
    const signalFn = monitorType.signal;

    // PRE-COMPUTE SIGNAL ARRAY FOR CROSSTALK
    // Reuse pre-allocated pool objects - update r/g/b in place, no allocations
    const signalArray = this._signalPool;
    // Reusable temp for signalFn argument (avoids creating ~500K objects)
    const signalTemp: RGB = { r: 0, g: 0, b: 0 };

    // Pre-compute color depth values outside the loop
    let levels = 256;
    let ditherAmount = 0;
    let quantStep = 0;
    const needsColorDepth = colorDepth !== ColorDepth.ORIGINAL;
    if (needsColorDepth) {
      switch (colorDepth) {
        case ColorDepth.COLORS_16:
          levels = 4;
          break;
        case ColorDepth.COLOR_256:
          levels = 8;
          break;
        case ColorDepth.BITS_12:
          levels = 16;
          break;
        case ColorDepth.BITS_16:
          levels = 32;
          break;
        default:
          levels = 256;
      }
      ditherAmount = 255 / (levels - 1);
      quantStep = 255 / (levels - 1);
    }

    for (let row = 0; row < height; row++) {
      const rowBase = row * width;
      for (let col = 0; col < width; col++) {
        const i = rowBase + col;
        const idx = i * 4;

        let sr = data[idx];
        let sg = data[idx + 1];
        let sb = data[idx + 2];

        if (needsColorDepth) {
          if (enableDither) {
            const noise = BAYER_MATRIX_4X4[row & 3][col & 3] * ditherAmount;
            sr = Math.max(0, Math.min(255, sr + noise));
            sg = Math.max(0, Math.min(255, sg + noise));
            sb = Math.max(0, Math.min(255, sb + noise));
          }
          sr = Math.round(sr / quantStep) * quantStep;
          sg = Math.round(sg / quantStep) * quantStep;
          sb = Math.round(sb / quantStep) * quantStep;
        }

        // Apply saturation adjustment (before monitor-specific processing)
        if (saturationFactor !== 1) {
          const luma = sr * 0.299 + sg * 0.587 + sb * 0.114;
          sr = luma + (sr - luma) * saturationFactor;
          sg = luma + (sg - luma) * saturationFactor;
          sb = luma + (sb - luma) * saturationFactor;
          if (sr < 0) sr = 0;
          else if (sr > 255) sr = 255;
          if (sg < 0) sg = 0;
          else if (sg > 255) sg = 255;
          if (sb < 0) sb = 0;
          else if (sb > 255) sb = 255;
        }

        // Apply monitor-specific signal processing using reusable temp object
        signalTemp.r = sr;
        signalTemp.g = sg;
        signalTemp.b = sb;
        const processed = signalFn(signalTemp);

        // Write into pre-allocated pool object
        const poolObj = signalArray[i];
        poolObj.r = processed.r;
        poolObj.g = processed.g;
        poolObj.b = processed.b;
      }
    }

    // Mutable working variables for the main pixel loop - avoids per-pixel allocations
    // These RGB objects are passed to crystal functions which expect RGB type
    const backlightWork: RGB = { r: 0, g: 0, b: 0 };
    const pixelWork: RGB = { r: 0, g: 0, b: 0 };

    // SINGLE LOOP - process each pixel completely before moving to next
    for (let row = 0; row < height; row++) {
      // Pre-compute per-row values
      const rowOffset = row * width;
      let backlightFalloff = 1.0;
      if (unevenBleed > 0) {
        const distanceFromBottom = (height - 1 - row) / height;
        backlightFalloff = 1 - distanceFromBottom * (unevenBleed / 100);
      }

      for (let col = 0; col < width; col++) {
        const pixelIndex = rowOffset + col;
        const idx = pixelIndex * 4;

        // Get pre-computed signal
        const signal = signalArray[pixelIndex];

        // BACKLIGHT (CCFL with Kelvin temperature + gradient)
        let bkR = blR * backlightFalloff;
        let bkG = blG * backlightFalloff;
        let bkB = blB * backlightFalloff;

        // PHYSICAL STRUCTURE (blocks backlight before crystals)
        // Inline matrix grid blocking
        if (this._enableMatrixOverlay && ((col & 3) === 0 || (row & 3) === 0)) {
          const keep = 0.88; // 1 - 0.12
          bkR *= keep;
          bkG *= keep;
          bkB *= keep;
        }

        // Inline pixel gap blocking
        if (this._enablePixelGrid && ((col & 1) === 0 || (row & 1) === 0)) {
          const keep = 0.85; // 1 - 0.15
          bkR *= keep;
          bkG *= keep;
          bkB *= keep;
        }

        // LIQUID CRYSTAL LAYER
        // Calculate how much the crystal should BLOCK to show this signal
        pixelWork.r = (255 - signal.r) / 255;
        pixelWork.g = (255 - signal.g) / 255;
        pixelWork.b = (255 - signal.b) / 255;

        // Set up backlight for crystal function
        backlightWork.r = bkR;
        backlightWork.g = bkG;
        backlightWork.b = bkB;

        // VIEWING ANGLE EFFECTS (crystal function returns a new or mutated RGB)
        const result = crystalFn(
          pixelWork,
          viewAngle,
          verticalViewAngle,
          col,
          row,
          width,
          height,
          backlightWork,
          backlightBleed,
          0, // unevenBleedIntensity now baked into backlight
          signal,
          signalArray,
          crosstalk
        );

        // CRYSTAL TINT: Physical color filter on the LCD glass/backlight
        // Applied to ALL transmitted light - this is what makes monochrome
        // displays green/blue/amber at ALL brightness levels, not just darks.
        let outR = result.r * crystalTint.r;
        let outG = result.g * crystalTint.g;
        let outB = result.b * crystalTint.b;

        // Clamp and write final pixel
        data[idx] = outR > 255 ? 255 : outR < 0 ? 0 : outR;
        data[idx + 1] = outG > 255 ? 255 : outG < 0 ? 0 : outG;
        data[idx + 2] = outB > 255 ? 255 : outB < 0 ? 0 : outB;
      }
    }

    // Draw final result
    this._ctx.putImageData(imageData, 0, 0);

    requestAnimationFrame(this._boundRender);
  }
}
