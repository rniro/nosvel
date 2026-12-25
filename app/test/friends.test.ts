import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, findByUsername, updateBio } from "../src/members.js";
import {
  areFriends, requestFriend, acceptFriend, rejectFriend,
  cancelFriendRequest, removeFriend, listFriends,
  listIncomingRequests, listOutgoingRequests,
} from "../src/friends.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const a = createMember(db, { navidromeUserId: "nd-a", username: "alice" });
  const b = createMember(db, { navidromeUserId: "nd-b", username: "bob" });
  const c = createMember(db, { navidromeUserId: "nd-c", username: "carol" });
  return { db, a, b, c };
}

describe("friends", () => {
  it("requests, accepts, lists and removes mutual friendship", () => {
    const { db, a, b } = setup();
    expect(requestFriend(db, a.id, "bob")).toEqual({ ok: true });
    expect(areFriends(db, a.id, b.id)).toBe(false);
    expect(listOutgoingRequests(db, a.id).map((r) => r.id)).toEqual([b.id]);
    expect(listIncomingRequests(db, b.id).map((r) => r.id)).toEqual([a.id]);
    expect(acceptFriend(db, a.id, b.id)).toBe(false);
    expect(acceptFriend(db, b.id, a.id)).toBe(true);
    expect(areFriends(db, a.id, b.id)).toBe(true);
    expect(areFriends(db, b.id, a.id)).toBe(true);
    expect(listFriends(db, a.id).map((f) => f.id)).toEqual([b.id]);
    expect(removeFriend(db, b.id, a.id)).toBe(true);
    expect(areFriends(db, a.id, b.id)).toBe(false);
  });

  it("rejects self, unknown, duplicate, reverse pending and duplicate accepted requests", () => {
    const { db, a, b } = setup();
    expect(requestFriend(db, a.id, "alice")).toEqual({ ok: false, reason: "self" });
    expect(requestFriend(db, a.id, "nobody")).toEqual({ ok: false, reason: "not_found" });
    expect(requestFriend(db, a.id, "bob")).toEqual({ ok: true });
    expect(requestFriend(db, a.id, "bob")).toEqual({ ok: false, reason: "already_requested" });
    expect(requestFriend(db, b.id, "alice")).toEqual({ ok: false, reason: "reverse_pending" });
    acceptFriend(db, b.id, a.id);
    expect(requestFriend(db, a.id, "bob")).toEqual({ ok: false, reason: "already_friends" });
    expect(requestFriend(db, b.id, "alice")).toEqual({ ok: false, reason: "already_friends" });
  });

  it("rejects, cancels and refuses wrong-party operations", () => {
    const { db, a, b, c } = setup();
    requestFriend(db, a.id, "bob");
    expect(rejectFriend(db, c.id, a.id)).toBe(false);
    expect(cancelFriendRequest(db, b.id, a.id)).toBe(false);
    expect(rejectFriend(db, b.id, a.id)).toBe(true);
    expect(areFriends(db, a.id, b.id)).toBe(false);
    requestFriend(db, a.id, "bob");
    expect(cancelFriendRequest(db, a.id, b.id)).toBe(true);
    expect(listIncomingRequests(db, b.id)).toEqual([]);
  });

  it("updates bio and loads member bio", () => {
    const { db, a } = setup();
    updateBio(db, a.id, "music lover");
    expect(findByUsername(db, "alice")?.bio).toBe("music lover");
  });
});
