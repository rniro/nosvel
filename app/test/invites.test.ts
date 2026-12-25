import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { issueSetupToken, findUsableSetupToken, consumeSetupToken, createShortLink, findShortLink, issueSimplexLinkRequest, issuePortalInvite } from "../src/invites.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const m = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  return { db, m };
}

describe("setup tokens", () => {
  it("stores only the hash and is usable once", () => {
    const { db, m } = setup();
    const { token } = issueSetupToken(db, m.id);
    const raw = db.prepare("SELECT token_hash FROM setup_tokens").get() as { token_hash: string };
    expect(raw.token_hash).not.toBe(token);
    expect(findUsableSetupToken(db, token)?.memberId).toBe(m.id);
    expect(consumeSetupToken(db, token)).toBe(true);
    expect(findUsableSetupToken(db, token)).toBeNull();
    expect(consumeSetupToken(db, token)).toBe(false);
  });

  it("resolves short links until expiry", () => {
    const { db } = setup();
    const now = new Date("2026-01-01T00:00:00Z");
    const { id } = createShortLink(db, "simplex:/invitation#x", 1000, now);
    expect(findShortLink(db, id, new Date("2026-01-01T00:00:00Z"))).toBe("simplex:/invitation#x");
    expect(findShortLink(db, id, new Date("2026-01-01T00:00:02Z"))).toBeNull();
  });

  it("rejects an expired token", () => {
    const { db, m } = setup();
    const now = new Date("2026-01-01T00:00:00Z");
    const { token } = issueSetupToken(db, m.id, now);
    expect(findUsableSetupToken(db, token, new Date("2026-01-03T00:00:00Z"))).toBeNull();
  });
});

describe("simplex link binding requests", () => {
  it("allows only one pending link and rejects mixing relink with new-member invites", () => {
    const { db, m } = setup();
    const now = new Date("2026-01-01T00:00:00Z");
    issueSimplexLinkRequest(db, m.id, now);
    expect(() => issueSimplexLinkRequest(db, m.id, now)).toThrow(/pending/);
    expect(() => issuePortalInvite(db, now)).toThrow(/pending/);
    const later = new Date("2026-01-01T00:11:00Z");
    expect(() => issuePortalInvite(db, later)).not.toThrow();
    expect(() => issueSimplexLinkRequest(db, m.id, later)).toThrow(/portal invite/);
  });
});
