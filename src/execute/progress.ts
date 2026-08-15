import type { TelegramClient } from "../telegram/api";
import { escapeHtml } from "../telegram/api";
import type { AgentEvent } from "../agent/types";
import type { StreamMode } from "../config";

const EDIT_INTERVAL_MS = 2500;
const MAX_LINES = 12;

const ICONS: Record<AgentEvent["kind"], string> = {
  thinking: "💭",
  message: "💬",
  command: "⚙️",
  file_change: "📝",
  tool: "🔧",
  search: "🔎",
  error: "⚠️",
};

/**
 * En modo live edita un único mensaje con el progreso. En minimal no manda nada
 * hasta el final: la conversación queda limpia.
 */
export class ProgressReporter {
  private readonly lines: string[] = [];
  private messageId: number | null = null;
  private lastEdit = 0;
  private pending = false;
  private flushing = false;
  private closed = false;

  constructor(
    private readonly telegram: TelegramClient,
    private readonly chatId: number,
    private readonly mode: StreamMode,
    private readonly header: string,
  ) {}

  async start(): Promise<void> {
    if (this.mode !== "live") return;
    const message = await this.telegram.sendMessage(this.chatId, this.render("⏳"));
    this.messageId = message.message_id;
    this.lastEdit = Date.now();
  }

  push(event: AgentEvent): void {
    if (this.mode !== "live" || this.closed) return;
    this.lines.push(`${ICONS[event.kind]} ${escapeHtml(event.text)}`);
    if (this.lines.length > MAX_LINES) this.lines.shift();
    this.pending = true;
    void this.maybeFlush();
  }

  private render(status: string): string {
    const body = this.lines.length > 0 ? this.lines.join("\n") : "arrancando…";
    return `${status} <b>${escapeHtml(this.header)}</b>\n\n${body}`;
  }

  private async maybeFlush(): Promise<void> {
    if (this.flushing || this.messageId === null) return;
    if (Date.now() - this.lastEdit < EDIT_INTERVAL_MS) return;

    this.flushing = true;
    this.pending = false;
    try {
      await this.telegram.editMessage(this.chatId, this.messageId, this.render("⏳"));
      this.lastEdit = Date.now();
    } finally {
      this.flushing = false;
    }
    if (this.pending) {
      setTimeout(() => void this.maybeFlush(), EDIT_INTERVAL_MS);
    }
  }

  /** Deja el mensaje de progreso en su estado final y deja de editarlo. */
  async finish(status: string): Promise<void> {
    this.closed = true;
    if (this.mode !== "live" || this.messageId === null) return;
    await this.telegram.editMessage(this.chatId, this.messageId, this.render(status));
  }
}
