import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

const workerDir = path.resolve(import.meta.dirname, "..");
const rootDir = path.resolve(workerDir, "../..");
const envPath = path.join(rootDir, ".env");

if (!fs.existsSync(envPath)) {
  console.error(`Missing ${envPath}`);
  process.exit(1);
}

const parsed = dotenv.parse(fs.readFileSync(envPath, "utf8"));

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
  "DATABASE_URL",
  "API_SECRET",
  "NVIDIA_API_KEY",
  "NOTION_TOKEN",
  "SHOPIFY_ADMIN_TOKEN",
  "SHOPIFY_CLIENT_SECRET",
  "SHOPIFY_OAUTH_SESSION_JSON",
  "GMAIL_APP_PASSWORD",
  "GMAIL_CLIENT_ID",
  "GMAIL_CLIENT_SECRET",
  "GMAIL_REFRESH_TOKEN",
  "GOOGLE_SHEETS_REFRESH_TOKEN",
  "OUTLOOK_CLIENT_ID",
  "OUTLOOK_CLIENT_SECRET",
  "OUTLOOK_REFRESH_TOKEN",
];

const secretsPayload = {};
for (const key of SECRET_KEYS) {
  const val = (parsed[key] ?? "").trim();
  if (val) secretsPayload[key] = val;
}

const tmpSecretsFile = path.join(workerDir, ".secrets.tmp.json");
fs.writeFileSync(tmpSecretsFile, JSON.stringify(secretsPayload, null, 2), {
  encoding: "utf8",
  mode: 0o600,
});

try {
  console.log(
    `Deploying Worker + ${Object.keys(secretsPayload).length} secret(s) via cf CLI...`,
  );
  const res = spawnSync(
    "npx",
    ["cf", "deploy", "--force", "--secrets-file", tmpSecretsFile],
    {
      cwd: workerDir,
      encoding: "utf8",
      stdio: "inherit",
    },
  );
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
} finally {
  fs.rmSync(tmpSecretsFile, { force: true });
}
