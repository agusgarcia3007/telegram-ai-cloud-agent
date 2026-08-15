import { log } from "../logger";
import type { Agent, AgentEvent, AgentRunOptions, AgentRunResult, McpServerSpec } from "../agent/types";

interface CodexItem {
  id?: string;
  type: string;
  text?: string;
  command?: string;
  status?: string;
  exit_code?: number;
  aggregated_output?: string;
  changes?: Array<{ path?: string; kind?: string }>;
  server?: string;
  tool?: string;
  query?: string;
}

interface CodexEvent {
  type: string;
  item?: CodexItem;
  message?: string;
  error?: { message?: string };
}

function tomlString(value: string): string {
  return JSON.stringify(value); // TOML básico y JSON coinciden para strings simples
}

function tomlInlineTable(record: Record<string, string>): string {
  const entries = Object.entries(record).map(([key, value]) => `${key} = ${tomlString(value)}`);
  return `{ ${entries.join(", ")} }`;
}

function mcpConfigArgs(servers: McpServerSpec[]): string[] {
  const args: string[] = [];
  for (const server of servers) {
    args.push("-c", `mcp_servers.${server.name}.command=${tomlString(server.command)}`);
    args.push("-c", `mcp_servers.${server.name}.args=${JSON.stringify(server.args)}`);
    if (Object.keys(server.env).length > 0) {
      args.push("-c", `mcp_servers.${server.name}.env=${tomlInlineTable(server.env)}`);
    }
  }
  return args;
}

function firstLine(text: string, max = 160): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function toAgentEvent(event: CodexEvent): AgentEvent | null {
  if (event.type === "error") {
    return { kind: "error", text: event.message ?? "error del agente" };
  }
  if (event.type === "turn.failed") {
    return { kind: "error", text: event.error?.message ?? "el turno falló" };
  }
  const item = event.item;
  if (!item) return null;

  switch (item.type) {
    case "agent_message":
      return item.text ? { kind: "message", text: firstLine(item.text, 300) } : null;
    case "reasoning":
      return item.text ? { kind: "thinking", text: firstLine(item.text) } : null;
    case "command_execution":
      return item.command ? { kind: "command", text: firstLine(item.command) } : null;
    case "file_change": {
      const paths = (item.changes ?? []).map((change) => change.path ?? "?");
      if (paths.length === 0) return null;
      const shown = paths.slice(0, 3).join(", ");
      return {
        kind: "file_change",
        text: paths.length > 3 ? `${shown} (+${paths.length - 3})` : shown,
      };
    }
    case "mcp_tool_call":
      return { kind: "tool", text: `${item.server ?? "mcp"}.${item.tool ?? "?"}` };
    case "web_search":
      return item.query ? { kind: "search", text: item.query } : null;
    default:
      return null;
  }
}

export class CodexAgent implements Agent {
  readonly name = "codex";

  constructor(
    private readonly bin: string,
    private readonly model: string | null,
  ) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const args = ["exec", "--json", "-C", options.cwd];

    if (options.sandbox === "workspace-write") {
      // --approve-for-me es el equivalente no interactivo de --full-auto en Codex 0.147+:
      // sandbox workspace-write con revisión automática de las aprobaciones. Sin esto,
      // toda llamada a una tool MCP muere con "user cancelled MCP tool call".
      // Nunca danger-full-access.
      args.push("--approve-for-me");
      if (options.network) args.push("-c", "sandbox_workspace_write.network_access=true");
    } else {
      args.push("-s", options.sandbox);
    }

    if (this.model) args.push("-m", this.model);
    if (options.skipGitRepoCheck) args.push("--skip-git-repo-check");
    if (options.outputSchemaPath) args.push("--output-schema", options.outputSchemaPath);
    if (options.mcpServers && options.mcpServers.length > 0) {
      args.push(...mcpConfigArgs(options.mcpServers));
    }
    args.push("-");

    log.debug("codex exec", { cwd: options.cwd, sandbox: options.sandbox });

    const proc = Bun.spawn([this.bin, ...args], {
      cwd: options.cwd,
      stdin: new TextEncoder().encode(options.prompt),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, options.timeoutMs);

    const onAbort = (): void => {
      proc.kill("SIGKILL");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let finalMessage = "";
    let failure: string | null = null;
    let sawTurnCompleted = false;

    const stderrPromise = new Response(proc.stderr).text();

    try {
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (line.length === 0 || !line.startsWith("{")) continue;

          let event: CodexEvent;
          try {
            event = JSON.parse(line) as CodexEvent;
          } catch {
            continue;
          }

          if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) {
            finalMessage = event.item.text;
          }
          if (event.type === "turn.completed") sawTurnCompleted = true;
          if (event.type === "turn.failed") failure = event.error?.message ?? "el turno falló";
          if (event.type === "error") failure = event.message ?? "error del agente";

          if (options.onEvent && (event.type === "item.completed" || event.type === "error" || event.type === "turn.failed")) {
            const mapped = toAgentEvent(event);
            if (mapped) options.onEvent(mapped);
          }
        }
      }

      const exitCode = await proc.exited;
      const stderr = await stderrPromise;

      if (timedOut) {
        return { ok: false, finalMessage, error: "se pasó del límite de tiempo", timedOut: true, exitCode };
      }
      if (failure !== null) {
        return { ok: false, finalMessage, error: failure, timedOut: false, exitCode };
      }
      if (exitCode !== 0 || !sawTurnCompleted) {
        const detail = stderr.trim().split("\n").slice(-5).join("\n") || `codex salió con código ${exitCode}`;
        return { ok: false, finalMessage, error: detail, timedOut: false, exitCode };
      }
      return { ok: true, finalMessage, error: null, timedOut: false, exitCode };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}
