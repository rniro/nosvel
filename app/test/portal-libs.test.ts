import { describe, it, expect } from "vitest";
import { parseDbipCsv, lookupCountry } from "../src/geoip.js";
import { createAltcha } from "../src/altcha.js";
import { solveChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/sha";
import { createSessionSigner, readCookie } from "../src/session.js";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createInviteGuard } from "../src/guards.js";

describe("geoip", () => {
  it("parses and looks up IPv4 ranges", () => {
    const ranges = parseDbipCsv("1.0.0.0,1.0.0.255,AU\n133.0.0.0,133.255.255.255,JP\n::1,::1,ZZ\n");
    expect(lookupCountry(ranges, "133.12.34.56")).toBe("JP");
    expect(lookupCountry(ranges, "1.0.0.5")).toBe("AU");
    expect(lookupCountry(ranges, "8.8.8.8")).toBeNull();
  });
});

describe("altcha", () => {
  it("accepts a solved challenge and rejects a bad payload", async () => {
    const altcha = createAltcha({ hmacKey: "test-key", cost: 50 });
    const challenge = await altcha.challenge();
    const sol = await solveChallenge({ challenge, deriveKey });
    expect(sol).not.toBeNull();
    const payload = Buffer.from(JSON.stringify({ challenge, solution: sol! })).toString("base64");
    expect(await altcha.verify(payload)).toBe(true);
    expect(await altcha.verify("bogus")).toBe(false);
    const forged = Buffer.from(JSON.stringify({ challenge, solution: { ...sol!, counter: sol!.counter + 1 } })).toString("base64");
    expect(await altcha.verify(forged)).toBe(false);
  });
});

describe("session", () => {
  it("issues and verifies signed cookies", () => {
    const signer = createSessionSigner("s3cret");
    const token = signer.issue("m-1");
    expect(signer.verify(token)).toBe("m-1");
    expect(signer.verify(token + "x")).toBeNull();
    expect(createSessionSigner("other").verify(token)).toBeNull();
    expect(readCookie("a=1; mc_session=" + token, "mc_session")).toBe(token);
  });
});

describe("invite guard", () => {
  it("persists per-IP cooldown across guard instances", () => {
    const db = openDb(":memory:");
    migrate(db);
    let now = 1_000_000;
    const first = createInviteGuard({ db, maxMembers: 10, now: () => now });
    expect(first.check("1.2.3.4")).toEqual({ ok: true });
    const restarted = createInviteGuard({ db, maxMembers: 10, now: () => now + 1000 });
    expect(restarted.check("1.2.3.4").ok).toBe(false);
    expect(restarted.check("5.6.7.8")).toEqual({ ok: true });
    now += 60 * 60 * 1000;
    expect(restarted.check("1.2.3.4")).toEqual({ ok: true });
  });
});
