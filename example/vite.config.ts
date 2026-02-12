import { defineConfig } from "vite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Use library from source so dev picks up changes without building
      "lcd-sim": resolve(__dirname, "../src/index.ts"),
    },
  },
  server: {
    port: 1234,
  },
});
