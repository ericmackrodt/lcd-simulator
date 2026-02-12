import { defineConfig } from "vite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dts from "vite-plugin-dts";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  build: {
    lib: {
      entry: resolve(__dirname, "src/index.ts"),
      name: "LcdSim",
      fileName: "index",
      formats: ["es", "cjs"],
    },
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        assetFileNames: (assetInfo) =>
          assetInfo.name === "main.wasm"
            ? "main.wasm"
            : "[name]-[hash][extname]",
      },
    },
  },
  plugins: [
    dts({
      entryRoot: "src",
      outDir: "dist",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.spec.ts", "example"],
    }),
  ],
});
