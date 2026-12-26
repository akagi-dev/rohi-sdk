import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

// Everything is served from the origin of the page: no device address is ever fetched (BLE and USB are not network).
const CSP =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'";

// The dev server injects inline styles and an HMR socket, so the policy is only part of the built pages.
const csp = (): Plugin => ({
  name: "rohi-csp",
  apply: "build",
  transformIndexHtml: () => [
    { tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CSP }, injectTo: "head-prepend" },
  ],
});

// One build, two pages of the unified Pages site: /console/ (the workspace) and /flasher/ (the standalone installer).
// `dist` is copied into the site root, so the shared hashed assets live in /app/.
export default defineConfig({
  base: "/",
  plugins: [csp()],
  build: {
    outDir: "dist",
    assetsDir: "app",
    sourcemap: false,
    rollupOptions: {
      input: {
        console: resolve(import.meta.dirname, "console/index.html"),
        flasher: resolve(import.meta.dirname, "flasher/index.html"),
      },
    },
  },
  test: { include: ["src/**/*.test.{ts,tsx}"] },
});
