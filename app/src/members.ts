import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { issueLicense } from "./licenses.js";

export type Member = {
  id: string;
  navidromeUserId: string;
  username: string;
  simplexContact: string | null;
  status: "active" | "deleted";
  bio: string;
};

type MemberRow = {
  id: string;
  navidrome_user_id: string;
  username: string;
  simplex_contact: string | null;
  bio: string;
  status: "active" | "deleted";
};

const SELECT = "SELECT id, navidrome_user_id, username, simplex_contact, bio, status FROM members";

function toMember(row: MemberRow): Member {
  return {
    id: row.id,
    navidromeUserId: row.navidrome_user_id,
    username: row.username,
    simplexContact: row.simplex_contact,
    bio: row.bio ?? "",
    status: row.status,
  };
}

export function createMember(
  db: DatabaseSync,
  input: { id?: string; navidromeUserId: string; username: string; simplexContact?: string | null },
): Member {
  const id = input.id ?? randomUUID();
  const simplexContact = input.simplexContact ?? null;
  db.prepare(
    "INSERT INTO members (id, navidrome_user_id, username, simplex_contact, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, input.navidromeUserId, input.username, simplexContact, new Date().toISOString());
  issueLicense(db, id);
  if (simplexContact) {
    db.prepare("INSERT OR IGNORE INTO member_simplex_contacts (contact_id, member_id, created_at) VALUES (?, ?, ?)").run(simplexContact, id, new Date().toISOString());
  }
  return { id, navidromeUserId: input.navidromeUserId, username: input.username, simplexContact, bio: "", status: "active" };
}

export function findBySimplexContact(db: DatabaseSync, contact: string): Member | undefined {
  const row = db
    .prepare(`SELECT m.id, m.navidrome_user_id, m.username, m.simplex_contact, m.bio, m.status FROM member_simplex_contacts c JOIN members m ON m.id = c.member_id WHERE c.contact_id = ?`)
    .get(contact) as MemberRow | undefined;
  return row ? toMember(row) : undefined;
}

export function findByUsername(db: DatabaseSync, username: string): Member | undefined {
  const row = db.prepare(`${SELECT} WHERE username = ?`).get(username) as MemberRow | undefined;
  return row ? toMember(row) : undefined;
}

export function findActiveById(db: DatabaseSync, id: string): Member | null {
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(id) as MemberRow | undefined;
  return row && row.status === "active" ? toMember(row) : null;
}

export function updateUsername(db: DatabaseSync, memberId: string, username: string): void {
  db.prepare("UPDATE members SET username = ? WHERE id = ?").run(username, memberId);
}

export function updateBio(db: DatabaseSync, memberId: string, bio: string): void {
  db.prepare("UPDATE members SET bio = ? WHERE id = ?").run(bio, memberId);
}

export function requireActiveMember(db: DatabaseSync, contact: string): Member | null {
  const member = findBySimplexContact(db, contact);
  return member && member.status === "active" ? member : null;
}

export function softDeleteMember(db: DatabaseSync, memberId: string): void {
  db.prepare("UPDATE members SET status = 'deleted', deleted_at = ? WHERE id = ?").run(new Date().toISOString(), memberId);
}

export function sessionsRevokedBefore(db: DatabaseSync, memberId: string): number {
  const row = db.prepare("SELECT revoked_before FROM session_revocations WHERE member_id = ?").get(memberId) as { revoked_before: number } | undefined;
  return Number(row?.revoked_before ?? 0);
}

export function revokeMemberSessions(db: DatabaseSync, memberId: string, nowMs: number = Date.now()): void {
  db.prepare(
    "INSERT INTO session_revocations (member_id, revoked_before) VALUES (?, ?) ON CONFLICT(member_id) DO UPDATE SET revoked_before = excluded.revoked_before",
  ).run(memberId, nowMs + 1);
}

export function listSimplexContacts(db: DatabaseSync, memberId: string): string[] {
  const rows = db.prepare("SELECT contact_id FROM member_simplex_contacts WHERE member_id = ? ORDER BY created_at ASC").all(memberId) as { contact_id: string }[];
  return rows.map((r) => r.contact_id);
}

export function addSimplexContact(db: DatabaseSync, memberId: string, contactId: string): "ok" | "used" {
  const existing = db.prepare("SELECT member_id FROM member_simplex_contacts WHERE contact_id = ?").get(contactId) as { member_id: string } | undefined;
  if (existing) return existing.member_id === memberId ? "ok" : "used";
  db.prepare("INSERT INTO member_simplex_contacts (contact_id, member_id, created_at) VALUES (?, ?, ?)").run(contactId, memberId, new Date().toISOString());
  return "ok";
}

export function deleteMemberAccount(db: DatabaseSync, memberId: string, now: Date = new Date()): void {
  const iso = now.toISOString();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM member_simplex_contacts WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM push_subscriptions WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM notifications WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM track_cache WHERE track_id IN (SELECT id FROM library_tracks WHERE member_id = ?)").run(memberId);
    db.prepare("DELETE FROM subsonic_play_history WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_bookmarks WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_playback_positions WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_play_queue WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_radio_stations WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_shares WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM podcast_episodes WHERE channel_id IN (SELECT id FROM podcast_channels WHERE member_id = ?)").run(memberId);
    db.prepare("DELETE FROM podcast_channels WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_ratings WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_chat_messages WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM subsonic_stars WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM library_tracks WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?").run(memberId, memberId);
    db.prepare("DELETE FROM download_items WHERE job_id IN (SELECT id FROM download_jobs WHERE member_id = ?)").run(memberId);
    db.prepare("DELETE FROM download_jobs WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM upload_jobs WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM playlist_items WHERE playlist_id IN (SELECT id FROM playlists WHERE member_id = ?)").run(memberId);
    db.prepare("DELETE FROM playlist_covers WHERE playlist_id IN (SELECT id FROM playlists WHERE member_id = ?)").run(memberId);
    db.prepare("DELETE FROM playlists WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM added_tracks WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM channel_previews WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM passkeys WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM password_reset_tokens WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM simplex_link_requests WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM feedback WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM licenses WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM setup_tokens WHERE member_id = ?").run(memberId);
    db.prepare("DELETE FROM login_tokens WHERE member_id = ?").run(memberId);
    db.prepare("UPDATE shared_tracks SET deleted_at = ? WHERE added_by = ? AND deleted_at IS NULL").run(iso, memberId);
    db.prepare(
      "UPDATE members SET status = 'deleted', username = ?, bio = '', simplex_contact = NULL, recovery_hash = NULL, deleted_at = ? WHERE id = ?",
    ).run(`deleted-${memberId.slice(0, 8)}`, iso, memberId);
    db.prepare("INSERT INTO session_revocations (member_id, revoked_before) VALUES (?, ?) ON CONFLICT(member_id) DO UPDATE SET revoked_before = excluded.revoked_before").run(memberId, now.getTime() + 1);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
