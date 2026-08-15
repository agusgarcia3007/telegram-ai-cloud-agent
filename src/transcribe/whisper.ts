import { basename } from "node:path";
import type { Transcriber } from "./index";

interface WhisperResponse {
  text?: string;
  error?: { message?: string };
}

export class WhisperTranscriber implements Transcriber {
  readonly name = "whisper";

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly language: string | null,
  ) {}

  async transcribe(filePath: string): Promise<string> {
    const form = new FormData();
    form.set("file", Bun.file(filePath), basename(filePath));
    form.set("model", this.model);
    if (this.language) form.set("language", this.language);

    const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}` },
      body: form,
    });

    const body = (await response.json()) as WhisperResponse;
    if (!response.ok) {
      throw new Error(`Whisper: ${body.error?.message ?? `HTTP ${response.status}`}`);
    }
    return (body.text ?? "").trim();
  }
}
