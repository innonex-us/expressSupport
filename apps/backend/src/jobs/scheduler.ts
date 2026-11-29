import cron from "node-cron";
import type { FastifyBaseLogger } from "fastify";
import { env } from "../config/env.js";
import type { SupportWorkflowService } from "../services/supportWorkflow.js";

export function startSchedulers(
  workflow: SupportWorkflowService,
  logger: FastifyBaseLogger,
): void {
  if (!env.AUTO_SYNC_CRON_ENABLED) {
    logger.info("Background cron disabled (AUTO_SYNC_CRON_ENABLED=false). Use API triggers or enable in .env.");
    return;
  }

  cron.schedule(env.EMAIL_POLL_CRON, async () => {
    try {
      const result = await workflow.syncEmailsToTodos();
      logger.info({ result }, "Email-to-Todo cron completed");
    } catch (err) {
      logger.error({ err }, "Email-to-Todo cron failed");
    }
  });

  cron.schedule(env.DAILY_RECORD_CRON, async () => {
    try {
      const result = await workflow.syncDailyRecord();
      logger.info({ result }, "Daily support record cron completed");
    } catch (err) {
      logger.error({ err }, "Daily support record cron failed");
    }
  });

  logger.info(
    {
      emailPollCron: env.EMAIL_POLL_CRON,
      dailyRecordCron: env.DAILY_RECORD_CRON,
    },
    "Background cron jobs scheduled",
  );
}
