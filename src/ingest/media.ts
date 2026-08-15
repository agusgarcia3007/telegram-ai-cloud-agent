import { run, runOrThrow, commandExists } from "../util/proc";

export class MediaError extends Error {}

let ffmpegChecked: boolean | null = null;

async function ensureFfmpeg(): Promise<void> {
  if (ffmpegChecked === null) ffmpegChecked = await commandExists("ffmpeg");
  if (!ffmpegChecked) {
    throw new MediaError("no tengo ffmpeg instalado, así que no puedo sacarle el audio al video");
  }
}

async function hasAudioTrack(videoPath: string): Promise<boolean> {
  if (!(await commandExists("ffprobe"))) return true; // sin ffprobe, que decida ffmpeg
  const result = await run([
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    "a",
    "-show_entries",
    "stream=codec_type",
    "-of",
    "csv=p=0",
    videoPath,
  ]);
  return result.stdout.trim().length > 0;
}

/** Extrae la pista de audio de un video a un .ogg opus listo para transcribir. */
export async function extractAudio(videoPath: string, outPath: string): Promise<string> {
  await ensureFfmpeg();
  if (!(await hasAudioTrack(videoPath))) {
    throw new MediaError("ese video no tiene pista de audio, no hay nada que transcribir");
  }
  await runOrThrow(
    ["ffmpeg", "-y", "-loglevel", "error", "-i", videoPath, "-vn", "-acodec", "libopus", outPath],
    { timeoutMs: 120_000 },
  );
  return outPath;
}
