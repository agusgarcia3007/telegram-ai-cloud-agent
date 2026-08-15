import { expect, test } from "bun:test";
import { Batcher } from "./batcher";
import type { TelegramMessage } from "../telegram/types";

function message(id: number, chatId = 1): TelegramMessage {
  return {
    message_id: id,
    date: 0,
    chat: { id: chatId, type: "private" },
    text: `m${id}`,
  };
}

test("junta los mensajes que llegan dentro de la ventana", async () => {
  const flushes: TelegramMessage[][] = [];
  const batcher = new Batcher(30, 500, (_chatId, messages) => flushes.push(messages));

  batcher.add(message(1));
  batcher.add(message(2));
  await Bun.sleep(15);
  batcher.add(message(3));
  await Bun.sleep(80);

  expect(flushes).toHaveLength(1);
  expect(flushes[0]?.map((m) => m.message_id)).toEqual([1, 2, 3]);
});

test("separa lotes cuando pasa la ventana", async () => {
  const flushes: TelegramMessage[][] = [];
  const batcher = new Batcher(20, 500, (_chatId, messages) => flushes.push(messages));

  batcher.add(message(1));
  await Bun.sleep(60);
  batcher.add(message(2));
  await Bun.sleep(60);

  expect(flushes.map((batch) => batch.length)).toEqual([1, 1]);
});

test("no mezcla chats distintos", async () => {
  const flushes: Array<[number, number[]]> = [];
  const batcher = new Batcher(20, 500, (chatId, messages) =>
    flushes.push([chatId, messages.map((m) => m.message_id)]),
  );

  batcher.add(message(1, 10));
  batcher.add(message(2, 20));
  await Bun.sleep(60);

  expect(flushes.sort((a, b) => a[0] - b[0])).toEqual([
    [10, [1]],
    [20, [2]],
  ]);
});

test("corta al llegar al techo aunque sigan llegando mensajes", async () => {
  const flushes: TelegramMessage[][] = [];
  const batcher = new Batcher(50, 80, (_chatId, messages) => flushes.push(messages));

  batcher.add(message(1));
  for (let i = 2; i <= 8; i += 1) {
    await Bun.sleep(20);
    batcher.add(message(i));
  }
  await Bun.sleep(120);

  expect(flushes.length).toBeGreaterThan(1);
});
