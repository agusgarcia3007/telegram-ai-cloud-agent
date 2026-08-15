import { Elysia } from "elysia";
import { Batcher } from "./ingest/batcher";
import { normalize } from "./ingest/normalize";
import { MediaError } from "./ingest/media";
import { CodexAgent } from "./execute/codex";
import { TaskQueue } from "./execute/queue";
import { TaskRunner, type TaskInput } from "./execute/runner";
import { handleBridgeCall, NotifyBridge } from "./mcp/bridge";
import { Store } from "./store/db";
import { TelegramClient, escapeHtml } from "./telegram/api";
import { Poller } from "./telegram/polling";
import type { TelegramCallbackQuery, TelegramMessage, TelegramUpdate } from "./telegram/types";
import { createTranscriber, TranscriptionUnavailable } from "./transcribe/index";
import { needsConfirmation, triage, TriageError } from "./triage/index";
import { projectBySlug, projectForChat, type Config, type ProjectConfig } from "./config";
import type { IncomingRequest, TriageResult } from "./types";
import { log, errorMessage } from "./logger";

const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

function newTaskId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/** /health para supervisar el proceso y /bridge/* para las tools del MCP. Solo loopback. */
function buildServer(bridge: NotifyBridge, stats: () => { running: number; queued: number }) {
  return new Elysia()
    .get("/health", () => ({ ok: true, ...stats() }))
    .post("/bridge/:tool", async ({ params, headers, body, set }) => {
      const token = headers["x-mandado-token"] ?? null;
      const payload = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const { status, payload: result } = await handleBridgeCall(bridge, params.tool, token, payload);
      set.status = status;
      return result;
    });
}

export class Mandado {
  private readonly store: Store;
  private readonly telegram: TelegramClient;
  private readonly bridge: NotifyBridge;
  private readonly queue: TaskQueue;
  private readonly batcher: Batcher;
  private readonly poller: Poller;
  private readonly server: ReturnType<typeof buildServer>;
  private port = 0;

  constructor(private readonly config: Config) {
    this.store = new Store(config.dbPath);
    this.telegram = new TelegramClient(config.botToken);
    this.bridge = new NotifyBridge(this.telegram);

    const agent = new CodexAgent(config.codex.bin, config.codex.model);
    const transcriber = createTranscriber(config);

    const runner = new TaskRunner(
      config,
      this.store,
      this.telegram,
      agent,
      this.bridge,
      () => `http://127.0.0.1:${this.port}`,
    );
    this.queue = new TaskQueue(config.maxConcurrentTasks, runner, this.telegram, this.store);

    this.batcher = new Batcher(
      config.batchWindowSec * 1000,
      Math.max(config.batchWindowSec * 1000, 30_000),
      (_chatId, messages) => {
        void this.processBatch(messages, agent, transcriber).catch((error: unknown) => {
          log.error("el lote falló", { error: errorMessage(error) });
        });
      },
    );

    this.poller = new Poller(this.telegram, this.store, (update) => this.onUpdate(update));
    this.server = buildServer(this.bridge, () => ({
      running: this.queue.running,
      queued: this.queue.pending,
    }));
  }

  async start(): Promise<void> {
    const me = await this.telegram.getMe();
    const interrupted = this.store.markInterruptedTasks(Date.now());
    this.store.purgeStalePending(Date.now() - PENDING_TTL_MS);

    // Solo loopback: el bridge nunca se expone a la red.
    this.server.listen({ port: this.config.port, hostname: "127.0.0.1" });
    this.port = this.server.server?.port ?? this.config.port;

    log.info("mandado arriba", {
      bot: me.username,
      port: this.port,
      projects: this.config.projects.map((project) => project.slug),
      interrupted,
    });

    await this.poller.start();
  }

  async stop(): Promise<void> {
    this.poller.stop();
    this.batcher.clear();
    if (this.server.server !== null) await this.server.stop();
    this.store.close();
  }

  // ---- ruteo de updates ----

  private onUpdate(update: TelegramUpdate): void {
    if (update.callback_query) {
      void this.onCallback(update.callback_query).catch((error: unknown) => {
        log.error("callback falló", { error: errorMessage(error) });
      });
      return;
    }
    const message = update.message;
    if (!message) return;

    const userId = message.from?.id;
    if (userId === undefined || !this.config.allowedUserIds.includes(userId)) {
      // Silencio deliberado: responder confirmaría que el bot existe.
      log.warn("mensaje descartado, usuario fuera de la allowlist", {
        userId,
        chatId: message.chat.id,
        username: message.from?.username,
      });
      return;
    }

    if (this.handleCommand(message)) return;

    const correction = this.store.findAwaitingCorrection(message.chat.id);
    if (correction !== null && (message.text ?? "").trim().length > 0) {
      void this.applyCorrection(correction.id, (message.text ?? "").trim()).catch((error: unknown) => {
        log.error("la corrección falló", { error: errorMessage(error) });
      });
      return;
    }

    this.batcher.add(message);
  }

  private handleCommand(message: TelegramMessage): boolean {
    const text = (message.text ?? "").trim();
    if (!text.startsWith("/")) return false;

    const command = text.split(/[\s@]/)[0];
    const chatId = message.chat.id;

    if (command === "/start" || command === "/help") {
      void this.telegram.sendMessage(
        chatId,
        [
          "Mandame el pedido como te llegó: texto, audio, video o mensajes reenviados.",
          "Yo lo traduzco a una tarea, la corro en un worktree nuevo y te dejo un PR.",
          "",
          "Proyectos configurados:",
          ...this.config.projects.map(
            (project) => `• <b>${escapeHtml(project.slug)}</b> — ${escapeHtml(project.description || "sin descripción")}`,
          ),
          "",
          "/status — qué hay corriendo",
        ].join("\n"),
      );
      return true;
    }

    if (command === "/status") {
      void this.telegram.sendMessage(
        chatId,
        `⚙️ ${this.queue.running} corriendo · 🕓 ${this.queue.pending} en cola`,
      );
      return true;
    }

    return false;
  }

  // ---- pipeline principal ----

  private async processBatch(
    messages: TelegramMessage[],
    agent: CodexAgent,
    transcriber: ReturnType<typeof createTranscriber>,
  ): Promise<void> {
    const first = messages[0];
    if (!first) return;
    const chatId = first.chat.id;
    const userId = first.from?.id ?? 0;

    const used = this.store.recordAndCountHourly(userId, Date.now());
    if (used > this.config.rateLimitPerHour) {
      await this.telegram.sendMessage(
        chatId,
        `🛑 Llegaste al límite de ${this.config.rateLimitPerHour} pedidos por hora. Probá más tarde.`,
      );
      return;
    }

    let request: IncomingRequest;
    try {
      request = await normalize(messages, {
        telegram: this.telegram,
        transcriber,
        dataDir: this.config.dataDir,
      });
    } catch (error) {
      if (error instanceof TranscriptionUnavailable || error instanceof MediaError) {
        await this.telegram.sendMessage(chatId, `🎙 No puedo con ese audio: ${escapeHtml(errorMessage(error))}`);
        return;
      }
      log.error("normalize falló", { error: errorMessage(error) });
      await this.telegram.sendMessage(chatId, `⚠️ No pude leer el mensaje: ${escapeHtml(errorMessage(error))}`);
      return;
    }

    if (request.text.length === 0) {
      await this.telegram.sendMessage(chatId, "🤷 No encontré nada que hacer en ese mensaje.");
      return;
    }

    await this.triageAndDispatch(request, agent, null);
  }

  private async triageAndDispatch(
    request: IncomingRequest,
    agent: CodexAgent,
    correction: string | null,
  ): Promise<void> {
    const defaultProject = projectForChat(this.config, request.chatId);

    let outcome: Awaited<ReturnType<typeof triage>>;
    try {
      outcome = await triage(request, this.config, agent, defaultProject, correction);
    } catch (error) {
      const message = error instanceof TriageError ? error.message : errorMessage(error);
      await this.telegram.sendMessage(request.chatId, `⚠️ No pude entender el pedido: ${escapeHtml(message)}`);
      return;
    }

    if (needsConfirmation(outcome.result, this.config.triageMinConfidence)) {
      await this.askForConfirmation(request, outcome.result, outcome.project);
      return;
    }
    await this.dispatch(request, outcome.result, outcome.project);
  }

  private summary(result: TriageResult, project: ProjectConfig): string {
    const acceptance =
      result.acceptance.length > 0
        ? `\n\n<b>Criterios</b>\n${result.acceptance.map((item) => `• ${escapeHtml(item)}`).join("\n")}`
        : "";
    return (
      `<b>${escapeHtml(project.slug)}</b> · ${result.intent} · confianza ${percent(result.confidence)}\n\n` +
      `${escapeHtml(result.spec)}${acceptance}`
    );
  }

  private async askForConfirmation(
    request: IncomingRequest,
    result: TriageResult,
    project: ProjectConfig,
  ): Promise<void> {
    const pendingId = request.id;
    const message = await this.telegram.sendMessage(
      request.chatId,
      `🤔 Entendí esto:\n\n${this.summary(result, project)}\n\n¿Lo hago?`,
      {
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "Dale", callback_data: `t:ok:${pendingId}` },
              { text: "Cancelar", callback_data: `t:no:${pendingId}` },
              { text: "Corregir", callback_data: `t:fix:${pendingId}` },
            ],
          ],
        },
      },
    );

    this.store.createPending({
      id: pendingId,
      chat_id: request.chatId,
      user_id: request.userId,
      message_id: message.message_id,
      state: "awaiting_confirm",
      request_json: JSON.stringify(request),
      triage_json: JSON.stringify(result),
      created_at: Date.now(),
    });
  }

  private async dispatch(
    request: IncomingRequest,
    result: TriageResult,
    project: ProjectConfig,
  ): Promise<void> {
    const task: TaskInput = {
      id: newTaskId(),
      chatId: request.chatId,
      userId: request.userId,
      project,
      triage: result,
    };

    this.store.createTask({
      id: task.id,
      chat_id: task.chatId,
      user_id: task.userId,
      project_slug: project.slug,
      status: "queued",
      spec: result.spec,
      branch: null,
      worktree: null,
      pr_url: null,
      error: null,
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
    });

    await this.queue.enqueue(task);
  }

  // ---- callbacks de los botones ----

  private async onCallback(query: TelegramCallbackQuery): Promise<void> {
    if (!this.config.allowedUserIds.includes(query.from.id)) {
      await this.telegram.answerCallbackQuery(query.id);
      return;
    }

    const data = query.data ?? "";
    const parts = data.split(":");

    if (parts[0] === "ask") {
      const askId = parts[1] ?? "";
      const index = Number(parts[2] ?? "-1");
      const answer = this.bridge.resolveAsk(askId, index);
      await this.telegram.answerCallbackQuery(query.id, answer ?? "esa pregunta ya venció");
      if (answer !== null && query.message) {
        await this.telegram.editMessage(
          query.message.chat.id,
          query.message.message_id,
          `❓ ${escapeHtml(query.message.text ?? "").replace(/^❓\s*/, "")}\n\n➡️ <b>${escapeHtml(answer)}</b>`,
        );
      }
      return;
    }

    if (parts[0] !== "t") {
      await this.telegram.answerCallbackQuery(query.id);
      return;
    }

    const action = parts[1] ?? "";
    const pendingId = parts[2] ?? "";
    const pending = this.store.getPending(pendingId);

    if (!pending) {
      await this.telegram.answerCallbackQuery(query.id, "ese pedido ya no está");
      if (query.message) await this.telegram.clearKeyboard(query.message.chat.id, query.message.message_id);
      return;
    }

    const request = JSON.parse(pending.request_json) as IncomingRequest;
    const result = JSON.parse(pending.triage_json) as TriageResult;
    const project = projectBySlug(this.config, result.project);

    if (action === "no") {
      this.store.deletePending(pendingId);
      await this.telegram.answerCallbackQuery(query.id, "cancelado");
      if (pending.message_id !== null) {
        await this.telegram.editMessage(pending.chat_id, pending.message_id, "🚫 Cancelado.");
      }
      return;
    }

    if (action === "fix") {
      this.store.setPendingState(pendingId, "awaiting_correction");
      await this.telegram.answerCallbackQuery(query.id, "contame qué corregir");
      if (pending.message_id !== null) {
        await this.telegram.editMessage(
          pending.chat_id,
          pending.message_id,
          `✏️ Mandame en un mensaje qué está mal y lo vuelvo a interpretar.\n\n${
            project ? this.summary(result, project) : escapeHtml(result.spec)
          }`,
        );
      }
      return;
    }

    if (action === "ok") {
      if (!project) {
        await this.telegram.answerCallbackQuery(query.id, "ese proyecto ya no existe en la config");
        return;
      }
      this.store.deletePending(pendingId);
      await this.telegram.answerCallbackQuery(query.id, "dale");
      if (pending.message_id !== null) {
        await this.telegram.clearKeyboard(pending.chat_id, pending.message_id);
      }
      await this.dispatch(request, result, project);
    }
  }

  private async applyCorrection(pendingId: string, correction: string): Promise<void> {
    const pending = this.store.getPending(pendingId);
    if (!pending) return;

    this.store.deletePending(pendingId);
    const request = JSON.parse(pending.request_json) as IncomingRequest;
    const agent = new CodexAgent(this.config.codex.bin, this.config.codex.model);

    await this.telegram.sendMessage(pending.chat_id, "🔁 Lo vuelvo a leer con tu corrección…");
    await this.triageAndDispatch(request, agent, correction);
  }
}
