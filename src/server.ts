import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

async function main() {
  const config = loadConfig();
  const ctx = await buildApp(config);
  ctx.startBackgroundTasks();

  const shutdown = async (signal: string) => {
    ctx.app.log.info({ signal }, "Shutting down gracefully...");
    await ctx.closeAll();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await ctx.app.listen({ port: config.port, host: config.host });
  ctx.app.log.info(`Tomato Live listening on http://${config.host}:${config.port} (docs at /docs)`);
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
