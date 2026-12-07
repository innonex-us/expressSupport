import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  CreateEmailDraftSchema,
  ExecuteTicketActionSchema,
  isShopifyError,
  parseShopifyHttpError,
  sanitizeErrorText,
  ZendeskTicketPayloadSchema,
} from "@express-supports/shared";
import { getWorkerConfig, WAREHOUSE_CONTACTS } from "./config.js";
import { WorkerSupportWorkflow } from "./services/workflow.js";

async function verifySecretTimingSafe(
  provided: string | undefined,
  expected: string,
): Promise<boolean> {
  if (!provided) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBuffer, y: ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

const app = new Hono<{ Bindings: Env }>();

app.use("*", cors({ origin: "*" }));

app.use("*", async (c, next) => {
  const start = Date.now();
  const path = new URL(c.req.url).pathname;
  const cfg = getWorkerConfig(c.env);

  if (cfg.apiSecret && path !== "/health") {
    const provided = c.req.header("x-api-secret");
    const ok = await verifySecretTimingSafe(provided, cfg.apiSecret);
    if (!ok) {
      return c.json({ error: "Unauthorized" }, 401);
    }
  }

  try {
    await next();
    console.log(
      JSON.stringify({
        message: "request completed",
        method: c.req.method,
        path,
        status: c.res.status,
        durationMs: Date.now() - start,
      }),
    );
  } catch (err) {
    const isShopify = isShopifyError(err);
    const errorMsg = isShopify
      ? err.message
      : sanitizeErrorText(err instanceof Error ? err.message : String(err));
    const statusCode = isShopify ? (err.reauthRequired ? 502 : 502) : 500;
    console.error(
      JSON.stringify({
        message: "request failed",
        method: c.req.method,
        path,
        error: errorMsg,
        ...(isShopify
          ? {
              code: err.code,
              reauthRequired: err.reauthRequired,
              shopifyStatus: err.status,
              requestId: err.requestId,
            }
          : {}),
      }),
    );
    return c.json(
      isShopify
        ? {
            error: errorMsg,
            code: err.code,
            reauthRequired: err.reauthRequired,
          }
        : { error: errorMsg },
      statusCode,
    );
  }
});

app.get("/health", (c) => {
  const workflow = new WorkerSupportWorkflow(c.env);
  const cfg = workflow.cfg;
  return c.json({
    ok: true,
    runtime: "cloudflare-workers",
    emailProvider: workflow.email.name,
    emailConfigured: workflow.email.isConfigured(),
    notionConfigured: workflow.notion.isConfigured(),
    nvidiaConfigured: Boolean(cfg.nvidiaApiKey),
    shopifyConfigured: workflow.shopify.isConfigured(),
    shopifyStore: cfg.shopifyShopDomain || null,
    stockLocation: cfg.shopifyStockLocation,
    aiModel: cfg.nvidiaModel,
    brandName: cfg.brandName,
    agentName: cfg.agentName,
    warehouseContacts: WAREHOUSE_CONTACTS,
  });
});

app.post("/api/tickets/analyze", async (c) => {
  const body = await c.req.json();
  const parsed = ZendeskTicketPayloadSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "Invalid ticket payload", details: parsed.error.flatten() },
      400,
    );
  }
  const workflow = new WorkerSupportWorkflow(c.env);
  const result = await workflow.analyzeTicket(parsed.data);
  return c.json(result);
});

app.post("/api/tickets/analyze-stream", async (c) => {
  const body = await c.req.json();
  const parsed = ZendeskTicketPayloadSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "Invalid ticket payload", details: parsed.error.flatten() },
      400,
    );
  }

  const workflow = new WorkerSupportWorkflow(c.env);
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  const writeEvent = async (event: unknown) => {
    await writer.write(encoder.encode(`${JSON.stringify(event)}\n`));
  };

  const streamTask = (async () => {
    try {
      const result = await workflow.analyzeTicket(parsed.data, (progress) => {
        void writeEvent(progress);
      });
      await writeEvent({ type: "result", data: result });
    } catch (err) {
      const errorMsg = isShopifyError(err)
        ? err.message
        : sanitizeErrorText(err instanceof Error ? err.message : String(err));
      console.error(
        JSON.stringify({
          message: "analyze-stream failed",
          ticketId: parsed.data.ticketId,
          error: errorMsg,
          ...(isShopifyError(err)
            ? {
                code: err.code,
                reauthRequired: err.reauthRequired,
                requestId: err.requestId,
              }
            : {}),
        }),
      );
      await writeEvent({
        type: "error",
        error: errorMsg,
      });
    } finally {
      await writer.close().catch(() => undefined);
    }
  })();

  c.executionCtx.waitUntil(streamTask);

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Access-Control-Allow-Origin": c.req.header("Origin") || "*",
    },
  });
});

app.post("/api/tickets/execute", async (c) => {
  const body = await c.req.json();
  const parsed = ExecuteTicketActionSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "Invalid action payload", details: parsed.error.flatten() },
      400,
    );
  }
  const workflow = new WorkerSupportWorkflow(c.env);
  const result = await workflow.executeTicketAction(parsed.data);
  return c.json(result);
});

app.post("/api/emails/draft", async (c) => {
  const body = await c.req.json();
  const parsed = CreateEmailDraftSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "Invalid draft email payload", details: parsed.error.flatten() },
      400,
    );
  }
  const workflow = new WorkerSupportWorkflow(c.env);
  const result = await workflow.createEmailDraft(parsed.data);
  return c.json(result);
});

app.post("/api/emails/sync-todos", async (c) => {
  const workflow = new WorkerSupportWorkflow(c.env);
  const result = await workflow.syncEmailsToTodos();
  return c.json(result);
});

app.get("/api/records/today", async (c) => {
  const workflow = new WorkerSupportWorkflow(c.env);
  return c.json(await workflow.getTodayMetrics());
});

app.post("/api/records/daily", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { date?: string };
  const workflow = new WorkerSupportWorkflow(c.env);
  return c.json(await workflow.syncDailyRecord(body.date));
});

app.get("/api/shopify/install", (c) => {
  const cfg = getWorkerConfig(c.env);
  if (!cfg.shopifyClientId || !cfg.shopifyShopDomain) {
    return c.json(
      { error: "SHOPIFY_CLIENT_ID and SHOPIFY_SHOP_DOMAIN must be configured." },
      400,
    );
  }
  const url = new URL(c.req.url);
  const redirectUri = `${url.origin}/api/shopify/callback`;
  const state = crypto.randomUUID();
  const authUrl = new URL(`https://${cfg.shopifyShopDomain}/admin/oauth/authorize`);
  authUrl.searchParams.set("client_id", cfg.shopifyClientId);
  authUrl.searchParams.set("scope", cfg.shopifyScopes);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  return c.redirect(authUrl.toString(), 302);
});

app.get("/api/shopify/callback", async (c) => {
  const cfg = getWorkerConfig(c.env);
  const url = new URL(c.req.url);
  const code = url.searchParams.get("code");
  const shop = url.searchParams.get("shop") || cfg.shopifyShopDomain;

  if (!code) {
    return c.text("Missing OAuth 'code' parameter from Shopify.", 400);
  }
  if (!cfg.shopifyClientId || !cfg.shopifyClientSecret) {
    return c.text("SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET not configured.", 500);
  }

  const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: cfg.shopifyClientId,
      client_secret: cfg.shopifyClientSecret,
      code,
    }),
  });

  if (!tokenRes.ok) {
    const parsedErr = parseShopifyHttpError(
      tokenRes.status,
      await tokenRes.text(),
      tokenRes.headers.get("x-request-id"),
    );
    console.error(
      JSON.stringify({
        event: "shopify_oauth_callback_failed",
        shop,
        status: parsedErr.status,
        code: parsedErr.code,
        detail: parsedErr.detail,
        requestId: parsedErr.requestId,
      }),
    );
    return c.text(
      `Shopify OAuth token exchange failed (${parsedErr.status}): ${parsedErr.detail}`,
      502,
    );
  }

  const json = (await tokenRes.json()) as {
    access_token?: string;
    scope?: string;
  };
  if (!json.access_token) {
    return c.text("Shopify did not return an access_token.", 502);
  }

  const workflow = new WorkerSupportWorkflow(c.env);
  await workflow.store.saveShopifyAdminToken(json.access_token);
  await workflow.store.clearShopifySession().catch(() => undefined);

  return c.html(
    `<!doctype html><html><body style="font-family:system-ui;padding:32px;max-width:640px;margin:auto">
      <h2>✅ Shopify App Connected: ${cfg.brandName}</h2>
      <p>Store: <code>${shop}</code></p>
      <p>Permanent Admin API token saved to NeonDB.</p>
      <p>Granted scopes: <code>${json.scope ?? ""}</code></p>
      <p>You can close this tab and use ExpressSupports AI now.</p>
    </body></html>`,
  );
});

app.get("/api/google/auth", (c) => {
  const cfg = getWorkerConfig(c.env);
  if (!cfg.gmailClientId || !cfg.gmailClientSecret) {
    return c.text("GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET are not configured.", 500);
  }
  const url = new URL(c.req.url);
  const redirectUri = `${url.origin}/api/google/callback`;
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", cfg.gmailClientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set(
    "scope",
    "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.send",
  );
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  return c.redirect(authUrl.toString());
});

app.get("/api/google/callback", async (c) => {
  const cfg = getWorkerConfig(c.env);
  const code = c.req.query("code");
  if (!code) {
    return c.text("Missing OAuth code from Google.", 400);
  }
  if (!cfg.gmailClientId || !cfg.gmailClientSecret) {
    return c.text("GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET are not configured.", 500);
  }
  const url = new URL(c.req.url);
  const redirectUri = `${url.origin}/api/google/callback`;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: cfg.gmailClientId,
      client_secret: cfg.gmailClientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) {
    return c.text(
      `Google OAuth token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`,
      502,
    );
  }
  const json = (await tokenRes.json()) as {
    refresh_token?: string;
    access_token?: string;
    scope?: string;
  };
  if (!json.refresh_token) {
    return c.text(
      "Google did not return a refresh_token. Revoke app access in your Google Account and retry /api/google/auth.",
      502,
    );
  }
  const workflow = new WorkerSupportWorkflow(c.env);
  await workflow.store.saveKvState("google_sheets_refresh_token", json.refresh_token);

  return c.html(
    `<!doctype html><html><body style="font-family:system-ui;padding:32px;max-width:640px;margin:auto">
      <h2>✅ Google Sheets &amp; Gmail Connected</h2>
      <p>Refresh token saved to NeonDB.</p>
      <p>Granted scopes: <code>${json.scope ?? ""}</code></p>
      <p>You can close this tab and use ExpressSupports AI now.</p>
    </body></html>`,
  );
});

app.get("/api/erp/status", (c) => {
  return c.json({
    configured: false,
    note: "Axiom ERP RemoteApp (.rdp) is a desktop client action; open Axiom erp.rdp locally via Windows App.",
  });
});

app.post("/api/erp/open", (c) => {
  return c.json(
    {
      error:
        "Backend is hosted on Cloudflare Workers — open your local 'Axiom erp.rdp' file directly in Windows App (order # copied to clipboard).",
    },
    400,
  );
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return Promise.resolve(app.fetch(request, env, ctx));
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const workflow = new WorkerSupportWorkflow(env);
    if (!workflow.cfg.autoSyncCronEnabled) return;

    const run = async () => {
      try {
        if (controller.cron.includes("23")) {
          await workflow.syncDailyRecord();
        } else {
          await workflow.syncEmailsToTodos();
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            message: "scheduled cron failed",
            cron: controller.cron,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    };
    ctx.waitUntil(run());
  },
} satisfies ExportedHandler<Env>;
