import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvisioner } from "../src/provision.js";

describe("provisioner", () => {
  it("writes a request and resolves with the worker result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provision-"));
    mkdirSync(join(dir, "done"));
    const provisioner = createProvisioner({ dir, pollMs: 5, timeoutMs: 500 });
    const pending = provisioner.provision({ memberId: "uuid-1", quotaBytes: 3 * 1024 ** 3 });
    await new Promise((r) => setTimeout(r, 20));
    const req = JSON.parse(readFileSync(join(dir, "request", "uuid-1.json"), "utf8"));
    expect(req).toEqual({ uuid: "uuid-1", quotaBytes: 3 * 1024 ** 3 });
    writeFileSync(join(dir, "done", "uuid-1.json"), JSON.stringify({ provisioned: true }));
    await expect(pending).resolves.toEqual({ provisioned: true });
    expect(existsSync(join(dir, "done", "uuid-1.json"))).toBe(false);
  });

  it("requests member deletion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provision-"));
    mkdirSync(join(dir, "done"));
    const provisioner = createProvisioner({ dir, pollMs: 5, timeoutMs: 500 });
    const pending = provisioner.deleteMember("uuid-2");
    await new Promise((r) => setTimeout(r, 20));
    const req = JSON.parse(readFileSync(join(dir, "request", "uuid-2.json"), "utf8"));
    expect(req).toEqual({ uuid: "uuid-2", delete: true });
    writeFileSync(join(dir, "done", "uuid-2.json"), JSON.stringify({ deleted: true }));
    await expect(pending).resolves.toBeUndefined();
  });

  it("times out when no worker answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provision-"));
    const provisioner = createProvisioner({ dir, pollMs: 5, timeoutMs: 30 });
    await expect(provisioner.provision({ memberId: "uuid-2", quotaBytes: 1 })).rejects.toThrow(/timed out/);
  });
});
