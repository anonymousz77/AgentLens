import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // The public deployment serves the site at / and this demo under /app/.
  // The CLI serves the dashboard from its own root, where the router sends
  // every path to /app.
  base: mode === "demo" ? "/app/" : "/",
  build: {
    // `--mode demo` (Vercel static build) emits a local ./dist; every other
    // mode keeps the default ../dist/dashboard consumed by the CLI static server.
    outDir: mode === "demo" ? "dist" : "../dist/dashboard",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      // changeOrigin rewrites Host to the target, which the CLI's DNS-rebinding
      // guard requires (it only answers Host: localhost:<its own port>).
      "/api": { target: "http://localhost:4319", changeOrigin: true },
    },
  },
}));
