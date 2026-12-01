import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  CreateEmailDraftSchema,
  ExecuteTicketActionSchema,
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
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        message: "request failed",
        method: c.req.method,
        path,
        error: errorMsg,
      }),
    );
    return c.json({ error: errorMsg }, 500);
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
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          message: "analyze-stream failed",
          ticketId: parsed.data.ticketId,
          error: errorMsg,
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
