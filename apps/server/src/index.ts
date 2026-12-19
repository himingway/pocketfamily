import { buildServerApp } from "./app.js";
import { loadConfigFromEnv } from "./config.js";

async function main(): Promise<void> {
  const config = loadConfigFromEnv();
  const instance = await buildServerApp({ config, logger: true });

  instance.mediamtxApi.startPolling();
  instance.rtcProxy.startGc(15_000);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    instance.app.log.info(`Received ${signal}; shutting down gracefully`);
    const forceTimer = setTimeout(() => {
      instance.app.log.error("Graceful shutdown timed out; forcing exit");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    try {
      await instance.app.close();
      process.exit(0);
    } catch (err) {
      instance.app.log.error(err, "Error during graceful shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await instance.app.listen({ host: config.host, port: config.port });
  instance.app.log.info(
    `PocketFamily Control Server listening on ${config.host}:${config.port}`,
  );
}

main().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});
