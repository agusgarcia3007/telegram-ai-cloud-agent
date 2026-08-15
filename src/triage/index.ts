import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import type { Agent } from "../agent/types";
import type { Config, ProjectConfig } from "../config";
import { projectBySlug } from "../config";
import type { IncomingRequest, TriageIntent, TriageResult } from "../types";
import { buildTriagePrompt } from "./prompt";
import { log } from "../logger";

const SCHEMA_PATH = join(import.meta.dir, "schema.json");
const TRIAGE_TIMEOUT_MS = 180_000;

export class TriageError extends Error {}

const INTENTS = new Set<string>(["bug", "feature", "question", "unclear"]);

export function parseTriage(raw: string): TriageResult {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new TriageError("el triage no devolvió JSON");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    throw new TriageError("el triage devolvió JSON inválido");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new TriageError("el triage devolvió algo que no es un objeto");
  }

  const record = parsed as Record<string, unknown>;
  const project = record["project"];
  const intent = record["intent"];
  const spec = record["spec"];
  const acceptance = record["acceptance"];
  const confidence = record["confidence"];

  if (typeof project !== "string" || typeof spec !== "string") {
    throw new TriageError("el triage devolvió campos con el tipo equivocado");
  }
  if (typeof intent !== "string" || !INTENTS.has(intent)) {
    throw new TriageError(`intent inválido: ${String(intent)}`);
  }

  return {
    project,
    intent: intent as TriageIntent,
    spec: spec.trim(),
    acceptance: Array.isArray(acceptance)
      ? acceptance.filter((item): item is string => typeof item === "string")
      : [],
    confidence: typeof confidence === "number" && Number.isFinite(confidence) ? confidence : 0,
  };
}

export interface TriageOutcome {
  result: TriageResult;
  project: ProjectConfig;
}

export async function triage(
  request: IncomingRequest,
  config: Config,
  agent: Agent,
  defaultProject: ProjectConfig | null,
  correction: string | null = null,
): Promise<TriageOutcome> {
  // Sandbox read-only en un directorio vacío: el triage no necesita ver ningún repo.
  const cwd = join(config.dataDir, "triage");
  await mkdir(cwd, { recursive: true });

  const prompt = buildTriagePrompt(request, config.projects, defaultProject, correction);
  const run = await agent.run({
    prompt,
    cwd,
    sandbox: "read-only",
    timeoutMs: TRIAGE_TIMEOUT_MS,
    outputSchemaPath: SCHEMA_PATH,
    skipGitRepoCheck: true,
  });

  if (!run.ok) {
    throw new TriageError(run.timedOut ? "el triage tardó demasiado" : run.error ?? "el triage falló");
  }

  const result = parseTriage(run.finalMessage);
  log.info("triage", {
    requestId: request.id,
    project: result.project,
    intent: result.intent,
    confidence: result.confidence,
  });

  const project = projectBySlug(config, result.project) ?? defaultProject;
  if (!project) {
    throw new TriageError(`el triage eligió un proyecto que no existe: ${result.project}`);
  }
  return { result: { ...result, project: project.slug }, project };
}

export function needsConfirmation(result: TriageResult, minConfidence: number): boolean {
  if (result.intent === "question" || result.intent === "unclear") return true;
  return result.confidence < minConfidence;
}
