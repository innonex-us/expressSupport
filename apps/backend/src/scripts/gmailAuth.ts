import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { google } from "googleapis";
import { env } from "../config/env.js";

const REDIRECT_URI = "http://127.0.0.1:4001/callback";
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/spreadsheets",
];

function upsertEnvKey(content: string, key: string, value: string): string {
  const re = new RegExp(`^${key}=.*$`, "m");
  return re.test(content)
    ? content.replace(re, `${key}=${value}`)
    : `${content.trimEnd()}\n${key}=${value}\n`;
}

function saveRefreshTokenToEnv(refreshToken: string): boolean {
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "../../.env"),
  ];
  const envPath = candidates.find((p) => fs.existsSync(p));
  if (!envPath) return false;
  let content = fs.readFileSync(envPath, "utf8");
  content = upsertEnvKey(content, "GMAIL_REFRESH_TOKEN", refreshToken);
  content = upsertEnvKey(content, "GOOGLE_SHEETS_REFRESH_TOKEN", refreshToken);
  fs.writeFileSync(envPath, content, "utf8");
  return true;
}

async function main(): Promise<void> {
  if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
    console.error(
      "Missing GMAIL_CLIENT_ID or GMAIL_CLIENT_SECRET in .env. Add those first, then re-run.",
    );
    process.exit(1);
  }

  const oauth2 = new google.auth.OAuth2(
    env.GMAIL_CLIENT_ID,
    env.GMAIL_CLIENT_SECRET,
    REDIRECT_URI,
  );

  const authUrl = oauth2.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
  });

  const server = http.createServer(async (req, res) => {
    if (!req.url?.startsWith("/callback")) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const url = new URL(req.url, REDIRECT_URI);
    const code = url.searchParams.get("code");
    if (!code) {
      res.writeHead(400);
      res.end("Missing code parameter");
      return;
    }

    try {
      const { tokens } = await oauth2.getToken(code);
      const refreshToken = tokens.refresh_token ?? "";
      const saved = refreshToken ? saveRefreshTokenToEnv(refreshToken) : false;
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        saved
          ? "<h2>Google OAuth complete!</h2><p>GMAIL_REFRESH_TOKEN and GOOGLE_SHEETS_REFRESH_TOKEN were saved automatically to .env. You can close this tab.</p>"
          : "<h2>Google OAuth complete!</h2><p>Refresh token received. You can close this tab.</p>",
      );
      if (saved) {
        console.log("\nSaved GMAIL_REFRESH_TOKEN and GOOGLE_SHEETS_REFRESH_TOKEN automatically to .env!\n");
      } else {
        console.log("\nCould not locate .env file automatically.");
      }
    } catch (err) {
      res.writeHead(500);
      res.end("Token exchange failed");
      console.error("Token exchange error:", err);
    } finally {
      server.close();
    }
  });

  server.listen(4001, "127.0.0.1", () => {
    console.log("Opening Google OAuth consent page in your browser for mrokonu040@gmail.com (Gmail + Google Sheets)...");
    console.log("Waiting for callback on http://127.0.0.1:4001/callback ...");
    if (process.platform === "darwin") {
      execFile("open", [authUrl], () => undefined);
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
