import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { TelegramClient } from "../telegram/api";
import { escapeHtml } from "../telegram/api";
import type { InlineKeyboardMarkup } from "../telegram/types";
import { log, errorMessage } from "../logger";

interface TaskRoute {
  taskId: string;
  chatId: number;
  /** Los archivos que el agente puede mandar tienen que vivir acá adentro. */
  rootDir: string;
}

interface PendingAsk {
  taskId: string;
  chatId: number;
  messageId: number | null;
  options: string[];
  resolve: (answer: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

const ASK_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Corre dentro del proceso de mandado y es el único que toca el token del bot.
 * El agente habla con esto por loopback, autenticado con un token por tarea.
 */
export class NotifyBridge {
  private readonly routes = new Map<string, TaskRoute>();
  private readonly asks = new Map<string, PendingAsk>();

  constructor(private readonly telegram: TelegramClient) {}

  register(taskId: string, chatId: number, rootDir: string): string {
    const token = randomUUID();
    this.routes.set(token, { taskId, chatId, rootDir: resolve(rootDir) });
    return token;
  }

  unregister(token: string): void {
    const route = this.routes.get(token);
    this.routes.delete(token);
    if (!route) return;
    for (const [askId, ask] of this.asks) {
      if (ask.taskId === route.taskId) {
        clearTimeout(ask.timer);
        this.asks.delete(askId);
        ask.resolve("(la tarea terminó antes de que hubiera respuesta)");
      }
    }
  }

  private route(token: string | null): TaskRoute {
    const route = token === null ? undefined : this.routes.get(token);
    if (!route) throw new Error("token inválido");
    return route;
  }

  async notify(token: string | null, text: string): Promise<void> {
    const route = this.route(token);
    await this.telegram.sendMessage(route.chatId, `🤖 ${escapeHtml(text)}`);
  }

  async notifyFile(token: string | null, path: string, caption?: string): Promise<void> {
    const route = this.route(token);
    const absolute = resolve(route.rootDir, path);
    if (!absolute.startsWith(`${route.rootDir}/`) && absolute !== route.rootDir) {
      throw new Error("solo puedo mandar archivos de adentro del worktree de la tarea");
    }
    await this.telegram.sendDocument(
      route.chatId,
      absolute,
      caption === undefined ? undefined : escapeHtml(caption),
    );
  }

  async ask(token: string | null, question: string, options: string[]): Promise<string> {
    const route = this.route(token);
    const choices = options.length > 0 ? options.slice(0, 8) : ["Sí", "No"];
    const askId = randomUUID().slice(0, 8);

    const markup: InlineKeyboardMarkup = {
      inline_keyboard: choices.map((option, index) => [
        { text: option.slice(0, 60), callback_data: `ask:${askId}:${index}` },
      ]),
    };

    const message = await this.telegram.sendMessage(
      route.chatId,
      `❓ <b>El agente pregunta</b>\n\n${escapeHtml(question)}`,
      { replyMarkup: markup },
    );

    return new Promise<string>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.asks.delete(askId);
        void this.telegram.clearKeyboard(route.chatId, message.message_id);
        resolvePromise("(nadie respondió a tiempo; seguí con el criterio más conservador)");
      }, ASK_TIMEOUT_MS);

      this.asks.set(askId, {
        taskId: route.taskId,
        chatId: route.chatId,
        messageId: message.message_id,
        options: choices,
        resolve: resolvePromise,
        timer,
      });
    });
  }

  /** Devuelve la opción elegida si el callback correspondía a un ask abierto. */
  resolveAsk(askId: string, optionIndex: number): string | null {
    const ask = this.asks.get(askId);
    if (!ask) return null;

    const answer = ask.options[optionIndex];
    if (answer === undefined) return null;

    clearTimeout(ask.timer);
    this.asks.delete(askId);

    if (ask.messageId !== null) {
      void this.telegram.clearKeyboard(ask.chatId, ask.messageId);
    }
    ask.resolve(answer);
    return answer;
  }

  hasAsk(askId: string): boolean {
    return this.asks.has(askId);
  }
}

interface BridgeRequestBody {
  text?: unknown;
  path?: unknown;
  caption?: unknown;
  question?: unknown;
  options?: unknown;
}

function stringField(body: BridgeRequestBody, key: "text" | "path" | "caption" | "question"): string | null {
  const value = body[key];
  return typeof value === "string" ? value : null;
}

/** Handler HTTP crudo: lo monta index.ts dentro de Elysia. */
export async function handleBridgeCall(
  bridge: NotifyBridge,
  tool: string,
  token: string | null,
  body: BridgeRequestBody,
): Promise<{ status: number; payload: { ok: boolean; result?: string; error?: string } }> {
  try {
    switch (tool) {
      case "notify": {
        const text = stringField(body, "text");
        if (text === null) return { status: 400, payload: { ok: false, error: "falta text" } };
        await bridge.notify(token, text);
        return { status: 200, payload: { ok: true, result: "mensaje enviado" } };
      }
      case "notify_file": {
        const path = stringField(body, "path");
        if (path === null) return { status: 400, payload: { ok: false, error: "falta path" } };
        const caption = stringField(body, "caption");
        await bridge.notifyFile(token, path, caption ?? undefined);
        return { status: 200, payload: { ok: true, result: "archivo enviado" } };
      }
      case "ask": {
        const question = stringField(body, "question");
        if (question === null) return { status: 400, payload: { ok: false, error: "falta question" } };
        const rawOptions = body.options;
        const options = Array.isArray(rawOptions)
          ? rawOptions.filter((item): item is string => typeof item === "string")
          : [];
        const answer = await bridge.ask(token, question, options);
        return { status: 200, payload: { ok: true, result: answer } };
      }
      default:
        return { status: 404, payload: { ok: false, error: `tool desconocida: ${tool}` } };
    }
  } catch (error) {
    log.warn("bridge falló", { tool, error: errorMessage(error) });
    return { status: 400, payload: { ok: false, error: errorMessage(error) } };
  }
}
