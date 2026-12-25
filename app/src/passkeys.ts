import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function rp(publicUrl: string | undefined): { rpID: string; origin: string } {
  const url = new URL(publicUrl ?? "https://nosvel.example.com");
  return { rpID: url.hostname, origin: url.origin };
}

export function listPasskeys(db: DatabaseSync, memberId: string): { id: string; createdAt: string; lastUsedAt: string | null }[] {
  return db.prepare("SELECT id, created_at, last_used_at FROM passkeys WHERE member_id = ? ORDER BY created_at DESC").all(memberId).map((r) => { const x = r as { id: string; created_at: string; last_used_at: string | null }; return { id: x.id, createdAt: x.created_at, lastUsedAt: x.last_used_at }; });
}

export function deletePasskey(db: DatabaseSync, memberId: string, id: string): boolean {
  const res = db.prepare("DELETE FROM passkeys WHERE id = ? AND member_id = ?").run(id, memberId);
  return Number(res.changes) === 1;
}

export function countPasskeys(db: DatabaseSync, memberId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE member_id = ?").get(memberId) as { n: number };
  return Number(row.n);
}

export async function issuePasskeyRegistration(db: DatabaseSync, member: { id: string; username: string }, publicUrl?: string) {
  const { rpID } = rp(publicUrl);
  const existing = db.prepare("SELECT id, transports FROM passkeys WHERE member_id = ?").all(member.id) as { id: string; transports: string | null }[];
  const excludeCredentials = existing.map((r) => ({ id: r.id, ...(r.transports ? { transports: JSON.parse(r.transports) as string[] } : {}) }));
  const options = await generateRegistrationOptions({
    rpName: "Nosvel",
    rpID,
    userName: member.username,
    userDisplayName: member.username,
    userID: new TextEncoder().encode(member.id),
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials,
  });
  const challengeId = randomUUID();
  const now = new Date();
  db.prepare("DELETE FROM webauthn_challenges WHERE expires_at <= ?").run(now.toISOString());
  db.prepare("INSERT INTO webauthn_challenges (id, member_id, challenge, kind, expires_at) VALUES (?, ?, ?, 'register', ?)").run(
    challengeId, member.id, options.challenge, new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString(),
  );
  return { options, challengeId };
}

export async function verifyPasskeyRegistration(
  db: DatabaseSync,
  memberId: string,
  challengeId: string,
  response: RegistrationResponseJSON,
  publicUrl?: string,
): Promise<boolean> {
  const challenge = db.prepare("SELECT challenge FROM webauthn_challenges WHERE id = ? AND member_id = ? AND kind = 'register' AND expires_at > ?").get(challengeId, memberId, new Date().toISOString()) as { challenge: string } | undefined;
  if (!challenge) return false;
  db.prepare("DELETE FROM webauthn_challenges WHERE id = ?").run(challengeId);
  const { rpID, origin } = rp(publicUrl);
  try {
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
    if (!result.verified) return false;
    const cred = result.registrationInfo.credential;
    db.prepare(
      "INSERT OR REPLACE INTO passkeys (id, member_id, public_key, counter, transports, device_type, backed_up, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      cred.id,
      memberId,
      Buffer.from(cred.publicKey).toString("base64url"),
      cred.counter,
      JSON.stringify(cred.transports ?? []),
      result.registrationInfo.credentialDeviceType,
      result.registrationInfo.credentialBackedUp ? 1 : 0,
      new Date().toISOString(),
    );
    return true;
  } catch {
    return false;
  }
}

export async function issuePasskeyLogin(db: DatabaseSync, publicUrl?: string) {
  const { rpID } = rp(publicUrl);
  const options = await generateAuthenticationOptions({ rpID, userVerification: "required", allowCredentials: [] });
  const challengeId = randomUUID();
  const now = new Date();
  db.prepare("DELETE FROM webauthn_challenges WHERE expires_at <= ?").run(now.toISOString());
  const n = (db.prepare("SELECT COUNT(*) AS n FROM webauthn_challenges WHERE kind = 'login'").get() as { n: number }).n;
  if (Number(n) > 1000) throw new Error("too many passkey challenges");
  db.prepare("INSERT INTO webauthn_challenges (id, member_id, challenge, kind, expires_at) VALUES (?, NULL, ?, 'login', ?)").run(
    challengeId, options.challenge, new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString(),
  );
  return { options, challengeId };
}

export async function verifyPasskeyLogin(
  db: DatabaseSync,
  challengeId: string,
  response: AuthenticationResponseJSON,
  publicUrl?: string,
): Promise<string | null> {
  const challenge = db.prepare("SELECT challenge FROM webauthn_challenges WHERE id = ? AND kind = 'login' AND expires_at > ?").get(challengeId, new Date().toISOString()) as { challenge: string } | undefined;
  if (!challenge) return null;
  db.prepare("DELETE FROM webauthn_challenges WHERE id = ?").run(challengeId);
  const row = db.prepare("SELECT id, member_id, public_key, counter, transports FROM passkeys WHERE id = ?").get(response.id) as
    | { id: string; member_id: string; public_key: string; counter: number; transports: string | null }
    | undefined;
  if (!row) return null;
  const { rpID, origin } = rp(publicUrl);
  try {
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: row.id,
        publicKey: new Uint8Array(Buffer.from(row.public_key, "base64url")),
        counter: Number(row.counter),
        transports: row.transports ? (JSON.parse(row.transports) as string[]) : undefined,
      },
      requireUserVerification: true,
    });
    if (!result.verified) return null;
    db.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?").run(
      result.authenticationInfo.newCounter,
      new Date().toISOString(),
      row.id,
    );
    return row.member_id;
  } catch {
    return null;
  }
}
