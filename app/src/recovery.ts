import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function issueRecoveryCode(db: DatabaseSync, memberId: string): string {
  const code = randomBytes(16).toString("base64url");
  db.prepare("UPDATE members SET recovery_hash = ? WHERE id = ?").run(sha256(code), memberId);
  return code;
}

export function verifyRecoveryCode(db: DatabaseSync, memberId: string, code: string): boolean {
  const row = db.prepare("SELECT recovery_hash FROM members WHERE id = ?").get(memberId) as
    | { recovery_hash: string | null }
    | undefined;
  if (!row?.recovery_hash) return false;
  const expected = Buffer.from(row.recovery_hash, "hex");
  const actual = Buffer.from(sha256(code), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
  db.prepare("UPDATE members SET recovery_hash = NULL WHERE id = ?").run(memberId);
  return true;
}
