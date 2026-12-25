import { createHmac, timingSafeEqual } from "node:crypto";

type Payload = { m: string; s: string; exp: number };

export function issueStreamToken(secret: string, memberId: string, songId: string, ttlMs = 5 * 60 * 1000): string {
  const payload = Buffer.from(JSON.stringify({ m: memberId, s: songId, exp: Date.now() + ttlMs })).toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return payload + "." + sig;
}

export function verifyStreamToken(secret: string, token: string): { memberId: string; songId: string } | null {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Payload;
    if (!data.m || !data.s || !Number.isFinite(data.exp) || data.exp < Date.now()) return null;
    return { memberId: data.m, songId: data.s };
  } catch {
    return null;
  }
}
