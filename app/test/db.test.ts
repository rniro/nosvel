import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";

describe("openDb", () => {
  it("opens an in-memory database with foreign keys enabled", () => {
    const db = openDb(":memory:");
    const row = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(row.foreign_keys).toBe(1);
  });
});
