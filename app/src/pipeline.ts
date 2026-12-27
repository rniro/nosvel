import { copyFileSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createYtDlp, defaultRun, type RunFn } from "./ytdlp.js";
import { downloadFromRemote, type RemoteDownloadConfig } from "./remoteDownload.js";

export type TrackResult = {
  path: string;
  title: string;
  artist: string;
  album: string;
  albumArtist?: string;
  date?: string;
  genre?: string;
  trackNo?: number | null;
  hasArt: boolean;
  hasLyrics: boolean;
};

export type PipelineJob = {
  jobId: string;
  url: string;
  uploader?: string;
  memberMusicDir?: string;
  destDir?: string;
  playlist?: boolean;
};

export type PipelineUploadJob = {
  jobId: string;
  stagedDir: string;
  memberMusicDir?: string;
  destDir?: string;
};

export function clearWorkRoot(workRoot = "/tmp/work"): void {
  mkdirSync(workRoot, { recursive: true });
  for (const entry of readdirSync(workRoot)) {
    rmSync(`${workRoot}/${entry}`, { recursive: true, force: true });
  }
}

export function createPipeline(opts: {
  run?: RunFn;
  workRoot?: string;
  script?: string;
  config?: string;
  pythonBin?: string;
  remoteDownload?: RemoteDownloadConfig;
} = {}) {
  const run = opts.run ?? defaultRun;
  const workRoot = opts.workRoot ?? "/tmp/work";
  const script = opts.script ?? "/app/scripts/process.py";
  const config = opts.config ?? "/app/config/beets.yaml";
  const pythonBin = opts.pythonBin ?? "python3";
  const ytdlp = createYtDlp({ run });

  return {
    async process(job: PipelineJob): Promise<TrackResult> {
      const work = `${workRoot}/${job.jobId}`;
      mkdirSync(work, { recursive: true });
      try {
        let lastDownloadErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            if (opts.remoteDownload) {
              await downloadFromRemote(opts.remoteDownload, job.url, work);
            } else {
              await ytdlp.download(job.url, work, { playlist: job.playlist });
            }
            lastDownloadErr = null;
            break;
          } catch (err) {
            lastDownloadErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            const transient = /Sign in to confirm|signature|challenge|Too Many Requests|HTTP Error 429|HTTP Error 5\d\d|timed out|ECONNRESET|socket hang up|Unable to extract/i.test(msg);
            if (attempt === 0 && transient) {
              await new Promise((resolve) => setTimeout(resolve, 2000));
              continue;
            }
            throw err;
          }
        }
        if (lastDownloadErr) throw lastDownloadErr;
        const dest = job.destDir ?? job.memberMusicDir;
        if (!dest) throw new Error("missing output directory");
        const args = [
          script,
          "--work", work,
          "--dest", dest,
          "--config", config,
          ...(job.uploader ? ["--uploader", job.uploader] : []),
        ];
        const { stdout } = await run(pythonBin, args);
        const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
        return JSON.parse(line) as TrackResult;
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (/ENOSPC|EDQUOT|No space left/i.test(text)) {
          throw new Error("容量上限に達しているため追加できませんでした");
        }
        const hint = /Private video|Video unavailable|not available|HTTP Error 403|Unsupported URL/i.test(text)
          ? "動画を取得できません（非公開・削除済み・地域制限などの可能性）"
          : "取得に失敗しました";
        const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
        const detailLine = lines.find((line) => /^ERROR:/i.test(line))
          ?? lines.find((line) => /^(?:[A-Za-z_][\w.]*(?:Error|Exception)|Traceback)\b/.test(line))
          ?? lines.find((line) => /Private video|Video unavailable|Sign in|signature|challenge|HTTP Error|Unable to extract|timed out/i.test(line))
          ?? lines[0]
          ?? "unknown error";
        throw new Error(`${hint}: ${detailLine.replace(/^ERROR:\s*/i, "").slice(0, 300)}`);
      } finally {
        try {
          rmSync(work, { recursive: true, force: true });
        } catch {
          // 作業ディレクトリ削除失敗は後続処理に影響させない
        }
      }
    },
    async processUpload(job: PipelineUploadJob): Promise<TrackResult> {
      const work = `${workRoot}/${job.jobId}`;
      mkdirSync(work, { recursive: true });
      try {
        const dest = job.destDir ?? job.memberMusicDir;
        if (!dest) throw new Error("missing output directory");
        for (const entry of readdirSync(job.stagedDir)) {
          const src = `${job.stagedDir}/${entry}`;
          const st = lstatSync(src);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          copyFileSync(src, `${work}/${entry}`);
        }
        const args = [
          script,
          "--work", work,
          "--dest", dest,
          "--config", config,
        ];
        const { stdout } = await run(pythonBin, args);
        const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
        return JSON.parse(line) as TrackResult;
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (/ENOSPC|EDQUOT|No space left/i.test(text)) {
          throw new Error("容量上限に達しているため追加できませんでした");
        }
        throw new Error(`メタデータ処理に失敗しました: ${text.split("\n")[0].slice(0, 200)}`);
      } finally {
        try {
          rmSync(work, { recursive: true, force: true });
        } catch {
          // 作業ディレクトリ削除失敗は後続処理に影響させない
        }
      }
    },
  };
}
