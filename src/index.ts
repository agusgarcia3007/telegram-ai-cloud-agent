import { Mandado } from "./app";
import { loadConfig } from "./config";
import { log, errorMessage } from "./logger";

const config = await loadConfig().catch((error: unknown) => {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exit(1);
});

const app = new Mandado(config);

let stopping = false;
const shutdown = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  log.info("apagando", { signal });
  void app.stop().finally(() => process.exit(0));
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

try {
  await app.start();
} catch (error) {
  log.error("no pude arrancar", { error: errorMessage(error) });
  await app.stop().catch(() => undefined);
  process.exit(1);
}
