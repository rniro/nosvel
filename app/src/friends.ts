import type { DatabaseSync } from "node:sqlite";
import { findByUsername } from "./members.js";

export type FriendRef = { id: string; username: string };
export type FriendRequest = FriendRef & { createdAt: string };
export type RequestResult =
  | { ok: true }
  | { ok: false; reason: "self" | "not_found" | "already_friends" | "already_requested" | "reverse_pending" };

export function areFriends(db: DatabaseSync, a: string, b: string): boolean {
  if (!a || !b || a === b) return false;
  const row = db
    .prepare(
      "SELECT 1 FROM friendships WHERE status = 'accepted' AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)) LIMIT 1",
    )
    .get(a, b, b, a);
  return row !== undefined;
}

export function requestFriend(db: DatabaseSync, requesterId: string, targetUsername: string, now: Date = new Date()): RequestResult {
  const target = findByUsername(db, targetUsername);
  if (!target || target.status !== "active") return { ok: false, reason: "not_found" };
  if (target.id === requesterId) return { ok: false, reason: "self" };
  if (areFriends(db, requesterId, target.id)) return { ok: false, reason: "already_friends" };
  const existing = db
    .prepare(
      "SELECT requester_id, addressee_id, status FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?) LIMIT 1",
    )
    .get(requesterId, target.id, target.id, requesterId) as { requester_id: string; status: string } | undefined;
  if (existing) {
    if (existing.status === "accepted") return { ok: false, reason: "already_friends" };
    return { ok: false, reason: existing.requester_id === requesterId ? "already_requested" : "reverse_pending" };
  }
  db.prepare(
    "INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, 'pending', ?)",
  ).run(requesterId, target.id, now.toISOString());
  return { ok: true };
}

export function acceptFriend(db: DatabaseSync, addresseeId: string, requesterId: string, now: Date = new Date()): boolean {
  const res = db
    .prepare(
      "UPDATE friendships SET status = 'accepted', accepted_at = ? WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'",
    )
    .run(now.toISOString(), requesterId, addresseeId);
  return Number(res.changes) === 1;
}

export function rejectFriend(db: DatabaseSync, addresseeId: string, requesterId: string): boolean {
  const res = db
    .prepare("DELETE FROM friendships WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'")
    .run(requesterId, addresseeId);
  return Number(res.changes) === 1;
}

export function cancelFriendRequest(db: DatabaseSync, requesterId: string, addresseeId: string): boolean {
  const res = db
    .prepare("DELETE FROM friendships WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'")
    .run(requesterId, addresseeId);
  return Number(res.changes) === 1;
}

export function removeFriend(db: DatabaseSync, memberId: string, otherId: string): boolean {
  const res = db
    .prepare(
      "DELETE FROM friendships WHERE status = 'accepted' AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))",
    )
    .run(memberId, otherId, otherId, memberId);
  return Number(res.changes) > 0;
}

export function listFriends(db: DatabaseSync, memberId: string): FriendRef[] {
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.username AS username FROM friendships f
       JOIN members m ON m.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
       WHERE f.status = 'accepted' AND (f.requester_id = ? OR f.addressee_id = ?) AND m.status = 'active'
       ORDER BY m.username ASC`,
    )
    .all(memberId, memberId, memberId) as FriendRef[];
  return rows.map((r) => ({ id: r.id, username: r.username }));
}

export function listIncomingRequests(db: DatabaseSync, memberId: string): FriendRequest[] {
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.username AS username, f.created_at AS createdAt FROM friendships f
       JOIN members m ON m.id = f.requester_id
       WHERE f.addressee_id = ? AND f.status = 'pending' AND m.status = 'active'
       ORDER BY f.created_at ASC`,
    )
    .all(memberId) as FriendRequest[];
  return rows.map((r) => ({ id: r.id, username: r.username, createdAt: r.createdAt }));
}

export function listOutgoingRequests(db: DatabaseSync, memberId: string): FriendRequest[] {
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.username AS username, f.created_at AS createdAt FROM friendships f
       JOIN members m ON m.id = f.addressee_id
       WHERE f.requester_id = ? AND f.status = 'pending' AND m.status = 'active'
       ORDER BY f.created_at ASC`,
    )
    .all(memberId) as FriendRequest[];
  return rows.map((r) => ({ id: r.id, username: r.username, createdAt: r.createdAt }));
}
