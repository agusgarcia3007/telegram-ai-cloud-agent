import { resolve, isAbsolute } from "node:path";

export type StreamMode = "live" | "minimal";
export type TranscriptionProvider = "deepgram" | "whisper" | "none";

export interface ProjectConfig {
  slug: string;
  path: string;
  base: string;
  description: string;
  chatIds: number[];
}

export interface Config {
  configPath: string;
  rootDir: string;
  dbPath: string;
  dataDir: string;
  worktreesDir: string;
  port: number;
  botToken: string;
  allowedUserIds: number[];
  streamMode: StreamMode;
  maxConcurrentTasks: number;
  batchWindowSec: number;
  rateLimitPerHour: number;
  taskTimeoutSec: number;
  triageMinConfidence: number;
  transcription: {
    provider: TranscriptionProvider;
    deepgramModel: string;
    whisperModel: string;
    language: string | null;
    deepgramApiKey: string | null;
    openaiApiKey: string | null;
  };
  codex: {
    bin: string;
    model: string | null;
  };
  projects: ProjectConfig[];
}

class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function section(root: Record<string, unknown>, name: string): Record<string, unknown> {
  const value = root[name];
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigError(`[${name}] tiene que ser una tabla`);
  return value;
}

function str(src: Record<string, unknown>, key: string, fallback: string): string {
  const value = src[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new ConfigError(`${key} tiene que ser un string`);
  return value;
}

function requiredStr(src: Record<string, unknown>, key: string, where: string): string {
  const value = src[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(`${where}: falta ${key}`);
  }
  return value;
}

function num(src: Record<string, unknown>, key: string, fallback: number): number {
  const value = src[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(`${key} tiene que ser un número`);
  }
  return value;
}

function numArray(src: Record<string, unknown>, key: string): number[] {
  const value = src[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "number")) {
    throw new ConfigError(`${key} tiene que ser un array de números`);
  }
  return value as number[];
}

function optionalStr(src: Record<string, unknown>, key: string): string | null {
  const value = src[key];
  if (value === undefined) return null;
  if (typeof value !== "string") throw new ConfigError(`${key} tiene que ser un string`);
  return value;
}

function parseProvider(raw: string): TranscriptionProvider {
  if (raw === "deepgram" || raw === "whisper" || raw === "none") return raw;
  throw new ConfigError(`[transcription] provider inválido: ${raw}`);
}

function parseStreamMode(raw: string): StreamMode {
  if (raw === "live" || raw === "minimal") return raw;
  throw new ConfigError(`[bot] stream_mode inválido: ${raw}`);
}

function parseProjects(raw: unknown, rootDir: string): ProjectConfig[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new ConfigError("[[projects]] tiene que ser un array de tablas");
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw new ConfigError(`[[projects]] #${index + 1} inválido`);
    const where = `[[projects]] #${index + 1}`;
    const slug = requiredStr(entry, "slug", where);
    const path = requiredStr(entry, "path", where);
    return {
      slug,
      path: isAbsolute(path) ? path : resolve(rootDir, path),
      base: str(entry, "base", "main"),
      description: str(entry, "description", ""),
      chatIds: numArray(entry, "chat_ids"),
    };
  });
}

function resolveFrom(rootDir: string, value: string): string {
  return isAbsolute(value) ? value : resolve(rootDir, value);
}

export async function loadConfig(): Promise<Config> {
  const rootDir = process.cwd();
  const configPath = resolveFrom(rootDir, process.env.MANDADO_CONFIG ?? "mandado.toml");

  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    throw new ConfigError(
      `No encontré ${configPath}. Copiá mandado.toml.example a mandado.toml y editalo.`,
    );
  }

  const parsed: unknown = Bun.TOML.parse(await file.text());
  if (!isRecord(parsed)) throw new ConfigError(`${configPath} no es un TOML válido`);

  const bot = section(parsed, "bot");
  const transcription = section(parsed, "transcription");
  const codex = section(parsed, "codex");

  const botToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
  if (botToken.length === 0) {
    throw new ConfigError("Falta TELEGRAM_BOT_TOKEN en el entorno (.env)");
  }

  const allowedUserIds = numArray(bot, "allowed_user_ids");
  if (allowedUserIds.length === 0) {
    throw new ConfigError("[bot] allowed_user_ids está vacío: nadie podría usar el bot");
  }

  const projects = parseProjects(parsed["projects"], rootDir);
  if (projects.length === 0) {
    throw new ConfigError("Definí al menos un [[projects]]");
  }
  const slugs = new Set<string>();
  for (const project of projects) {
    if (slugs.has(project.slug)) throw new ConfigError(`slug duplicado: ${project.slug}`);
    slugs.add(project.slug);
  }

  return {
    configPath,
    rootDir,
    dbPath: resolveFrom(rootDir, process.env.MANDADO_DB ?? "mandado.db"),
    dataDir: resolveFrom(rootDir, process.env.MANDADO_DATA_DIR ?? "data"),
    worktreesDir: resolveFrom(rootDir, str(bot, "worktrees_dir", "worktrees")),
    port: Number(process.env.MANDADO_PORT ?? "0") || 0,
    botToken,
    allowedUserIds,
    streamMode: parseStreamMode(str(bot, "stream_mode", "live")),
    maxConcurrentTasks: Math.max(1, num(bot, "max_concurrent_tasks", 2)),
    batchWindowSec: Math.max(0, num(bot, "batch_window_sec", 3)),
    rateLimitPerHour: Math.max(1, num(bot, "rate_limit_per_hour", 10)),
    taskTimeoutSec: Math.max(30, num(bot, "task_timeout_sec", 1800)),
    triageMinConfidence: num(bot, "triage_min_confidence", 0.7),
    transcription: {
      provider: parseProvider(str(transcription, "provider", "none")),
      deepgramModel: str(transcription, "deepgram_model", "nova-3"),
      whisperModel: str(transcription, "whisper_model", "whisper-1"),
      language: optionalStr(transcription, "language"),
      deepgramApiKey: process.env.DEEPGRAM_API_KEY || null,
      openaiApiKey: process.env.OPENAI_API_KEY || null,
    },
    codex: {
      bin: str(codex, "bin", "codex"),
      model: optionalStr(codex, "model"),
    },
    projects,
  };
}

export function projectForChat(config: Config, chatId: number): ProjectConfig | null {
  return config.projects.find((project) => project.chatIds.includes(chatId)) ?? null;
}

export function projectBySlug(config: Config, slug: string): ProjectConfig | null {
  return config.projects.find((project) => project.slug === slug) ?? null;
}
