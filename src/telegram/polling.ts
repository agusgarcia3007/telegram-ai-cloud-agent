import type { TelegramClient } from "./api";
import type { TelegramUpdate } from "./types";
import type { Store } from "../store/db";
import { log, errorMessage } from "../logger";

const LONG_POLL_SEC = 30;
const MAX_BACKOFF_MS = 30_000;

/** Long polling con el offset persistido, para no reprocesar nada al reiniciar. */
export class Poller {
  private stopped = false;

  constructor(
    private readonly telegram: TelegramClient,
    private readonly store: Store,
    private readonly onUpdate: (update: TelegramUpdate) => void,
  ) {}

  stop(): void {
    this.stopped = true;
  }

  async start(): Promise<void> {
    let backoff = 1000;

    while (!this.stopped) {
      try {
        const updates = await this.telegram.getUpdates(this.store.getOffset(), LONG_POLL_SEC);
        backoff = 1000;

        for (const update of updates) {
          // Confirmamos el offset antes de procesar: un mensaje que rompe el handler
          // no puede quedar reintentándose para siempre.
          this.store.setOffset(update.update_id + 1);
          try {
            this.onUpdate(update);
          } catch (error) {
            log.error("update falló", { updateId: update.update_id, error: errorMessage(error) });
          }
        }
      } catch (error) {
        if (this.stopped) break;
        log.warn("getUpdates falló", { error: errorMessage(error), backoff });
        await Bun.sleep(backoff);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }
}
