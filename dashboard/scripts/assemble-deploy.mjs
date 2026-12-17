// Assembles the public deployment: the site at / and the demo dashboard at
// /app/. Run after `npm run build:demo` (dashboard/dist) and the site build
// (site/dist). Output: dashboard/deploy, which vercel.json serves.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardDist = path.resolve(here, "../dist");
const siteDist = path.resolve(here, "../../site/dist");
const out = path.resolve(here, "../deploy");

for (const [label, dir] of [["dashboard", dashboardDist], ["site", siteDist]]) {
  if (!fs.existsSync(path.join(dir, "index.html"))) {
    console.error(`assemble-deploy: ${label} build missing (${dir}/index.html)`);
    process.exit(1);
  }
}
if (fs.existsSync(path.join(siteDist, "app"))) {
  console.error("assemble-deploy: the site build already has an /app directory; refusing to overwrite it");
  process.exit(1);
}

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(siteDist, out, { recursive: true });
fs.cpSync(dashboardDist, path.join(out, "app"), { recursive: true });

let files = 0;
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(d, e.name));
    else files++;
  }
};
walk(out);
console.log(`assemble-deploy: ${files} files in ${path.relative(process.cwd(), out) || "."}`);
