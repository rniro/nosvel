import { execFile } from "node:child_process";
import { createWriteStream, rmSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type RemoteDownloadConfig = {
  baseUrl: string;
  token: string;
  maxBytes?: number;
};

const SAFE_ENTRY = /^raw\.[A-Za-z0-9._-]+$/;
const NON_AUDIO = /\.(?:info\.json|json|jpg|jpeg|png|webp)$/i;

export async function downloadFromRemote(
  cfg: RemoteDownloadConfig,
  url: string,
  workDir: string,
): Promise<void> {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(base + "/download", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + cfg.token,
      },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(300_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`download worker unavailable: ${msg}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === "string") detail = parsed.error;
    } catch {
      // non-JSON response (for example an nginx HTML error page)
    }
    if (!detail.trim() || /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(detail)) {
      detail = res.status === 429
        ? "ダウンロード要求が集中しています。少し待ってから再追加してください (HTTP 429)"
        : `ダウンロードサーバーから不正な応答がありました (HTTP ${res.status})`;
    }
    throw new Error(`remote yt-dlp failed: ${detail.slice(0, 300)}`);
  }
  if (!res.body) throw new Error("remote yt-dlp failed: empty response");
  const maxArchive = (cfg.maxBytes ?? 1024 ** 3) + 64 * 1024 * 1024;
  const len = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(len) && len > maxArchive) throw new Error("remote download exceeds size limit");
  const tarPath = `${workDir}/.remote-download.tar.gz`;
  let total = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      total += chunk.length;
      if (total > maxArchive) cb(new Error("remote download exceeds size limit"));
      else cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body as never), limiter, createWriteStream(tarPath));
    const { stdout } = await execFileAsync("tar", ["-tzf", tarPath], { maxBuffer: 2 * 1024 * 1024 });
    const entries = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (!entries.length || entries.some((entry) => !SAFE_ENTRY.test(entry) || entry.includes(".."))) {
      throw new Error("invalid remote download archive");
    }
    if (entries.every((entry) => NON_AUDIO.test(entry))) {
      throw new Error("remote archive contains no audio file");
    }
    await execFileAsync("tar", ["-xzf", tarPath, "-C", workDir, "--no-same-owner", "--no-same-permissions"]);
  } finally {
    rmSync(tarPath, { force: true });
  }
}
