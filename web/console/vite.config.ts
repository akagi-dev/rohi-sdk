import { defineConfig, type Plugin } from "vitest/config";

// The address of the device is typed by the user, so any ws: / wss: origin may be contacted; nothing else may.
const CSP =
  "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'";

// The dev server injects inline styles and an HMR socket, so the policy is only part of the built page.
const csp = (): Plugin => ({
  name: "rohi-csp",
  apply: "build",
  transformIndexHtml: () => [
    { tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CSP }, injectTo: "head-prepend" },
  ],
});

// The Console is served under /console/ of the unified Pages site.
export default defineConfig({
  base: "/console/",
  plugins: [csp()],
  build: { outDir: "dist", sourcemap: false },
  test: { include: ["src/**/*.test.ts"] },
});
