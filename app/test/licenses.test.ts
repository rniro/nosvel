import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { getLicense, setLicensePlan, GB } from "../src/licenses.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

describe("licenses", () => {
  it("gives every new member the free 5GB license", () => {
    const db = setup();
    const m = createMember(db, { navidromeUserId: "nd-1", username: "m-abc" });
    const lic = getLicense(db, m.id);
    expect(lic?.plan).toBe("free");
    expect(lic?.quotaBytes).toBe(5 * GB);
  });

  it("grants the super license at 5GB", () => {
    const db = setup();
    const m = createMember(db, { navidromeUserId: "nd-2", username: "m-def" });
    setLicensePlan(db, m.id, "super");
    const lic = getLicense(db, m.id);
    expect(lic?.plan).toBe("super");
    expect(lic?.quotaBytes).toBe(5 * GB);
  });

  it("accepts a custom quota on consultation", () => {
    const db = setup();
    const m = createMember(db, { navidromeUserId: "nd-3", username: "m-ghi" });
    setLicensePlan(db, m.id, "custom", 10 * GB);
    expect(getLicense(db, m.id)?.quotaBytes).toBe(10 * GB);
  });

  it("returns undefined for unknown member", () => {
    const db = setup();
    expect(getLicense(db, "nope")).toBeUndefined();
  });
});
