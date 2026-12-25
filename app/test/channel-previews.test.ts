import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import {
  createChannelPreview,
  deleteChannelPreview,
  getChannelPreview,
} from "../src/channelPreviews.js";

describe("channel previews", () => {
  it("stores previews per member and expires them", () => {
    const db = openDb(":memory:");
    migrate(db);
    const alice = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
    const bob = createMember(db, { navidromeUserId: "nd-2", username: "bob" });
    const now = new Date("2026-12-24T00:00:00Z");
    const id = createChannelPreview(
      db,
      alice.id,
      {
        title: "Channel",
        channelUrl: "https://www.youtube.com/@c/videos",
        items: [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "A", uploader: "C", durationSec: 10 }],
        truncated: true,
      },
      now,
    );
    const preview = getChannelPreview(db, id, alice.id, now);
    expect(preview).toMatchObject({ channelTitle: "Channel", truncated: true });
    expect(preview!.items).toHaveLength(1);
    expect(getChannelPreview(db, id, bob.id, now)).toBeNull();
    expect(getChannelPreview(db, id, alice.id, new Date(now.getTime() + 31 * 60 * 1000))).toBeNull();
    deleteChannelPreview(db, id, alice.id);
    expect(getChannelPreview(db, id, alice.id, now)).toBeNull();
  });
});
