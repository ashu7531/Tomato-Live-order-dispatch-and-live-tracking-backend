import { createApp } from "./app.js";

async function main(): Promise<void> {
  const { app, db, cache, worker, config, close } = await createApp();

  // Start background async dispatch worker (never inside HTTP request handlers)
  worker.start(500);

  const server = app.listen(config.PORT, () => {
    console.log(
      `Tomato Live backend listening on http://localhost:${config.PORT} ` +
        `(db: ${db.dialect}, cache: ${cache.mode}, worker: running, docs: /docs, evalHooks: ${config.ENABLE_EVAL_HOOKS})`
    );
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await close();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
