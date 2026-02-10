import { LCDSimulator, MonitorType, ColorDepth } from "./lcd-simulator";
import videoUrl from "url:../static/vid.mp4";

const COLOR_DEPTH_MAP: Record<string, ColorDepth> = {
  original: ColorDepth.ORIGINAL,
  "16": ColorDepth.COLORS_16,
  "256": ColorDepth.COLOR_256,
  "4096": ColorDepth.BITS_12,
  "65536": ColorDepth.BITS_16,
};

function parseResolution(value: string): [number, number] {
  const [w, h] = value.split("x").map(Number);
  return [w, h];
}

document.addEventListener("DOMContentLoaded", () => {
  const canvas = document.getElementById("mainCanvas") as HTMLCanvasElement;
  const simulator = new LCDSimulator(canvas);

  document.getElementById("imageUpload")!.addEventListener("change", (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        simulator.signal = img;
      };
      img.src = (ev.target as FileReader).result as string;
    };
    reader.readAsDataURL(file);
  });

  document.getElementById("loadVideoBtn")!.addEventListener("click", () => {
    const video = document.createElement("video");
    video.src = videoUrl;
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    video.addEventListener("error", () => {
      console.error("Video error:", video.error?.message, video.error?.code);
    });
    video.addEventListener("canplay", () => {
      video
        .play()
        .then(() => {
          simulator.signal = video;
        })
        .catch((err) => {
          console.error("Video play failed:", err);
        });
    });
    video.load();
  });

  document.getElementById("displayMode")!.addEventListener("change", (e) => {
    simulator.displayMode = (e.target as HTMLSelectElement)
      .value as MonitorType;
  });

  document.getElementById("resolution")!.addEventListener("change", (e) => {
    simulator.resolution = parseResolution(
      (e.target as HTMLSelectElement).value
    );
  });

  document.getElementById("scalingMode")!.addEventListener("change", (e) => {
    simulator.scalingMode = (e.target as HTMLSelectElement).value as
      | "centered"
      | "stretched"
      | "aspect";
  });

  document.getElementById("colorDepth")!.addEventListener("change", (e) => {
    const v = (e.target as HTMLSelectElement).value;
    simulator.colorDepth = COLOR_DEPTH_MAP[v] ?? ColorDepth.COLOR_256;
  });

  document.getElementById("viewAngle")!.addEventListener("input", (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    simulator.horizontalViewAngle = val;
    document.getElementById("angleValue")!.textContent = val + "°";
  });

  document
    .getElementById("verticalViewAngle")!
    .addEventListener("input", (e) => {
      const val = parseInt((e.target as HTMLInputElement).value, 10);
      simulator.verticalViewAngle = val;
      document.getElementById("verticalAngleValue")!.textContent = val + "°";
    });

  document.getElementById("crosstalk")!.addEventListener("input", (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    simulator.crosstalk = val;
    document.getElementById("crosstalkValue")!.textContent = String(val);
  });

  document.getElementById("saturation")!.addEventListener("input", (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    simulator.saturation = val;
    document.getElementById("saturationValue")!.textContent = String(val);
  });

  document.getElementById("blackLevel")!.addEventListener("input", (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    simulator.backlightBleed = Math.floor((val / 100) * 35);
    document.getElementById("blackLevelValue")!.textContent = String(val);
  });

  document.getElementById("unevenBacklight")!.addEventListener("input", (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    simulator.unevenBacklightBleed = val;
    document.getElementById("unevenBacklightValue")!.textContent = String(val);
  });

  document.getElementById("backlightKelvin")!.addEventListener("input", (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    simulator.backlightKelvin = val;
    document.getElementById("backlightKelvinValue")!.textContent = String(val);
  });

  document.getElementById("enableDither")!.addEventListener("change", (e) => {
    simulator.enableDither = (e.target as HTMLInputElement).checked;
  });

  document
    .getElementById("enableMatrixOverlay")!
    .addEventListener("change", (e) => {
      simulator.enableMatrixOverlay = (e.target as HTMLInputElement).checked;
    });

  document
    .getElementById("enablePixelGrid")!
    .addEventListener("change", (e) => {
      simulator.enablePixelGrid = (e.target as HTMLInputElement).checked;
    });

  document
    .getElementById("enableSimulation")!
    .addEventListener("change", (e) => {
      simulator.enableSimulation = (e.target as HTMLInputElement).checked;
      const wrapper = canvas.parentElement!;
      if (simulator.enableSimulation) {
        canvas.classList.remove("no-effects");
        wrapper.classList.remove("no-effects");
      } else {
        canvas.classList.add("no-effects");
        wrapper.classList.add("no-effects");
      }
    });

  document.getElementById("showBezel")!.addEventListener("change", (e) => {
    const bezel = document.getElementById("laptopBezel")!;
    if ((e.target as HTMLInputElement).checked) {
      bezel.classList.remove("hidden");
    } else {
      bezel.classList.add("hidden");
    }
  });
});
