// Writes the Open Graph cards as standalone 1200×630 HTML pages into the given
// directory. Each card is then captured as a PNG into public/og/ with a browser
// at a 1200×630 viewport. The detector drawing is the real event renderer
// applied to a demo session, so the cards show the product, not an illustration.
//
//   npx tsx scripts/og-cards.ts <out-dir>

import fs from "node:fs";
import path from "node:path";
import { getDemoSession } from "../../src/server/demo";
import { eventFromDetail } from "../../dashboard/src/event/model";
import { layoutEvent } from "../../dashboard/src/event/layout";
import { eventSvg } from "../../dashboard/src/event/svg";

const out = process.argv[2];
if (!out) throw new Error("usage: og-cards.ts <out-dir>");
fs.mkdirSync(out, { recursive: true });

const fontDir = path.resolve("node_modules/@fontsource-variable");
for (const [pkg, file] of [
  ["saira", "saira-latin-wdth-normal.woff2"],
  ["martian-mono", "martian-mono-latin-wdth-normal.woff2"],
] as const) {
  fs.copyFileSync(path.join(fontDir, pkg, "files", file), path.join(out, file));
}

const detail = getDemoSession("demo-0031");
if (!detail) throw new Error("missing demo session");
const event = eventFromDetail(detail);
const svg = eventSvg(event, layoutEvent(event), { title: "Skry event display" });

const cards = [
  { name: "skry", title: "Every agent session, scored.", sub: "Tests, types and lint before and after a coding agent works. One deterministic score from 0 to 100." },
  { name: "docs", title: "Skry documentation", sub: "Quickstart, scoring rules, CLI reference, CI gate, architecture and benchmarks." },
];

for (const c of cards) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:Saira;src:url(saira-latin-wdth-normal.woff2) format("woff2");font-weight:100 900;font-stretch:50% 125%}
@font-face{font-family:Martian;src:url(martian-mono-latin-wdth-normal.woff2) format("woff2");font-weight:100 800}
*{box-sizing:border-box;margin:0}
html,body{width:1200px;height:630px;background:#0b0a09;overflow:hidden}
body{position:relative;font-family:Saira,sans-serif;color:#ede6d6}
.copy{position:absolute;left:72px;top:72px;bottom:72px;width:600px;display:flex;flex-direction:column}
.brand{display:flex;align-items:center;gap:14px;font-variation-settings:"wdth" 125;font-weight:650;font-size:24px;letter-spacing:.22em}
h1{margin-top:auto;font-variation-settings:"wdth" 125;font-weight:700;font-size:${c.name === "docs" ? 58 : 76}px;line-height:1.02;letter-spacing:.01em;text-transform:uppercase}
p{margin-top:28px;font-size:24px;line-height:1.45;color:#bdb4a2;max-width:600px}
.url{margin-top:32px;font-family:Martian,monospace;font-size:17px;color:#e2b33c}
.det{position:absolute;right:-110px;top:50%;width:640px;height:640px;transform:translateY(-50%)}
.det svg{width:100%;height:100%}
.rule{position:absolute;left:72px;right:72px;bottom:0;height:4px;background:#e2b33c}
</style></head><body>
<div class="det">${svg}</div>
<div class="copy">
<div class="brand"><svg width="34" height="34" viewBox="0 0 32 32" fill="none"><circle cx="16" cy="16" r="12.5" stroke="#e2b33c" stroke-width="2"/><circle cx="16" cy="16" r="5" stroke="#e2b33c" stroke-width="2"/><path d="M16 16c3-1.1 6.6-4.6 9-9" stroke="#f0533e" stroke-width="2.2" stroke-linecap="round"/><circle cx="16" cy="16" r="1.8" fill="#ede6d6"/></svg>SKRY</div>
<h1>${c.title}</h1>
<p>${c.sub}</p>
<div class="url">agent-lens-one.vercel.app</div>
</div>
<div class="rule"></div>
</body></html>`;
  fs.writeFileSync(path.join(out, `${c.name}.html`), html);
}
console.log(`wrote ${cards.length} cards to ${out}`);
