import { execFile } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function hasValidAudioMagic(header: Buffer, ext: string): boolean {
  const h = header;
  switch (ext) {
    case ".mp3":
      return h.subarray(0, 3).toString("latin1") === "ID3" || (h.length >= 2 && h[0] === 0xff && (h[1] & 0xe0) === 0xe0);
    case ".m4a":
    case ".aac":
      return h.length >= 8 && h.subarray(4, 8).toString("latin1") === "ftyp" || (ext === ".aac" && h.length >= 2 && h[0] === 0xff && (h[1] & 0xf6) === 0xf0);
    case ".flac":
      return h.subarray(0, 4).toString("latin1") === "fLaC";
    case ".ogg":
    case ".opus":
      return h.subarray(0, 4).toString("latin1") === "OggS";
    case ".wav":
      return h.subarray(0, 4).toString("latin1") === "RIFF" && h.subarray(8, 12).toString("latin1") === "WAVE";
    default:
      return false;
  }
}

export async function validateAudioFile(path: string, ext: string): Promise<void> {
  const size = statSync(path).size;
  if (size <= 0) throw new Error("invalid media");
  const fd = openSync(path, "r");
  let header: Buffer;
  try {
    header = Buffer.alloc(12);
    readSync(fd, header, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (!hasValidAudioMagic(header, ext)) throw new Error("invalid media");
  let stdout = "";
  try {
    const result = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type", "-of", "default=nw=1:nk=1", path],
      { timeout: 15_000, maxBuffer: 64 * 1024 },
    );
    stdout = result.stdout.trim();
  } catch {
    throw new Error("invalid media");
  }
  if (stdout !== "audio") throw new Error("invalid media");
}
