import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  CreateEmailDraftSchema,
  ExecuteTicketActionSchema,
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
    aiModel: env.NVIDIA_MODEL,
    brandName: env.BRAND_NAME,
    agentName: env.AGENT_NAME,
    warehouseContacts: WAREHOUSE_CONTACTS,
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
        error: err instanceof Error ? err.message : String(err),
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

  app.post("/api/debug/zendesk-dom", async (request, reply) => {
    const outPath = path.resolve(process.cwd(), "./data/zendesk-dom-snapshot.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(request.body, null, 2), "utf8");
    return reply.send({ ok: true, savedTo: outPath });
  });
}
