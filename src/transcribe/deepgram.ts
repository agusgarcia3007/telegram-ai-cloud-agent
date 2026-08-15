import type { Transcriber } from "./index";

interface DeepgramResponse {
  results?: {
    channels?: Array<{ alternatives?: Array<{ transcript?: string }> }>;
  };
  err_msg?: string;
}

export class DeepgramTranscriber implements Transcriber {
  readonly name = "deepgram";

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly language: string | null,
  ) {}

  async transcribe(filePath: string, mimeType: string | null): Promise<string> {
    const url = new URL("https://api.deepgram.com/v1/listen");
    url.searchParams.set("model", this.model);
    url.searchParams.set("smart_format", "true");
    url.searchParams.set("punctuate", "true");
    if (this.language) url.searchParams.set("language", this.language);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Token ${this.apiKey}`,
        "content-type": mimeType ?? "application/octet-stream",
      },
      body: Bun.file(filePath),
    });

    const body = (await response.json()) as DeepgramResponse;
    if (!response.ok) {
      throw new Error(`Deepgram: ${body.err_msg ?? `HTTP ${response.status}`}`);
    }

    const transcript = body.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "";
    return transcript.trim();
  }
}
