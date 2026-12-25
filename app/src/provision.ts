import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Provisioned = Record<string, unknown>;
export type ProvisionInput = { memberId: string; quotaBytes: number };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createProvisioner(opts: { dir: string; pollMs?: number; timeoutMs?: number }) {
  const pollMs = opts.pollMs ?? 200;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const requestFile = (id: string) => join(opts.dir, "request", `${id}.json`);
  const doneFile = (id: string) => join(opts.dir, "done", `${id}.json`);

  async function request<T>(id: string, payload: Record<string, unknown>): Promise<T> {
    const dir = join(opts.dir, "request");
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, id + ".tmp-" + process.pid + "-" + Date.now());
    await writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
    await rename(tmp, requestFile(id));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const raw = await readFile(doneFile(id), "utf8");
        const data = JSON.parse(raw) as T;
        await rm(doneFile(id), { force: true });
        await rm(requestFile(id), { force: true });
        return data;
      } catch {
        await sleep(pollMs);
      }
    }
    throw new Error(`provisioning timed out for ${id}`);
  }

  return {
    async provision(input: ProvisionInput): Promise<Provisioned> {
      return request<Provisioned>(input.memberId, {
        uuid: input.memberId,
        quotaBytes: input.quotaBytes,
      });
    },
    async deleteMember(memberId: string): Promise<void> {
      await request<{ deleted: boolean }>(memberId, { uuid: memberId, delete: true });
    },
  };
}
