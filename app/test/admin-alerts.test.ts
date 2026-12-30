import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import {
  createAdminAlertDispatcher,
  ingestAlertFiles,
  listPendingAdminAlerts,
  listRecentAdminAlerts,
  queueAdminAlert,
} from "../src/adminAlerts.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

describe("admin alerts", () => {
  it("queues and dedupes identical pending alerts", () => {
    const db = setup();
    const a = queueAdminAlert(db, "ダウンロード", new Error("boom"));
    const b = queueAdminAlert(db, "ダウンロード", new Error("boom"));
    expect(b).toBe(a);
    queueAdminAlert(db, "スキャン", new Error("scan failed"));
    expect(listPendingAdminAlerts(db)).toHaveLength(2);
  });

  it("delivers pending alerts and retries failures", async () => {
    const db = setup();
    const send = vi.fn(async (_text: string) => {});
    send.mockRejectedValueOnce(new Error("alert channel down"));
    const dispatcher = createAdminAlertDispatcher({ db, send, retryMs: 10 });
    dispatcher.start();
    dispatcher.report("ダウンロード", new Error("boom"));
    await new Promise((r) => setTimeout(r, 1));
    expect(send).toHaveBeenCalledTimes(1);
    expect(listPendingAdminAlerts(db)).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    await dispatcher.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(listPendingAdminAlerts(db)).toHaveLength(0);
    expect(send.mock.calls[1][0]).toContain("【運用エラー】ダウンロード: boom");
    dispatcher.stop();
  });

  it("ingests host alert files", () => {
    const db = setup();
    const dir = mkdtempSync(join(tmpdir(), "alerts-"));
    writeFileSync(join(dir, "backup.txt"), "music-backup failed: gpg error");
    expect(ingestAlertFiles(dir, db)).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
    const pending = listPendingAdminAlerts(db);
    expect(pending).toHaveLength(1);
    expect(pending[0].message).toContain("バックアップ");
    expect(pending[0].message).toContain("gpg error");
    rmSync(dir, { recursive: true, force: true });
  });

  it("includes debug details, stack, context and redacts secrets", () => {
    const db = setup();
    const err = new Error("boom topsecret token=leakme");
    const id = queueAdminAlert(db, "HTTP GET /share/x", err, new Date("2026-01-01T00:00:00Z"), {
      context: { method: "GET", path: "/share/x", status: 500, authorization: "Bearer abc123" },
      secrets: ["topsecret"],
    });
    const [alert] = listPendingAdminAlerts(db);
    expect(alert.id).toBe(id);
    expect(alert.details).toContain("ID: " + id);
    expect(alert.details).toContain("スタック:");
    expect(alert.details).toContain("method: GET");
    expect(alert.details).toContain("path: /share/x");
    expect(alert.details).toContain("[REDACTED]");
    expect(alert.details).not.toContain("topsecret");
    expect(alert.details).not.toContain("leakme");
    expect(alert.details).not.toContain("Bearer abc123");
    expect(listRecentAdminAlerts(db, 5)[0].details).toContain("スタック:");
  });

  it("sends detailed debug report through dispatcher", async () => {
    const db = setup();
    const send = vi.fn(async (_text: string) => {});
    const dispatcher = createAdminAlertDispatcher({ db, send, secrets: ["hidden-secret"] });
    dispatcher.report("テスト処理", new Error("failed hidden-secret"), { path: "/x" });
    await dispatcher.flush();
    const text = send.mock.calls[0][0];
    expect(text).toContain("【運用エラー】テスト処理: failed");
    expect(text).toContain("スタック:");
    expect(text).toContain("path: /x");
    expect(text).not.toContain("hidden-secret");
  });
});
