import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { nitro } from "nitro/vite";
import viteReact from "@vitejs/plugin-react";

// Standalone TanStack Start config (no Lovable build wrapper).
// NITRO_PRESET picks the target: "cloudflare-module" for the Cloudflare Worker
// (set by .github/workflows/deploy-cloudflare.yml, deployed with wrangler.jsonc),
// otherwise the Node server for Railway (`node .output/server/index.mjs`).
// The `@` path alias comes from tsconfig `paths` via vite-tsconfig-paths.
export default defineConfig({
  resolve: {
    dedupe: [
      "react",
      "react-dom",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "@tanstack/react-query",
      "@tanstack/query-core",
    ],
  },
  plugins: [
    tailwindcss(),
    tsConfigPaths({ projects: ["./tsconfig.json"] }),
    // Redirect TanStack Start's server entry to src/server.ts (SSR error wrapper).
    tanstackStart({
      server: { entry: "server" },
    }),
    nitro({ preset: process.env["NITRO_PRESET"] ?? "node-server" }),
    viteReact(),
  ],
});
