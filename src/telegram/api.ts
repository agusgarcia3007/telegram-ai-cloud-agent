import { log, errorMessage } from "../logger";
import type {
  InlineKeyboardMarkup,
  TelegramFile,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "./types";

const MAX_TEXT = 4096;

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly method: string,
    readonly code: number,
  ) {
    super(message);
  }
}

interface ApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function truncate(text: string, max = MAX_TEXT): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export class TelegramClient {
  private readonly base: string;

  constructor(private readonly token: string) {
    this.base = `https://api.telegram.org/bot${token}`;
  }

  private async call<T>(
    method: string,
    payload: Record<string, unknown>,
    attempt = 0,
  ): Promise<T> {
    const response = await fetch(`${this.base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await response.json()) as ApiResponse<T>;

    if (body.ok && body.result !== undefined) return body.result;

    const retryAfter = body.parameters?.retry_after;
    if (retryAfter !== undefined && attempt < 3) {
      log.warn("telegram rate limited", { method, retryAfter });
      await Bun.sleep(retryAfter * 1000);
      return this.call<T>(method, payload, attempt + 1);
    }
    if (response.status >= 500 && attempt < 3) {
      await Bun.sleep(1000 * (attempt + 1));
      return this.call<T>(method, payload, attempt + 1);
    }

    throw new TelegramError(
      body.description ?? `HTTP ${response.status}`,
      method,
      body.error_code ?? response.status,
    );
  }

  getMe(): Promise<TelegramUser> {
    return this.call<TelegramUser>("getMe", {});
  }

  getUpdates(offset: number, timeoutSec: number): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>("getUpdates", {
      offset,
      timeout: timeoutSec,
      allowed_updates: ["message", "callback_query"],
    });
  }

  sendMessage(
    chatId: number,
    text: string,
    options: { replyMarkup?: InlineKeyboardMarkup; replyTo?: number } = {},
  ): Promise<TelegramMessage> {
    return this.call<TelegramMessage>("sendMessage", {
      chat_id: chatId,
      text: truncate(text),
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: options.replyMarkup,
      reply_to_message_id: options.replyTo,
    });
  }

  /** Devuelve false si Telegram rechaza la edición (típicamente "message is not modified"). */
  async editMessage(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: InlineKeyboardMarkup,
  ): Promise<boolean> {
    try {
      await this.call<TelegramMessage | boolean>("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: truncate(text),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: replyMarkup,
      });
      return true;
    } catch (error) {
      log.debug("edit falló", { error: errorMessage(error) });
      return false;
    }
  }

  async clearKeyboard(chatId: number, messageId: number): Promise<void> {
    try {
      await this.call<TelegramMessage | boolean>("editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] },
      });
    } catch {
      // el mensaje puede haber sido borrado; no importa
    }
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    try {
      await this.call<boolean>("answerCallbackQuery", { callback_query_id: id, text });
    } catch (error) {
      log.debug("answerCallbackQuery falló", { error: errorMessage(error) });
    }
  }

  async sendDocument(chatId: number, filePath: string, caption?: string): Promise<void> {
    const file = Bun.file(filePath);
    if (!(await file.exists())) throw new Error(`No existe el archivo ${filePath}`);

    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (caption !== undefined) {
      form.set("caption", truncate(caption, 1024));
      form.set("parse_mode", "HTML");
    }
    form.set("document", file, filePath.split("/").pop() ?? "archivo");

    const response = await fetch(`${this.base}/sendDocument`, { method: "POST", body: form });
    const body = (await response.json()) as ApiResponse<TelegramMessage>;
    if (!body.ok) {
      throw new TelegramError(body.description ?? "sendDocument falló", "sendDocument", body.error_code ?? 0);
    }
  }

  async downloadFile(fileId: string, destination: string): Promise<void> {
    const info = await this.call<TelegramFile>("getFile", { file_id: fileId });
    if (info.file_path === undefined) throw new Error(`Telegram no devolvió file_path para ${fileId}`);

    const response = await fetch(`https://api.telegram.org/file/bot${this.token}/${info.file_path}`);
    if (!response.ok) throw new Error(`Descarga falló: HTTP ${response.status}`);
    await Bun.write(destination, response);
  }
}
