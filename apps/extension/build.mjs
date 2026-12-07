import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";
import { generateExtensionIcons } from "./generateIcons.mjs";

const distDir = path.resolve("dist");
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: {
    "background/serviceWorker": "src/background/serviceWorker.ts",
    "content/networkTap": "src/content/networkTap.ts",
    "content/index": "src/content/index.ts",
    "sidebar/sidebar": "src/sidebar/sidebar.ts",
  },
  bundle: true,
  outdir: distDir,
  format: "esm",
  target: "chrome120",
  sourcemap: false,
  minify: false,
});

generateExtensionIcons(path.join(distDir, "icons"));
fs.copyFileSync("manifest.json", path.join(distDir, "manifest.json"));
fs.mkdirSync(path.join(distDir, "sidebar"), { recursive: true });
fs.copyFileSync("src/sidebar/sidebar.html", path.join(distDir, "sidebar/sidebar.html"));
fs.copyFileSync("src/sidebar/sidebar.css", path.join(distDir, "sidebar/sidebar.css"));

console.log("Built Chrome extension (sidebar + SVG/PNG icons) into apps/extension/dist");
