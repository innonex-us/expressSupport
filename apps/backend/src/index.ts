import cors from "@fastify/cors";
import Fastify from "fastify";
import { env } from "./config/env.js";
import { startSchedulers } from "./jobs/scheduler.js";
import { registerApiRoutes } from "./routes/api.js";
import { SupportWorkflowService } from "./services/supportWorkflow.js";

async function main(): Promise<void> {
  const app = Fastify({
    logger: true,
    bodyLimit: 15 * 1024 * 1024,
  });

  await app.register(cors, {
    origin: true,
  });

  const workflow = new SupportWorkflowService();
  await workflow.init();
  registerApiRoutes(app, workflow);
  startSchedulers(workflow, app.log);

  const shutdown = async () => {
    await app.close();
    await workflow.store.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await app.listen({
    port: env.PORT,
    host: env.HOST,
  });
}

main().catch((err) => {
  console.error("Failed to start ExpressSupports backend:", err);
  process.exit(1);
});
