import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const envPath = path.join(rootDir, ".env");

if (!fs.existsSync(envPath)) {
  console.error(`Missing ${envPath}`);
  process.exit(1);
}

const parsed = dotenv.parse(fs.readFileSync(envPath, "utf8"));

// Also extract local Shopify CLI OAuth session if present so the Worker can auto-refresh Shopify tokens in D1
const shopifyStoreConfigCandidates = [
  path.join(rootDir, "shopify-config/shopify-cli-store-nodejs/config.json"),
  path.join(os.homedir(), "Library/Preferences/shopify-cli-store-nodejs/config.json"),
  path.join(os.homedir(), ".config/shopify-cli-store-nodejs/config.json"),
];

for (const candidate of shopifyStoreConfigCandidates) {
  if (!fs.existsSync(candidate)) continue;
  try {
    const raw = JSON.parse(fs.readFileSync(candidate, "utf8"));
    const firstStoreEntry = Object.values(raw)[0];
    if (firstStoreEntry && typeof firstStoreEntry === "object" && "sessionsByUserId" in firstStoreEntry) {
      const sess = Object.values(firstStoreEntry.sessionsByUserId)[0];
      if (sess && typeof sess === "object" && "accessToken" in sess) {
        parsed.SHOPIFY_OAUTH_SESSION_JSON = JSON.stringify({
          store: sess.store,
          clientId: sess.clientId,
          accessToken: sess.accessToken,
          refreshToken: sess.refreshToken,
          expiresAt: sess.expiresAt,
        });
        console.log(`Loaded Shopify OAuth session from ${path.basename(path.dirname(candidate))}`);
        break;
      }
    }
  } catch {
    // ignore malformed session file
  }
}

const SECRET_KEYS = [
  "API_SECRET",
  "NVIDIA_API_KEY",
  "NOTION_TOKEN",
  "SHOPIFY_ADMIN_TOKEN",
  "SHOPIFY_OAUTH_SESSION_JSON",
  "GMAIL_APP_PASSWORD",
  "GMAIL_CLIENT_ID",
  "GMAIL_CLIENT_SECRET",
  "GMAIL_REFRESH_TOKEN",
  "OUTLOOK_CLIENT_ID",
  "OUTLOOK_CLIENT_SECRET",
  "OUTLOOK_REFRESH_TOKEN",
];

let uploaded = 0;
for (const key of SECRET_KEYS) {
  const val = (parsed[key] ?? "").trim();
  if (!val) continue;

  console.log(`Uploading secret: ${key}...`);
  const res = spawnSync("npx", ["wrangler", "secret", "put", key], {
    cwd: path.resolve(import.meta.dirname, ".."),
    input: val,
    encoding: "utf8",
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (res.status !== 0) {
    console.error(`Failed uploading secret ${key}`);
    process.exit(res.status ?? 1);
  }
  uploaded += 1;
}

console.log(`Successfully synced ${uploaded} secret(s) to Cloudflare Worker.`);
