import { join } from "node:path";
import type { Agent } from "../agent/types";
import type { Config, ProjectConfig } from "../config";
import type { TelegramClient } from "../telegram/api";
import { escapeHtml } from "../telegram/api";
import type { NotifyBridge } from "../mcp/bridge";
import type { Store } from "../store/db";
import type { TriageResult } from "../types";
import { log, errorMessage } from "../logger";
import { run } from "../util/proc";
import { buildExecutePrompt } from "./prompt";
import { ProgressReporter } from "./progress";
import { createWorktree, removeWorktree, type Worktree } from "./worktree";

const MCP_ENTRY = join(import.meta.dir, "..", "mcp", "stdio.ts");
const PR_URL = /https:\/\/[^\s<>"')]+\/pull\/\d+/;

export interface TaskInput {
  id: string;
  chatId: number;
  userId: number;
  project: ProjectConfig;
  triage: TriageResult;
}

export interface TaskOutcome {
  ok: boolean;
  prUrl: string | null;
  worktreePath: string | null;
  error: string | null;
  timedOut: boolean;
}

async function findPrUrl(worktree: Worktree, finalMessage: string): Promise<string | null> {
  const fromMessage = finalMessage.match(PR_URL);
  if (fromMessage) return fromMessage[0];

  const viewed = await run(["gh", "pr", "view", "--json", "url", "-q", ".url"], {
    cwd: worktree.path,
    timeoutMs: 30_000,
  });
  const url = viewed.stdout.trim();
  return viewed.code === 0 && url.startsWith("http") ? url : null;
}

export class TaskRunner {
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly telegram: TelegramClient,
    private readonly agent: Agent,
    private readonly bridge: NotifyBridge,
    private readonly bridgeUrl: () => string,
  ) {}

  async run(task: TaskInput): Promise<TaskOutcome> {
    this.store.updateTask(task.id, { status: "running", started_at: Date.now() });

    const progress = new ProgressReporter(
      this.telegram,
      task.chatId,
      this.config.streamMode,
      `${task.project.slug} · ${task.id}`,
    );

    let worktree: Worktree | null = null;
    let token: string | null = null;

    try {
      worktree = await createWorktree(
        task.project.path,
        this.config.worktreesDir,
        task.id,
        task.project.base,
      );
      this.store.updateTask(task.id, { worktree: worktree.path, branch: worktree.branch });

      token = this.bridge.register(task.id, task.chatId, worktree.path);
      await progress.start();

      const result = await this.agent.run({
        prompt: buildExecutePrompt(task.triage, task.project, worktree.branch, task.id),
        cwd: worktree.path,
        sandbox: "workspace-write",
        network: true,
        timeoutMs: this.config.taskTimeoutSec * 1000,
        onEvent: (event) => progress.push(event),
        mcpServers: [
          {
            name: "mandado",
            command: process.execPath,
            args: ["run", MCP_ENTRY],
            env: { MANDADO_BRIDGE_URL: this.bridgeUrl(), MANDADO_TASK_TOKEN: token },
          },
        ],
      });

      if (!result.ok) {
        const status = result.timedOut ? "timeout" : "failed";
        this.store.updateTask(task.id, {
          status,
          error: result.error,
          finished_at: Date.now(),
        });
        await progress.finish(result.timedOut ? "⏱" : "❌");
        await this.reportFailure(task, result.error ?? "el agente falló", worktree.path, result.timedOut);
        return {
          ok: false,
          prUrl: null,
          worktreePath: worktree.path,
          error: result.error,
          timedOut: result.timedOut,
        };
      }

      const prUrl = await findPrUrl(worktree, result.finalMessage);
      if (prUrl === null) {
        this.store.updateTask(task.id, {
          status: "failed",
          error: "el agente terminó sin abrir PR",
          finished_at: Date.now(),
        });
        await progress.finish("⚠️");
        await this.reportFailure(
          task,
          "terminó sin abrir el PR. El trabajo quedó en el worktree.",
          worktree.path,
          false,
        );
        return {
          ok: false,
          prUrl: null,
          worktreePath: worktree.path,
          error: "sin PR",
          timedOut: false,
        };
      }

      this.store.updateTask(task.id, { status: "done", pr_url: prUrl, finished_at: Date.now() });
      await progress.finish("✅");
      await this.telegram.sendMessage(
        task.chatId,
        `✅ <b>${escapeHtml(task.project.slug)}</b>\n${escapeHtml(prUrl)}`,
      );

      await removeWorktree(worktree);
      this.store.updateTask(task.id, { worktree: null });
      return { ok: true, prUrl, worktreePath: null, error: null, timedOut: false };
    } catch (error) {
      const message = errorMessage(error);
      log.error("la tarea explotó", { taskId: task.id, error: message });
      this.store.updateTask(task.id, { status: "failed", error: message, finished_at: Date.now() });
      await progress.finish("❌");
      await this.reportFailure(task, message, worktree?.path ?? null, false);
      return {
        ok: false,
        prUrl: null,
        worktreePath: worktree?.path ?? null,
        error: message,
        timedOut: false,
      };
    } finally {
      if (token !== null) this.bridge.unregister(token);
    }
  }

  private async reportFailure(
    task: TaskInput,
    reason: string,
    worktreePath: string | null,
    timedOut: boolean,
  ): Promise<void> {
    const head = timedOut
      ? `⏱ <b>${escapeHtml(task.project.slug)}</b> se pasó de ${this.config.taskTimeoutSec}s y la corté.`
      : `❌ <b>${escapeHtml(task.project.slug)}</b> no llegó a PR.`;
    const detail = escapeHtml(reason.split("\n").slice(0, 6).join("\n"));
    const tail = worktreePath === null ? "" : `\n\nEl worktree quedó para que mires:\n<code>${escapeHtml(worktreePath)}</code>`;
    await this.telegram.sendMessage(task.chatId, `${head}\n\n${detail}${tail}`);
  }
}
