export type AgentEventKind =
  | "thinking"
  | "message"
  | "command"
  | "file_change"
  | "tool"
  | "search"
  | "error";

export interface AgentEvent {
  kind: AgentEventKind;
  /** Una línea corta, apta para mostrarle a un humano en Telegram. */
  text: string;
}

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AgentRunOptions {
  prompt: string;
  cwd: string;
  /** read-only para triage; workspace-write para ejecutar. Nunca danger-full-access. */
  sandbox: "read-only" | "workspace-write";
  timeoutMs: number;
  /** Permitir red dentro del sandbox (hace falta para git push / gh pr create). */
  network?: boolean;
  /** Ruta a un JSON Schema que fuerza la forma del mensaje final. */
  outputSchemaPath?: string;
  mcpServers?: McpServerSpec[];
  skipGitRepoCheck?: boolean;
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

export interface AgentRunResult {
  ok: boolean;
  /** Último mensaje del agente. Con outputSchemaPath, es JSON. */
  finalMessage: string;
  error: string | null;
  timedOut: boolean;
  exitCode: number;
}

/**
 * La v1 implementa solo Codex. La interfaz existe para que agregar otro agente
 * sea escribir una clase, no tocar el resto del sistema.
 */
export interface Agent {
  readonly name: string;
  run(options: AgentRunOptions): Promise<AgentRunResult>;
}
