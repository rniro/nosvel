import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, findActiveById, softDeleteMember } from "../src/members.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

describe("members", () => {
  it("creates a member with a UUID and finds it by id", () => {
    const db = setup();
    const m = createMember(db, { navidromeUserId: "nd1", username: "alice" });
    expect(m.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(findActiveById(db, m.id)?.username).toBe("alice");
  });

  it("returns null for a deleted member", () => {
    const db = setup();
    const m = createMember(db, { navidromeUserId: "nd1", username: "alice" });
    softDeleteMember(db, m.id);
    expect(findActiveById(db, m.id)).toBeNull();
  });
});
