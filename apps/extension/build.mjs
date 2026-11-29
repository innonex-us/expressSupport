import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const distDir = path.resolve("dist");
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: {
    "background/serviceWorker": "src/background/serviceWorker.ts",
    "content/index": "src/content/index.ts",
    "popup/popup": "src/popup/popup.ts",
  },
  bundle: true,
  outdir: distDir,
  format: "esm",
  target: "chrome120",
  sourcemap: false,
  minify: false,
});

fs.copyFileSync("manifest.json", path.join(distDir, "manifest.json"));
fs.mkdirSync(path.join(distDir, "popup"), { recursive: true });
fs.copyFileSync("src/popup/popup.html", path.join(distDir, "popup/popup.html"));
fs.copyFileSync("src/popup/popup.css", path.join(distDir, "popup/popup.css"));

console.log("Built Chrome extension into apps/extension/dist");
