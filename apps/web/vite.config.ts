import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// One build for both halves: the React app (static assets) and the gateway
// Worker (worker/index.ts, from wrangler.jsonc), via the Cloudflare plugin.
//
// Local `vite dev` / `vite preview` keep the AI binding local (live runs fail
// locally; recorded and baseline runs work). Set INCIDENTLENS_REMOTE_AI=1 to
// call the real Workers AI from local dev, which spends the account's neurons.
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    cloudflare({ remoteBindings: process.env.INCIDENTLENS_REMOTE_AI === "1" }),
  ],
  worker: { format: "es" },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1500,
    // Fonts stay files: the CSP allows fonts from this origin only, not data: URLs.
    assetsInlineLimit: (file: string) => (/\.woff2?$/.test(file) ? false : undefined),
  },
});
