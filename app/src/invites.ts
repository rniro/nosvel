import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export const PORTAL_INVITE_TTL_MS = 10 * 60 * 1000;

export function issuePortalInvite(db: DatabaseSync, now: Date = new Date()): { id: string; expiresAt: string } {
  if (findUsableSimplexLinkRequest(db, now)) throw new Error("simplex link request pending");
  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + PORTAL_INVITE_TTL_MS).toISOString();
  db.prepare("INSERT INTO portal_invites (id, issued_at, expires_at) VALUES (?, ?, ?)").run(
    id,
    now.toISOString(),
    expiresAt,
  );
  return { id, expiresAt };
}

export function findUsablePortalInvite(
  db: DatabaseSync,
  now: Date = new Date(),
): { id: string } | null {
  const row = db
    .prepare("SELECT id FROM portal_invites WHERE used_at IS NULL AND expires_at > ? ORDER BY issued_at LIMIT 1")
    .get(now.toISOString()) as { id: string } | undefined;
  return row ?? null;
}

export function consumePortalInvite(db: DatabaseSync, id: string, now: Date = new Date()): boolean {
  const res = db
    .prepare("UPDATE portal_invites SET used_at = ? WHERE id = ? AND used_at IS NULL")
    .run(now.toISOString(), id);
  return Number(res.changes) > 0;
}

export function findUsablePortalInviteById(db: DatabaseSync, id: string, now: Date = new Date()): { id: string } | null {
  if (!id) return null;
  const row = db
    .prepare("SELECT id FROM portal_invites WHERE id = ? AND used_at IS NULL AND expires_at > ?")
    .get(id, now.toISOString()) as { id: string } | undefined;
  return row ?? null;
}

export function restorePortalInvite(db: DatabaseSync, id: string): void {
  db.prepare("UPDATE portal_invites SET used_at = NULL WHERE id = ?").run(id);
}

export const LOGIN_TOKEN_TTL_MS = 15 * 60 * 1000;

export function issueLoginToken(
  db: DatabaseSync,
  memberId: string,
  now: Date = new Date(),
  ttlMs: number = LOGIN_TOKEN_TTL_MS,
): { token: string; expiresAt: string } {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  db.prepare("DELETE FROM login_tokens WHERE expires_at <= ?").run(now.toISOString());
  db.prepare(
    "INSERT INTO login_tokens (token_hash, member_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  ).run(hashToken(token), memberId, expiresAt, now.toISOString());
  return { token, expiresAt };
}

export function consumeLoginToken(
  db: DatabaseSync,
  token: string,
  now: Date = new Date(),
): string | null {
  if (!token) return null;
  const hash = hashToken(token);
  const row = db
    .prepare("SELECT member_id FROM login_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .get(hash, now.toISOString()) as { member_id: string } | undefined;
  if (!row) return null;
  const res = db
    .prepare("UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .run(now.toISOString(), hash, now.toISOString());
  return Number(res.changes) === 1 ? row.member_id : null;
}

export const SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export function issueSetupToken(db: DatabaseSync, memberId: string, now: Date = new Date()): { token: string; expiresAt: string } {
  const token = randomBytes(24).toString("base64url");
  const expiresAt = new Date(now.getTime() + SETUP_TOKEN_TTL_MS).toISOString();
  db.prepare("INSERT INTO setup_tokens (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(
    hashToken(token),
    memberId,
    expiresAt,
  );
  return { token, expiresAt };
}

export function findUsableSetupToken(
  db: DatabaseSync,
  token: string,
  now: Date = new Date(),
): { memberId: string } | null {
  const row = db
    .prepare("SELECT member_id FROM setup_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .get(hashToken(token), now.toISOString()) as { member_id: string } | undefined;
  return row ? { memberId: row.member_id } : null;
}

export function consumeSetupToken(db: DatabaseSync, token: string, now: Date = new Date()): boolean {
  const res = db
    .prepare("UPDATE setup_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL")
    .run(now.toISOString(), hashToken(token));
  return Number(res.changes) > 0;
}

export function restoreSetupToken(db: DatabaseSync, token: string): void {
  db.prepare("UPDATE setup_tokens SET used_at = NULL WHERE token_hash = ?").run(hashToken(token));
}

export function createShortLink(
  db: DatabaseSync,
  target: string,
  ttlMs: number = PORTAL_INVITE_TTL_MS,
  now: Date = new Date(),
): { id: string } {
  const id = randomBytes(6).toString("base64url");
  db.prepare("INSERT INTO short_links (id, target, expires_at) VALUES (?, ?, ?)").run(
    id,
    target,
    new Date(now.getTime() + ttlMs).toISOString(),
  );
  return { id };
}

export function findShortLink(db: DatabaseSync, id: string, now: Date = new Date()): string | null {
  const row = db
    .prepare("SELECT target FROM short_links WHERE id = ? AND expires_at > ?")
    .get(id, now.toISOString()) as { target: string } | undefined;
  return row?.target ?? null;
}

export const SIMPLEX_LINK_TTL_MS = 10 * 60 * 1000;

export function issueSimplexLinkRequest(db: DatabaseSync, memberId: string, now: Date = new Date()): { id: string; expiresAt: string } {
  db.prepare("DELETE FROM simplex_link_requests WHERE used_at IS NULL AND expires_at <= ?").run(now.toISOString());
  if (findUsableSimplexLinkRequest(db, now)) throw new Error("simplex link request pending");
  if (findUsablePortalInvite(db, now)) throw new Error("portal invite pending");
  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + SIMPLEX_LINK_TTL_MS).toISOString();
  db.prepare("INSERT INTO simplex_link_requests (id, member_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(id, memberId, now.toISOString(), expiresAt);
  return { id, expiresAt };
}

export function findUsableSimplexLinkRequest(db: DatabaseSync, now: Date = new Date()): { id: string; memberId: string } | null {
  const row = db.prepare("SELECT id, member_id FROM simplex_link_requests WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1").get(now.toISOString()) as { id: string; member_id: string } | undefined;
  return row ? { id: row.id, memberId: row.member_id } : null;
}

export function consumeSimplexLinkRequest(db: DatabaseSync, id: string, now: Date = new Date()): boolean {
  const res = db.prepare("UPDATE simplex_link_requests SET used_at = ? WHERE id = ? AND used_at IS NULL").run(now.toISOString(), id);
  return Number(res.changes) === 1;
}

export const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;

export function issuePasswordResetToken(db: DatabaseSync, memberId: string, now: Date = new Date(), ttlMs: number = PASSWORD_RESET_TTL_MS): { token: string; expiresAt: string } {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  db.prepare("DELETE FROM password_reset_tokens WHERE expires_at <= ?").run(now.toISOString());
  db.prepare("INSERT INTO password_reset_tokens (token_hash, member_id, expires_at, created_at) VALUES (?, ?, ?, ?)").run(hashToken(token), memberId, expiresAt, now.toISOString());
  return { token, expiresAt };
}

export function findUsablePasswordResetToken(db: DatabaseSync, token: string, now: Date = new Date()): { memberId: string } | null {
  if (!token) return null;
  const row = db.prepare("SELECT member_id FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").get(hashToken(token), now.toISOString()) as { member_id: string } | undefined;
  return row ? { memberId: row.member_id } : null;
}

export function consumePasswordResetToken(db: DatabaseSync, token: string, now: Date = new Date()): boolean {
  const res = db.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").run(now.toISOString(), hashToken(token), now.toISOString());
  return Number(res.changes) === 1;
}

export function restorePasswordResetToken(db: DatabaseSync, token: string): void {
  db.prepare("UPDATE password_reset_tokens SET used_at = NULL WHERE token_hash = ?").run(hashToken(token));
}
