# lcd-sim

LCD simulator **library** (WASM + TypeScript). The published package is the library; the `example/` app is just a demo.

## Structure

- **Library** (the package, main artifact): `src/`, `assembly/`
  - `src/wasm-init.ts`, `src/wasm-canvas-runner.ts`, `src/lcd-simulator.ts`, `src/utils.ts`, `src/index.ts`
  - `assembly/index.ts` (AssemblyScript → WASM)
- **Example** (separate app, demo only): `example/`
  - Has its own `package.json` and `vite.config.ts`; depends on the library via `lcd-sim: "link:.."` and uses library source from `../src` in dev.
  - `example/index.html`, `example/main.ts`, `example/static/`

## Scripts (from repo root)

- `yarn build` — **Main build.** Build optimized WASM, then build the library: `dist/index.js`, `dist/index.cjs`, `dist/index.d.ts`, `dist/main.wasm`.
- `yarn example` — Run the example app (dev server). Uses the library from `src/`; run `yarn asbuild` first if you need WASM.
- `yarn build:example` — Build optimized WASM, then build the example app (output in `example/dist/`).
- `yarn asbuild` — Compile AssemblyScript to `build/main.wasm` and copy to `static/` and `src/`.
- `yarn preview` — Preview the built example app (run from root; uses example’s preview).

## Library usage

After `yarn build`, consumers can use:

```ts
import { WasmCanvasRunner, MonitorType, ColorDepth } from "lcd-sim";
```

The package ships `dist/index.js` (ESM), `dist/index.cjs` (CJS), `dist/index.d.ts`, and `dist/main.wasm`.
