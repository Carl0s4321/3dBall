import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// The Cloudflare plugin runs server.js inside the dev server, next to the page
export default defineConfig({ plugins: [react(), cloudflare()] });
