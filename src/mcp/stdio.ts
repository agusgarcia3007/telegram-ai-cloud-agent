#!/usr/bin/env bun
/**
 * MCP server stdio que Codex arranca como subproceso.
 *
 * No tiene el token del bot ni sabe a qué chat escribe: solo reenvía las llamadas
 * al proceso de mandado por loopback, con un token de un solo uso por tarea.
 */

const BRIDGE_URL = process.env.MANDADO_BRIDGE_URL ?? "";
const TASK_TOKEN = process.env.MANDADO_TASK_TOKEN ?? "";
const DEFAULT_PROTOCOL = "2025-06-18";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDefinition[] = [
  {
    name: "notify",
    description:
      "Mandá un mensaje corto al chat de Telegram que pidió esta tarea. Usalo para avisar de decisiones importantes, bloqueos o el resultado final. No lo uses para narrar cada paso.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "El mensaje. Texto plano." } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "notify_file",
    description:
      "Mandá un archivo al chat de Telegram. La ruta tiene que estar dentro del worktree de la tarea.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Ruta al archivo, relativa al worktree o absoluta dentro de él." },
        caption: { type: "string", description: "Texto opcional que acompaña al archivo." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "ask",
    description:
      "Preguntale algo al humano y esperá la respuesta. Bloquea hasta que conteste o venza el timeout. Usalo cuando una decisión cambie el diseño de la solución y no puedas resolverla vos.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "La pregunta, concreta y cerrada." },
        options: {
          type: "array",
          items: { type: "string" },
          description: "Opciones excluyentes. Si va vacío, se ofrece Sí/No.",
        },
      },
      required: ["question", "options"],
      additionalProperties: false,
    },
  },
];

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id: number | string, result: unknown): void {
  write({ jsonrpc: "2.0", id, result });
}

function replyError(id: number | string, code: number, message: string): void {
  write({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolResult(text: string, isError = false): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError };
}

async function callBridge(tool: string, args: Record<string, unknown>): Promise<string> {
  if (BRIDGE_URL.length === 0 || TASK_TOKEN.length === 0) {
    throw new Error("el server no está conectado a mandado (falta MANDADO_BRIDGE_URL o MANDADO_TASK_TOKEN)");
  }
  const response = await fetch(`${BRIDGE_URL}/bridge/${tool}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mandado-token": TASK_TOKEN },
    body: JSON.stringify(args),
  });
  const body = (await response.json()) as { ok?: boolean; result?: string; error?: string };
  if (!response.ok || body.ok !== true) {
    throw new Error(body.error ?? `HTTP ${response.status}`);
  }
  return body.result ?? "";
}

async function handleToolCall(params: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
  const name = typeof params?.["name"] === "string" ? (params["name"] as string) : "";
  const rawArgs = params?.["arguments"];
  const args = typeof rawArgs === "object" && rawArgs !== null ? (rawArgs as Record<string, unknown>) : {};

  if (!TOOLS.some((tool) => tool.name === name)) {
    return toolResult(`No existe la tool ${name}`, true);
  }
  try {
    return toolResult(await callBridge(name, args));
  } catch (error) {
    return toolResult(error instanceof Error ? error.message : String(error), true);
  }
}

async function handle(request: JsonRpcRequest): Promise<void> {
  const { id, method, params } = request;

  if (method === "notifications/initialized" || method.startsWith("notifications/")) return;
  if (id === undefined) return;

  switch (method) {
    case "initialize": {
      const requested = params?.["protocolVersion"];
      reply(id, {
        protocolVersion: typeof requested === "string" ? requested : DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "mandado", version: "0.1.0" },
      });
      return;
    }
    case "ping":
      reply(id, {});
      return;
    case "tools/list":
      reply(id, { tools: TOOLS });
      return;
    case "tools/call":
      reply(id, await handleToolCall(params));
      return;
    default:
      replyError(id, -32601, `método no soportado: ${method}`);
  }
}

const decoder = new TextDecoder();
let buffer = "";

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (line.length === 0) continue;
    try {
      void handle(JSON.parse(line) as JsonRpcRequest);
    } catch {
      // línea ilegible: la ignoramos, el cliente reintenta
    }
  }
}
