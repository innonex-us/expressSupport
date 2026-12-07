import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  CreateEmailDraftSchema,
  ExecuteTicketActionSchema,
  parseShopifyHttpError,
  sanitizeErrorText,
  ZendeskTicketPayloadSchema,
} from "@express-supports/shared";
import { env } from "../config/env.js";
import { WAREHOUSE_CONTACTS } from "../config/warehouseContacts.js";
import type { SupportWorkflowService } from "../services/supportWorkflow.js";

export function registerApiRoutes(
  app: FastifyInstance,
  workflow: SupportWorkflowService,
): void {
  app.addHook("onRequest", async (request, reply) => {
    if (!env.API_SECRET || request.url === "/health") {
      return;
    }
    const provided = request.headers["x-api-secret"];
    if (provided !== env.API_SECRET) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  app.get("/health", async () => ({
    ok: true,
    emailProvider: workflow.email.name,
    emailConfigured: workflow.email.isConfigured(),
    notionConfigured: workflow.notion.isConfigured(),
    nvidiaConfigured: Boolean(env.NVIDIA_API_KEY),
    shopifyConfigured: workflow.shopify.isConfigured(),
    shopifyStore: env.SHOPIFY_SHOP_DOMAIN || null,
    stockLocation: env.SHOPIFY_STOCK_LOCATION,
    aiModel: workflow.ai.isGatewayConfigured()
      ? env.NEON_AI_GATEWAY_MODEL
      : env.NVIDIA_MODEL,
    brandName: env.BRAND_NAME,
    agentName: env.AGENT_NAME,
    warehouseContacts: WAREHOUSE_CONTACTS,
    neon: {
      branch: env.NEON_BRANCH || null,
      postgresConfigured: Boolean(env.DATABASE_URL),
      authConfigured: workflow.neonAuth.isConfigured(),
      aiGatewayConfigured: workflow.ai.isGatewayConfigured(),
      objectStorageConfigured: workflow.neonStorage.isConfigured(),
      functionsConfigured: workflow.neonFunctions.isConfigured(),
      realtimeConfigured: workflow.neonRealtime.isConfigured(),
    },
  }));

  app.post("/api/tickets/analyze", async (request, reply) => {
    const parsed = ZendeskTicketPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid ticket payload",
        details: parsed.error.flatten(),
      });
    }
    const result = await workflow.analyzeTicket(parsed.data);
    return reply.send(result);
  });

  app.post("/api/tickets/analyze-stream", async (request, reply) => {
    const parsed = ZendeskTicketPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid ticket payload",
        details: parsed.error.flatten(),
      });
    }

    reply.hijack();
    const origin = request.headers.origin || "*";
    reply.raw.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": origin,
    });

    const writeEvent = (event: unknown) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`${JSON.stringify(event)}\n`);
      }
    };

    try {
      const result = await workflow.analyzeTicket(parsed.data, (progress) => {
        writeEvent(progress);
      });
      writeEvent({ type: "result", data: result });
    } catch (err) {
      request.log.error(
        { err, ticketId: parsed.data.ticketId },
        "analyze-stream failed",
      );
      writeEvent({
        type: "error",
        error: sanitizeErrorText(
          err instanceof Error ? err.message : String(err),
        ),
      });
    } finally {
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
  });

  app.post("/api/tickets/execute", async (request, reply) => {
    const parsed = ExecuteTicketActionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid action payload",
        details: parsed.error.flatten(),
      });
    }
    const result = await workflow.executeTicketAction(parsed.data);
    return reply.send(result);
  });

  app.post("/api/emails/sync-todos", async (_request, reply) => {
    const result = await workflow.syncEmailsToTodos();
    return reply.send(result);
  });

  app.post("/api/emails/draft", async (request, reply) => {
    const parsed = CreateEmailDraftSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid draft email payload",
        details: parsed.error.flatten(),
      });
    }
    const result = await workflow.createEmailDraft(parsed.data);
    return reply.send(result);
  });

  app.post("/api/records/daily", async (request, reply) => {
    const body = (request.body ?? {}) as { date?: string };
    const result = await workflow.syncDailyRecord(body.date);
    return reply.send(result);
  });

  app.get("/api/records/today", async () => {
    return workflow.getTodayMetrics();
  });

  app.get("/api/shopify/install", async (request, reply) => {
    if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_SHOP_DOMAIN) {
      return reply.code(400).send({
        error: "SHOPIFY_CLIENT_ID and SHOPIFY_SHOP_DOMAIN must be configured.",
      });
    }
    const host = request.headers.host || `${env.HOST}:${env.PORT}`;
    const proto =
      (request.headers["x-forwarded-proto"] as string | undefined) || "http";
    const redirectUri = `${proto}://${host}/api/shopify/callback`;
    const authUrl = new URL(
      `https://${env.SHOPIFY_SHOP_DOMAIN}/admin/oauth/authorize`,
    );
    authUrl.searchParams.set("client_id", env.SHOPIFY_CLIENT_ID);
    authUrl.searchParams.set("scope", env.SHOPIFY_SCOPES);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", crypto.randomUUID());
    return reply.redirect(authUrl.toString());
  });

  app.get("/api/shopify/callback", async (request, reply) => {
    const query = request.query as { code?: string; shop?: string };
    const code = query.code;
    const shop = query.shop || env.SHOPIFY_SHOP_DOMAIN;
    if (!code) {
      return reply.code(400).type("text/plain").send("Missing OAuth code.");
    }
    if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_CLIENT_SECRET) {
      return reply
        .code(500)
        .type("text/plain")
        .send("SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET not configured.");
    }
    const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: env.SHOPIFY_CLIENT_ID,
        client_secret: env.SHOPIFY_CLIENT_SECRET,
        code,
      }),
    });
    if (!tokenRes.ok) {
      const parsedErr = parseShopifyHttpError(
        tokenRes.status,
        await tokenRes.text(),
        tokenRes.headers.get("x-request-id"),
      );
      return reply
        .code(502)
        .type("text/plain")
        .send(`Token exchange failed (${parsedErr.status}): ${parsedErr.detail}`);
    }
    const json = (await tokenRes.json()) as { access_token?: string; scope?: string };
    if (!json.access_token) {
      return reply.code(502).type("text/plain").send("No access_token returned.");
    }
    await workflow.store.saveKvState("shopify_admin_token", json.access_token);
    workflow.shopify.setAccessToken(json.access_token);

    return reply.type("text/html").send(
      `<!doctype html><html><body style="font-family:system-ui;padding:32px;max-width:640px;margin:auto">
        <h2>Shopify App Connected: ${env.BRAND_NAME}</h2>
        <p>Store: <code>${shop}</code></p>
        <p>Permanent Admin API token saved to Postgres.</p>
        <p>Granted scopes: <code>${json.scope ?? ""}</code></p>
      </body></html>`,
    );
  });

  app.get("/api/google/auth", async (request, reply) => {
    if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
      return reply
        .code(500)
        .type("text/plain")
        .send("GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET not configured.");
    }
    const proto = request.headers["x-forwarded-proto"] || "http";
    const host = request.headers.host || `127.0.0.1:${env.PORT}`;
    const redirectUri = `${proto}://${host}/api/google/callback`;
    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", env.GMAIL_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set(
      "scope",
      "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.send",
    );
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "consent");
    return reply.redirect(authUrl.toString());
  });

  app.get("/api/google/callback", async (request, reply) => {
    const query = request.query as { code?: string };
    const code = query.code;
    if (!code) {
      return reply.code(400).type("text/plain").send("Missing OAuth code.");
    }
    if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
      return reply
        .code(500)
        .type("text/plain")
        .send("GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET not configured.");
    }
    const proto = request.headers["x-forwarded-proto"] || "http";
    const host = request.headers.host || `127.0.0.1:${env.PORT}`;
    const redirectUri = `${proto}://${host}/api/google/callback`;
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GMAIL_CLIENT_ID,
        client_secret: env.GMAIL_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) {
      return reply
        .code(502)
        .type("text/plain")
        .send(`Google OAuth failed (${tokenRes.status}): ${await tokenRes.text()}`);
    }
    const json = (await tokenRes.json()) as {
      refresh_token?: string;
      scope?: string;
    };
    if (!json.refresh_token) {
      return reply
        .code(502)
        .type("text/plain")
        .send("No refresh_token returned by Google.");
    }
    await workflow.store.saveKvState("google_sheets_refresh_token", json.refresh_token);
    return reply.type("text/html").send(
      `<!doctype html><html><body style="font-family:system-ui;padding:32px;max-width:640px;margin:auto">
        <h2>Google Sheets &amp; Gmail Connected</h2>
        <p>Refresh token saved to Postgres.</p>
        <p>Granted scopes: <code>${json.scope ?? ""}</code></p>
      </body></html>`,
    );
  });

  // Neon Postgres
  app.get("/api/neon/postgres/ping", async () => {
    return workflow.store.ping();
  });

  // Neon Auth
  app.get("/api/neon/auth/config", async () => {
    return workflow.neonAuth.getConfig();
  });

  app.get("/api/neon/auth/me", async (request, reply) => {
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return reply.code(401).send({ error: "Missing Bearer token" });
    }
    try {
      const user = await workflow.neonAuth.verifyToken(authHeader.slice(7));
      return reply.send({ ok: true, user });
    } catch (err) {
      return reply.code(401).send({
        error: "Invalid Neon Auth token",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Neon AI Gateway
  app.get("/api/neon/ai/models", async (_request, reply) => {
    try {
      const result = await workflow.ai.listGatewayModels();
      return reply.send(result);
    } catch (err) {
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Neon Object Storage
  app.post("/api/neon/storage/upload", async (request, reply) => {
    const body = (request.body ?? {}) as {
      key?: string;
      content?: string;
      contentType?: string;
    };
    if (!body.key || typeof body.content !== "string") {
      return reply.code(400).send({ error: "key and content are required" });
    }
    const result = await workflow.neonStorage.uploadObject(
      body.key,
      body.content,
      body.contentType ?? "text/plain",
    );
    return reply.send({ ok: true, ...result });
  });

  app.get("/api/neon/storage/list", async (request) => {
    const query = request.query as { prefix?: string };
    const objects = await workflow.neonStorage.listObjects(query.prefix ?? "");
    return { bucket: workflow.neonStorage.bucket, objects };
  });

  app.get("/api/neon/storage/url", async (request, reply) => {
    const query = request.query as { key?: string; expiresIn?: string };
    if (!query.key) {
      return reply.code(400).send({ error: "key query param is required" });
    }
    const expiresIn = query.expiresIn ? Number(query.expiresIn) : 3600;
    const url = await workflow.neonStorage.getPresignedDownloadUrl(
      query.key,
      expiresIn,
    );
    return reply.send({ key: query.key, url, expiresIn });
  });

  app.delete("/api/neon/storage/object", async (request, reply) => {
    const query = request.query as { key?: string };
    if (!query.key) {
      return reply.code(400).send({ error: "key query param is required" });
    }
    await workflow.neonStorage.deleteObject(query.key);
    return reply.send({ ok: true, deleted: query.key });
  });

  // Neon Functions
  app.get("/api/neon/functions/:slug", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    try {
      const result = await workflow.neonFunctions.invoke(slug, "/");
      return reply.send({ ok: result.status < 400, ...result });
    } catch (err) {
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Neon Realtime
  app.post("/api/neon/realtime/seal", async (request, reply) => {
    const body = (request.body ?? {}) as { limit?: number };
    const limit =
      typeof body.limit === "number" && body.limit > 0 && body.limit <= 100
        ? body.limit
        : 20;
    const sealed = await workflow.neonRealtime.sealRecentTickets(limit);
    return reply.send(sealed);
  });

  app.post("/api/debug/zendesk-dom", async (request, reply) => {
    const outPath = path.resolve(process.cwd(), "./data/zendesk-dom-snapshot.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(request.body, null, 2), "utf8");
    return reply.send({ ok: true, savedTo: outPath });
  });
}
