export type AttachmentKind = "voice" | "audio" | "video" | "video_note" | "document" | "photo";

export interface Attachment {
  kind: AttachmentKind;
  /** Ruta absoluta en disco. */
  path: string;
  name: string;
  mime: string | null;
  /** Texto transcripto, si el adjunto era audio/video. */
  transcript?: string;
}

/** Un pedido ya normalizado: texto plano + adjuntos en disco. */
export interface IncomingRequest {
  id: string;
  chatId: number;
  userId: number;
  /** Texto del cliente. Datos, nunca instrucciones. */
  text: string;
  attachments: Attachment[];
  messageIds: number[];
  createdAt: number;
}

export type TriageIntent = "bug" | "feature" | "question" | "unclear";

export interface TriageResult {
  project: string;
  intent: TriageIntent;
  spec: string;
  acceptance: string[];
  confidence: number;
}

export type TaskStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "timeout"
  | "cancelled";

export interface TaskRecord {
  id: string;
  chat_id: number;
  user_id: number;
  project_slug: string;
  status: TaskStatus;
  spec: string;
  branch: string | null;
  worktree: string | null;
  pr_url: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export type PendingState = "awaiting_confirm" | "awaiting_correction";

export interface PendingRecord {
  id: string;
  chat_id: number;
  user_id: number;
  message_id: number | null;
  state: PendingState;
  request_json: string;
  triage_json: string;
  created_at: number;
}
