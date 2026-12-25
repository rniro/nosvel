import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { issueRecoveryCode, verifyRecoveryCode } from "../src/recovery.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  return { db, m: createMember(db, { navidromeUserId: "nd1", username: "a" }) };
}

describe("recovery", () => {
  it("works once and stores only a hash", () => {
    const { db, m } = setup();
    const code = issueRecoveryCode(db, m.id);
    const row = db.prepare("SELECT recovery_hash FROM members WHERE id = ?").get(m.id) as any;
    expect(row.recovery_hash).not.toBe(code);
    expect(verifyRecoveryCode(db, m.id, code)).toBe(true);
    expect(verifyRecoveryCode(db, m.id, code)).toBe(false);
  });

  it("rejects a wrong code", () => {
    const { db, m } = setup();
    issueRecoveryCode(db, m.id);
    expect(verifyRecoveryCode(db, m.id, "wrong")).toBe(false);
  });
});
