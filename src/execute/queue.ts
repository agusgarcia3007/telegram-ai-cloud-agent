import type { TelegramClient } from "../telegram/api";
import { escapeHtml } from "../telegram/api";
import type { Store } from "../store/db";
import { log, errorMessage } from "../logger";
import type { TaskInput, TaskRunner } from "./runner";

/** Cola FIFO con concurrencia acotada. Las tareas encoladas avisan su posición. */
export class TaskQueue {
  private readonly waiting: TaskInput[] = [];
  private active = 0;

  constructor(
    private readonly limit: number,
    private readonly runner: TaskRunner,
    private readonly telegram: TelegramClient,
    private readonly store: Store,
  ) {}

  get pending(): number {
    return this.waiting.length;
  }

  get running(): number {
    return this.active;
  }

  async enqueue(task: TaskInput): Promise<void> {
    this.waiting.push(task);

    if (this.active >= this.limit) {
      const position = this.waiting.length;
      await this.telegram.sendMessage(
        task.chatId,
        `🕓 <b>${escapeHtml(task.project.slug)}</b> quedó en la cola, posición ${position}. ` +
          `Hay ${this.active} tarea${this.active === 1 ? "" : "s"} corriendo.`,
      );
    }

    this.pump();
  }

  private pump(): void {
    while (this.active < this.limit) {
      const next = this.waiting.shift();
      if (!next) return;

      this.active += 1;
      void this.runner
        .run(next)
        .catch((error: unknown) => {
          log.error("la cola atrapó un error", { taskId: next.id, error: errorMessage(error) });
          this.store.updateTask(next.id, {
            status: "failed",
            error: errorMessage(error),
            finished_at: Date.now(),
          });
        })
        .finally(() => {
          this.active -= 1;
          this.pump();
        });
    }
  }
}
