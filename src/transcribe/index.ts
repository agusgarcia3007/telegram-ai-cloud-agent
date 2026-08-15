import type { Config } from "../config";
import { DeepgramTranscriber } from "./deepgram";
import { WhisperTranscriber } from "./whisper";

export interface Transcriber {
  readonly name: string;
  transcribe(filePath: string, mimeType: string | null): Promise<string>;
}

/** Se lanza cuando el audio no se puede transcribir por configuración, no por un fallo transitorio. */
export class TranscriptionUnavailable extends Error {}

class DisabledTranscriber implements Transcriber {
  readonly name = "none";

  constructor(private readonly reason: string) {}

  transcribe(): Promise<string> {
    return Promise.reject(new TranscriptionUnavailable(this.reason));
  }
}

export function createTranscriber(config: Config): Transcriber {
  const { provider, deepgramApiKey, openaiApiKey } = config.transcription;

  if (provider === "none") {
    return new DisabledTranscriber(
      'la transcripción está apagada (transcription.provider = "none" en mandado.toml)',
    );
  }
  if (provider === "deepgram") {
    if (!deepgramApiKey) {
      return new DisabledTranscriber("falta DEEPGRAM_API_KEY en el entorno");
    }
    return new DeepgramTranscriber(deepgramApiKey, config.transcription.deepgramModel, config.transcription.language);
  }
  if (!openaiApiKey) {
    return new DisabledTranscriber("falta OPENAI_API_KEY en el entorno");
  }
  return new WhisperTranscriber(openaiApiKey, config.transcription.whisperModel, config.transcription.language);
}
