import { describe, expect, it } from "vitest";
import { issueStreamToken, verifyStreamToken } from "../src/streamToken.js";

describe("stream tokens", () => {
  it("round-trips member and song identifiers", () => {
    const token = issueStreamToken("test-secret", "member-1", "song-1");

    expect(verifyStreamToken("test-secret", token)).toEqual({
      memberId: "member-1",
      songId: "song-1",
    });
  });

  it("rejects tampering, wrong secrets, malformed tokens, and expired tokens", () => {
    const token = issueStreamToken("test-secret", "member-1", "song-1");

    expect(verifyStreamToken("other-secret", token)).toBeNull();
    expect(verifyStreamToken("test-secret", token + "tampered")).toBeNull();
    expect(verifyStreamToken("test-secret", "malformed")).toBeNull();
    expect(verifyStreamToken(
      "test-secret",
      issueStreamToken("test-secret", "member-1", "song-1", -1),
    )).toBeNull();
  });
});
