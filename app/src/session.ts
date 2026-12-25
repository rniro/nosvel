import { createHmac, timingSafeEqual } from "node:crypto";

export function createSessionSigner(secret: string) {
  const sign = (data: string) => createHmac("sha256", secret).update(data).digest("base64url");
  return {
    issue(memberId: string, ttlMs = 7 * 24 * 3600 * 1000): string {
      const body = Buffer.from(JSON.stringify({ id: memberId, exp: Date.now() + ttlMs, iat: Date.now() })).toString("base64url");
      return `${body}.${sign(body)}`;
    },
    verify(token: string): string | null {
      const [body, mac] = token.split(".");
      if (!body || !mac) return null;
      const expected = sign(body);
      const a = Buffer.from(mac);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
      try {
        const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { id?: string; exp?: number };
        if (!data.id || !data.exp || data.exp < Date.now()) return null;
        return data.id;
      } catch {
        return null;
      }
    },
  };
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) {
      try {
        return decodeURIComponent(v.join("="));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function issuedAt(token: string): number | null {
  const [body] = token.split(".");
  if (!body) return null;
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { iat?: unknown };
    return typeof data.iat === "number" && Number.isFinite(data.iat) ? data.iat : null;
  } catch {
    return null;
  }
}
