import type { TelegramMessage } from "../telegram/types";

interface Batch {
  messages: TelegramMessage[];
  timer: ReturnType<typeof setTimeout>;
  firstAt: number;
}

/**
 * Un WhatsApp reenviado llega como N mensajes en milisegundos. Los juntamos en un
 * solo pedido: cada mensaje nuevo reinicia la ventana, con un techo duro para que
 * una catarata larga no postergue el flush para siempre.
 */
export class Batcher {
  private readonly batches = new Map<number, Batch>();

  constructor(
    private readonly windowMs: number,
    private readonly maxWindowMs: number,
    private readonly onFlush: (chatId: number, messages: TelegramMessage[]) => void,
  ) {}

  add(message: TelegramMessage): void {
    const chatId = message.chat.id;
    const now = Date.now();
    const existing = this.batches.get(chatId);

    if (!existing) {
      const batch: Batch = {
        messages: [message],
        firstAt: now,
        timer: setTimeout(() => this.flush(chatId), this.windowMs),
      };
      this.batches.set(chatId, batch);
      return;
    }

    existing.messages.push(message);
    clearTimeout(existing.timer);
    const remainingCap = this.maxWindowMs - (now - existing.firstAt);
    if (remainingCap <= 0) {
      this.flush(chatId);
      return;
    }
    existing.timer = setTimeout(() => this.flush(chatId), Math.min(this.windowMs, remainingCap));
  }

  private flush(chatId: number): void {
    const batch = this.batches.get(chatId);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.batches.delete(chatId);
    batch.messages.sort((a, b) => a.message_id - b.message_id);
    this.onFlush(chatId, batch.messages);
  }

  flushAll(): void {
    for (const chatId of [...this.batches.keys()]) this.flush(chatId);
  }

  clear(): void {
    for (const batch of this.batches.values()) clearTimeout(batch.timer);
    this.batches.clear();
  }
}
