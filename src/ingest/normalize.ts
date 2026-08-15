import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import type { TelegramClient } from "../telegram/api";
import type { TelegramMessage } from "../telegram/types";
import type { Transcriber } from "../transcribe/index";
import type { Attachment, IncomingRequest } from "../types";
import { extractAudio } from "./media";
import { log, errorMessage } from "../logger";

export interface NormalizeDeps {
  telegram: TelegramClient;
  transcriber: Transcriber;
  dataDir: string;
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function extensionFor(name: string | undefined, fallback: string): string {
  if (name && name.includes(".")) return name.slice(name.lastIndexOf("."));
  return fallback;
}

/** Descarga los adjuntos de un mensaje al directorio del pedido. */
async function downloadAttachments(
  message: TelegramMessage,
  dir: string,
  telegram: TelegramClient,
): Promise<Attachment[]> {
  const out: Attachment[] = [];

  const push = async (
    kind: Attachment["kind"],
    fileId: string,
    name: string,
    mime: string | null,
  ): Promise<void> => {
    const path = join(dir, `${message.message_id}-${name}`);
    await telegram.downloadFile(fileId, path);
    out.push({ kind, path, name, mime });
  };

  if (message.voice) {
    await push("voice", message.voice.file_id, "voice.ogg", message.voice.mime_type ?? "audio/ogg");
  }
  if (message.audio) {
    const ext = extensionFor(message.audio.file_name, ".mp3");
    await push("audio", message.audio.file_id, message.audio.file_name ?? `audio${ext}`, message.audio.mime_type ?? null);
  }
  if (message.video) {
    const ext = extensionFor(message.video.file_name, ".mp4");
    await push("video", message.video.file_id, message.video.file_name ?? `video${ext}`, message.video.mime_type ?? null);
  }
  if (message.video_note) {
    await push("video_note", message.video_note.file_id, "video_note.mp4", "video/mp4");
  }
  if (message.document) {
    await push(
      "document",
      message.document.file_id,
      message.document.file_name ?? `document${extensionFor(message.document.file_name, ".bin")}`,
      message.document.mime_type ?? null,
    );
  }
  if (message.photo && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    if (largest) await push("photo", largest.file_id, "photo.jpg", "image/jpeg");
  }

  return out;
}

const NEEDS_TRANSCRIPT = new Set<Attachment["kind"]>(["voice", "audio", "video", "video_note"]);

/** Convierte un lote de mensajes de Telegram en un pedido con texto plano y adjuntos en disco. */
export async function normalize(
  messages: TelegramMessage[],
  deps: NormalizeDeps,
): Promise<IncomingRequest> {
  const first = messages[0];
  if (!first) throw new Error("lote vacío");

  const id = newId();
  const dir = join(deps.dataDir, "requests", id);
  await mkdir(dir, { recursive: true });

  const parts: string[] = [];
  const attachments: Attachment[] = [];

  for (const message of messages) {
    const text = (message.text ?? message.caption ?? "").trim();
    const origin = message.forward_origin?.sender_user_name;

    const downloaded = await downloadAttachments(message, dir, deps.telegram);

    for (const attachment of downloaded) {
      if (!NEEDS_TRANSCRIPT.has(attachment.kind)) continue;

      let audioPath = attachment.path;
      if (attachment.kind === "video" || attachment.kind === "video_note") {
        audioPath = await extractAudio(attachment.path, `${attachment.path}.ogg`);
      }
      const transcript = await deps.transcriber.transcribe(
        audioPath,
        attachment.kind === "video" || attachment.kind === "video_note" ? "audio/ogg" : attachment.mime,
      );
      attachment.transcript = transcript;
      log.debug("transcripto", { kind: attachment.kind, chars: transcript.length });
    }

    attachments.push(...downloaded);

    const chunks: string[] = [];
    if (text.length > 0) chunks.push(text);
    for (const attachment of downloaded) {
      if (attachment.transcript !== undefined) {
        chunks.push(
          attachment.transcript.length > 0
            ? `[${attachment.kind} transcripto] ${attachment.transcript}`
            : `[${attachment.kind} sin audio audible]`,
        );
      } else {
        chunks.push(`[adjunto ${attachment.kind}: ${attachment.path}]`);
      }
    }
    if (chunks.length === 0) continue;

    const body = chunks.join("\n");
    parts.push(origin ? `[reenviado de ${origin}]\n${body}` : body);
  }

  return {
    id,
    chatId: first.chat.id,
    userId: first.from?.id ?? 0,
    text: parts.join("\n\n").trim(),
    attachments,
    messageIds: messages.map((message) => message.message_id),
    createdAt: Date.now(),
  };
}

export function describeNormalizeError(error: unknown): string {
  return errorMessage(error);
}
