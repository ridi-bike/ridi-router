// @ts-check
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";

// Fully static: the site is served by Cloudflare Workers static assets (see wrangler.jsonc).
export default defineConfig({
  site: "https://ridi.bike",
  trailingSlash: "ignore",
  build: { format: "directory" },
  vite: { plugins: [tailwindcss()] },
});
