import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";
import { fileURLToPath } from "node:url";

const fromHere = (p) => fileURLToPath(new URL(p, import.meta.url));

/** Code colours from the site palette: gold keywords and strings, ivory names, muted comments. */
const skryCode = {
  name: "skry",
  type: "dark",
  colors: { "editor.background": "#12110f", "editor.foreground": "#bdb4a2" },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#958c7b", fontStyle: "italic" } },
    { scope: ["keyword", "storage", "keyword.control"], settings: { foreground: "#e2b33c" } },
    { scope: ["string", "string.quoted"], settings: { foreground: "#f5d27a" } },
    { scope: ["constant.numeric", "constant.language"], settings: { foreground: "#c8743a" } },
    { scope: ["entity.name.function", "support.function", "entity.name.tag"], settings: { foreground: "#ede6d6" } },
    { scope: ["variable", "support.variable", "meta.object-literal.key", "entity.other.attribute-name"], settings: { foreground: "#ede6d6" } },
    { scope: ["punctuation", "meta.brace"], settings: { foreground: "#958c7b" } },
  ],
};

export default defineConfig({
  site: "https://agent-lens-one.vercel.app",
  // The demo dashboard is a separate app served under /app; keep it out of the sitemap.
  integrations: [sitemap({ filter: (page) => !page.includes("/404") })],
  build: { inlineStylesheets: "auto" },
  markdown: {
    shikiConfig: { theme: skryCode },
  },
  vite: {
    build: {
      // Never inline scripts into the HTML: the Content-Security-Policy (dashboard/vercel.json)
      // allows only same-origin script files. Other assets keep Vite's default limit.
      assetsInlineLimit: (filePath) => (filePath.endsWith(".js") ? false : undefined),
    },
    resolve: {
      alias: {
        // Shared with the dashboard: the event model, layout and renderers.
        "@event": fromHere("../dashboard/src/event"),
        // The CLI's own scoring engine and demo generator, run in the browser.
        "@skry": fromHere("../src"),
      },
    },
    server: { fs: { allow: [".."] } },
  },
});
