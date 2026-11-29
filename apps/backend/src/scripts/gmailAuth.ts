import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { google } from "googleapis";
import { env } from "../config/env.js";

const REDIRECT_URI = "http://127.0.0.1:4001/callback";
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
];

function saveRefreshTokenToEnv(refreshToken: string): boolean {
  const envPath = path.resolve(process.cwd(), "../../.env");
  if (!fs.existsSync(envPath)) return false;
  const content = fs.readFileSync(envPath, "utf8");
  const updated = /^GMAIL_REFRESH_TOKEN=.*$/m.test(content)
    ? content.replace(
        /^GMAIL_REFRESH_TOKEN=.*$/m,
        `GMAIL_REFRESH_TOKEN=${refreshToken}`,
      )
    : `${content.trimEnd()}\nGMAIL_REFRESH_TOKEN=${refreshToken}\n`;
  fs.writeFileSync(envPath, updated, "utf8");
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
          ? "<h2>Gmail OAuth complete!</h2><p>GMAIL_REFRESH_TOKEN was saved automatically to .env. You can close this tab.</p>"
          : "<h2>Gmail OAuth complete!</h2><p>Copy the refresh token from your terminal into .env and close this tab.</p>",
      );
      if (saved) {
        console.log("\nSaved GMAIL_REFRESH_TOKEN automatically to .env!\n");
      } else {
        console.log("\nAdd this to your .env file:");
        console.log(`GMAIL_REFRESH_TOKEN=${refreshToken}\n`);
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
    console.log("1. Open this URL in Chrome and sign in with mrokonu040@gmail.com:\n");
    console.log(authUrl);
    console.log("\n2. Waiting for Google OAuth callback on http://127.0.0.1:4001/callback ...");
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
