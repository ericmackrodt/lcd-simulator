/**
 * LCD Simulator library: WASM-backed canvas runner, types, and optional TS simulator.
 */

export { ColorDepth, LCDSimulator, MonitorType } from "./lcd-simulator";
export { processImageData, wasmReady } from "./wasm-worker-client";
