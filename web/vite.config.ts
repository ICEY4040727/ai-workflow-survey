import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import preact from "@preact/preset-vite";

const webDir = fileURLToPath(new URL(".", import.meta.url));
const rootDir = fileURLToPath(new URL("..", import.meta.url));

// Vite root is `web/`, but the shared framework-free core lives in `src/core/`.
// The alias is mirrored in tsconfig.json `paths` so Bun tests resolve identically.
export default defineConfig({
  root: webDir,
  plugins: [preact()],
  resolve: {
    alias: {
      "@core": fileURLToPath(new URL("../src/core", import.meta.url)),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: fileURLToPath(new URL("../dist", import.meta.url)),
    emptyOutDir: true,
  },
});