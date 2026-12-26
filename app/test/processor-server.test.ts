import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../scripts/processor_server.py", import.meta.url));
const jobId = "11111111-1111-4111-8111-111111111111";
const memberId = "22222222-2222-4222-8222-222222222222";

function runCase(outputMode: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-proc-server-")));
  const uploadRoot = join(root, "uploads");
  const outputRoot = join(root, "processed");
  const musicRoot = join(root, "music");
  const workRoot = join(root, "work");
  mkdirSync(join(uploadRoot, jobId), { recursive: true });
  writeFileSync(join(uploadRoot, jobId, "raw.m4a"), "raw");
  const fake = join(root, "fake_process.py");
  writeFileSync(fake, [
    "import argparse, json",
    "from pathlib import Path",
    "p = argparse.ArgumentParser()",
    "p.add_argument('--work'); p.add_argument('--dest'); p.add_argument('--config')",
    "a = p.parse_args()",
    "target = Path(a.dest) / 'Artist' / 'Album' / 'song.m4a'",
    "target.parent.mkdir(parents=True, exist_ok=True)",
    "target.write_bytes(b'audio')",
    "print(json.dumps({'path': str(target), 'title': 'Song', 'artist': 'Artist', 'album': 'Album', 'hasArt': False, 'hasLyrics': False}))",
  ].join("\n"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PROCESSOR_UPLOAD_ROOT: uploadRoot,
    PROCESSOR_WORK_ROOT: workRoot,
    PROCESSOR_MUSIC_ROOT: musicRoot,
    PROCESSOR_SCRIPT: fake,
    PROCESSOR_CONFIG: join(root, "beets.yaml"),
  };
  if (outputMode) env.PROCESSOR_OUTPUT_ROOT = outputRoot;
  else delete env.PROCESSOR_OUTPUT_ROOT;
  try {
    const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("processor_server", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps(m.process_job(sys.argv[2], sys.argv[3])))`;
    const out = execFileSync("python3", ["-c", code, server, jobId, memberId], { encoding: "utf8", env }).trim();
    const result = JSON.parse(out) as { path: string; title: string };
    return { root, outputRoot, musicRoot, result };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

describe("processor server output roots", () => {
  it("writes to PROCESSOR_OUTPUT_ROOT/<jobId> for cloud ingest", () => {
    const { root, outputRoot, result } = runCase(true);
    try {
      expect(result.path).toBe(join(outputRoot, jobId, "Artist", "Album", "song.m4a"));
      expect(readFileSync(result.path, "utf8")).toBe("audio");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps legacy member music destination when output root is unset", () => {
    const { root, musicRoot, result } = runCase(false);
    try {
      expect(result.path).toBe(join(musicRoot, memberId, "music", "Artist", "Album", "song.m4a"));
      expect(existsSync(result.path)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
