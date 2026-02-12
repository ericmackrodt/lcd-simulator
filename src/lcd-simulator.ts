import { processImageData, wasmReady } from "./wasm-init";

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

export enum ColorDepth {
  ORIGINAL = 256,
  COLORS_16 = 4,
  COLOR_256 = 8,
  BITS_12 = 12,
  BITS_16 = 16,
}

type ScalingMode = "centered" | "stretched" | "aspect";

const MONITOR_TYPE_TO_INT: Record<MonitorType, number> = {
  [MonitorType.STN_COLOR]: 0,
  [MonitorType.STN_BLUE]: 1,
  [MonitorType.MONOCHROME_BLUE]: 2,
  [MonitorType.MONOCHROME_GREEN]: 3,
  [MonitorType.MONOCHROME_AMBER]: 4,
  [MonitorType.MONOCHROME_WHITE]: 5,
  [MonitorType.HANDHELD]: 6,
  [MonitorType.CSTN]: 7,
  [MonitorType.EARLY_TFT]: 8,
};

export class LCDSimulator {
  private _ctx: CanvasRenderingContext2D | null = null;
  private _source: HTMLImageElement | HTMLVideoElement | null = null;
  private _monitorType: MonitorType = MonitorType.STN_COLOR;
  private _horizontalViewAngle = 0;
  private _verticalViewAngle = 0;
  private _colorDepth: ColorDepth = ColorDepth.COLOR_256;
  private _crosstalk = 50;
  private _enableSimulation = true;
  private _backlightBleed = 35;
  private _saturation = 100;
  private _unevenBacklightBleed = 30;
  private _backlightKelvin = 6500;
  private _enableDither = true;
  private _enablePixelGrid = false;
  private _enableMatrixOverlay = true;
  private _safeAreaPixels = 10;
  private _resolutionPixels: [number, number] = [800, 600];
  private _scalingMode: ScalingMode = "stretched";

  private _wasmReady = false;
  private readonly _boundRender: () => void;

  // ─── Timing ────────────────────────────────────────────────────────────────
  // Rolling average over the last N frames.
  private static readonly TIMING_WINDOW = 60;
  private _timingSamples: number[] = [];
  private _timingIndex = 0;
  private _avgFrameMs = 0;

  /** Average processImageData duration over the last 60 frames, in milliseconds. */
  get avgFrameMs(): number {
    return this._avgFrameMs;
  }

  constructor(private canvas: HTMLCanvasElement) {
    this._ctx = canvas.getContext("2d", { willReadFrequently: true });
    this._boundRender = this.render.bind(this);

    wasmReady
      .then(() => {
        this._wasmReady = true;
      })
      .catch((err) =>
        console.error("[LCDSimulator] WASM failed to load:", err)
      );

    this.updateCanvasSize();
    requestAnimationFrame(this._boundRender);
  }

  // ─── Properties ─────────────────────────────────────────────────────────────

  get signal() {
    return this._source;
  }
  set signal(s: HTMLImageElement | HTMLVideoElement | null) {
    this._source = s;
  }

  get displayMode() {
    return this._monitorType;
  }
  set displayMode(m: MonitorType) {
    this._monitorType = m;
  }

  get resolution(): [number, number] {
    return this._resolutionPixels;
  }
  set resolution(r: [number, number]) {
    this._resolutionPixels = r;
    this.updateCanvasSize();
  }

  get scalingMode() {
    return this._scalingMode;
  }
  set scalingMode(m: ScalingMode) {
    this._scalingMode = m;
  }

  get colorDepth() {
    return this._colorDepth;
  }
  set colorDepth(d: ColorDepth) {
    this._colorDepth = d;
  }

  get horizontalViewAngle() {
    return this._horizontalViewAngle;
  }
  set horizontalViewAngle(v: number) {
    this._horizontalViewAngle = Math.max(-100, Math.min(100, v));
  }

  get verticalViewAngle() {
    return this._verticalViewAngle;
  }
  set verticalViewAngle(v: number) {
    this._verticalViewAngle = Math.max(-100, Math.min(100, v));
  }

  get crosstalk() {
    return this._crosstalk;
  }
  set crosstalk(v: number) {
    this._crosstalk = Math.max(0, Math.min(100, v));
  }

  get backlightBleed() {
    return this._backlightBleed;
  }
  set backlightBleed(v: number) {
    this._backlightBleed = Math.max(0, Math.min(100, v));
  }

  get unevenBacklightBleed() {
    return this._unevenBacklightBleed;
  }
  set unevenBacklightBleed(v: number) {
    this._unevenBacklightBleed = Math.max(0, Math.min(100, v));
  }

  get saturation() {
    return this._saturation;
  }
  set saturation(v: number) {
    this._saturation = Math.max(0, Math.min(200, v));
  }

  get backlightKelvin() {
    return this._backlightKelvin;
  }
  set backlightKelvin(v: number) {
    this._backlightKelvin = Math.max(3000, Math.min(10000, v));
  }

  get enableDither() {
    return this._enableDither;
  }
  set enableDither(v: boolean) {
    this._enableDither = v;
  }

  get enableMatrixOverlay() {
    return this._enableMatrixOverlay;
  }
  set enableMatrixOverlay(v: boolean) {
    this._enableMatrixOverlay = v;
  }

  get enablePixelGrid() {
    return this._enablePixelGrid;
  }
  set enablePixelGrid(v: boolean) {
    this._enablePixelGrid = v;
  }

  get enableSimulation() {
    return this._enableSimulation;
  }
  set enableSimulation(v: boolean) {
    this._enableSimulation = v;
  }

  // ─── Private helpers ────────────────────────────────────────────────────────

  private updateCanvasSize(): void {
    const [w, h] = this._resolutionPixels;
    this.canvas.width = w + this._safeAreaPixels * 2;
    this.canvas.height = h + this._safeAreaPixels * 2;
  }

  private computeDrawRect(): { x: number; y: number; w: number; h: number } {
    const [dw, dh] = this._resolutionPixels;
    const safe = this._safeAreaPixels;
    const src = this._source!;
    const srcW =
      (src as HTMLVideoElement).videoWidth ||
      (src as HTMLImageElement).naturalWidth;
    const srcH =
      (src as HTMLVideoElement).videoHeight ||
      (src as HTMLImageElement).naturalHeight;

    switch (this._scalingMode) {
      case "centered":
        return {
          x: safe + (dw - srcW) / 2,
          y: safe + (dh - srcH) / 2,
          w: srcW,
          h: srcH,
        };
      case "stretched":
        return { x: safe, y: safe, w: dw, h: dh };
      case "aspect": {
        const [w, h] =
          srcW / srcH > dw / dh
            ? [dw, (dw * srcH) / srcW]
            : [(dh * srcW) / srcH, dh];
        return { x: safe + (dw - w) / 2, y: safe + (dh - h) / 2, w, h };
      }
    }
  }

  private recordTiming(ms: number): void {
    if (this._timingSamples.length < LCDSimulator.TIMING_WINDOW) {
      this._timingSamples.push(ms);
    } else {
      this._timingSamples[this._timingIndex] = ms;
      this._timingIndex = (this._timingIndex + 1) % LCDSimulator.TIMING_WINDOW;
    }
    let sum = 0;
    for (let i = 0; i < this._timingSamples.length; i++)
      sum += this._timingSamples[i];
    this._avgFrameMs = sum / this._timingSamples.length;
  }

  // ─── Render loop ─────────────────────────────────────────────────────────────

  private render(): void {
    requestAnimationFrame(this._boundRender);

    const ctx = this._ctx;
    if (!ctx) return;

    const canvasW = this.canvas.width;
    const canvasH = this.canvas.height;

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, canvasW, canvasH);

    if (this._source) {
      const { x, y, w, h } = this.computeDrawRect();
      ctx.drawImage(this._source, x, y, w, h);
    }

    if (!this._enableSimulation || !this._wasmReady) return;

    // Full canvas including safe area — the bezel is part of the LCD glass.
    const imageData = ctx.getImageData(0, 0, canvasW, canvasH);

    const t0 = performance.now();

    processImageData(
      imageData,
      MONITOR_TYPE_TO_INT[this._monitorType],
      this._horizontalViewAngle,
      this._verticalViewAngle,
      this._colorDepth,
      this._crosstalk,
      this._backlightBleed,
      this._unevenBacklightBleed,
      this._saturation,
      this._backlightKelvin,
      this._enableDither,
      this._enableMatrixOverlay,
      this._enablePixelGrid
    );

    this.recordTiming(performance.now() - t0);

    ctx.putImageData(imageData, 0, 0);

    // Log once per 60-frame window so the console isn't flooded.
    if (
      this._timingSamples.length === LCDSimulator.TIMING_WINDOW &&
      this._timingIndex === 0
    ) {
      const fps = (1000 / this._avgFrameMs).toFixed(0);
      console.log(
        `[LCD] WASM: ${this._avgFrameMs.toFixed(1)}ms/frame (~${fps} fps)`
      );
    }
  }
}
