import { expect, test } from "bun:test";
import { handleBridgeCall, NotifyBridge } from "./bridge";
import type { TelegramClient } from "../telegram/api";
import type { TelegramMessage } from "../telegram/types";

interface Sent {
  chatId: number;
  text: string;
}

function fakeTelegram(sent: Sent[], docs: string[] = []): TelegramClient {
  let nextId = 100;
  return {
    sendMessage: (chatId: number, text: string) => {
      sent.push({ chatId, text });
      nextId += 1;
      return Promise.resolve({ message_id: nextId, date: 0, chat: { id: chatId, type: "private" } } as TelegramMessage);
    },
    sendDocument: (_chatId: number, path: string) => {
      docs.push(path);
      return Promise.resolve();
    },
    clearKeyboard: () => Promise.resolve(),
  } as unknown as TelegramClient;
}

test("rechaza un token que no corresponde a ninguna tarea", async () => {
  const bridge = new NotifyBridge(fakeTelegram([]));
  const response = await handleBridgeCall(bridge, "notify", "token-inventado", { text: "hola" });
  expect(response.status).toBe(400);
  expect(response.payload.ok).toBe(false);
});

test("notify manda al chat de esa tarea", async () => {
  const sent: Sent[] = [];
  const bridge = new NotifyBridge(fakeTelegram(sent));
  const token = bridge.register("t1", 42, "/tmp/wt");

  const response = await handleBridgeCall(bridge, "notify", token, { text: "listo" });
  expect(response.payload.ok).toBe(true);
  expect(sent[0]?.chatId).toBe(42);
  expect(sent[0]?.text).toContain("listo");
});

test("notify_file no deja salir del worktree", async () => {
  const docs: string[] = [];
  const bridge = new NotifyBridge(fakeTelegram([], docs));
  const token = bridge.register("t1", 42, "/tmp/wt");

  const escapes = await handleBridgeCall(bridge, "notify_file", token, { path: "../../etc/passwd" });
  expect(escapes.payload.ok).toBe(false);
  expect(docs).toHaveLength(0);

  const inside = await handleBridgeCall(bridge, "notify_file", token, { path: "build/log.txt" });
  expect(inside.payload.ok).toBe(true);
  expect(docs[0]).toBe("/tmp/wt/build/log.txt");
});

test("ask bloquea hasta que llega la respuesta del botón", async () => {
  const sent: Sent[] = [];
  const bridge = new NotifyBridge(fakeTelegram(sent));
  const token = bridge.register("t1", 42, "/tmp/wt");

  const pending = handleBridgeCall(bridge, "ask", token, {
    question: "¿módulo A o B?",
    options: ["A", "B"],
  });

  await Bun.sleep(10);
  expect(sent[0]?.text).toContain("¿módulo A o B?");

  // Mismo camino que usa el callback de Telegram.
  const resolved = resolveOnlyAsk(bridge, 1);
  expect(resolved).toBe("B");

  const response = await pending;
  expect(response.payload.result).toBe("B");
});

test("cerrar la tarea libera un ask que quedó colgado", async () => {
  const bridge = new NotifyBridge(fakeTelegram([]));
  const token = bridge.register("t1", 42, "/tmp/wt");

  const pending = handleBridgeCall(bridge, "ask", token, { question: "¿seguimos?", options: [] });
  await Bun.sleep(10);
  bridge.unregister(token);

  const response = await pending;
  expect(response.payload.result).toContain("terminó");
});

/** Los ids de ask son internos; para el test resolvemos el único que hay abierto. */
function resolveOnlyAsk(bridge: NotifyBridge, index: number): string | null {
  const asks = (bridge as unknown as { asks: Map<string, unknown> }).asks;
  const askId = [...asks.keys()][0];
  return askId === undefined ? null : bridge.resolveAsk(askId, index);
}
