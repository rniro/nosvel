import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { appendAudit, listAuditLogs } from "../src/audit.js";
import { allowRateLimit } from "../src/rateLimit.js";

describe("audit and rate limits", () => {
  it("stores and lists audit logs", () => {
    const db = openDb(":memory:");
    migrate(db);
    appendAudit(db, "m1", "login.password", "m1");
    appendAudit(db, null, "login.fail", "alice");
    const logs = listAuditLogs(db, 10);
    expect(logs.map((l) => l.action)).toEqual(["login.fail", "login.password"]);
    expect(logs[1].detail).toBe("m1");
  });

  it("allows one action per key and window", () => {
    const db = openDb(":memory:");
    migrate(db);
    const t = Date.UTC(2026, 11, 25, 0, 0, 0);
    expect(allowRateLimit(db, "k", 60_000, t)).toBe(true);
    expect(allowRateLimit(db, "k", 60_000, t + 1000)).toBe(false);
    expect(allowRateLimit(db, "k", 60_000, t + 61_000)).toBe(true);
    expect(allowRateLimit(db, "other", 60_000, t)).toBe(true);
  });
});
