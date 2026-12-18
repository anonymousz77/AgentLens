import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // The public deployment serves the site at / and this demo under /app/.
  // The CLI serves the dashboard from its own root, where the router sends
  // every path to /app.
  // A Skry Cloud deployment serves the org dashboard under /app/ as well.
  base: mode === "demo" || mode === "cloud" ? "/app/" : "/",
  build: {
    // `--mode demo` (Vercel static build) emits a local ./dist; every other
    // mode keeps the default ../dist/dashboard consumed by the CLI static server.
    // `--mode cloud` writes into the Cloud package's static output.
    outDir: mode === "demo" ? "dist" : mode === "cloud" ? "../cloud/public/app" : "../dist/dashboard",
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
