import { createChallenge, verifySolution } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/sha";
import type { Payload } from "altcha-lib/types";

export function createAltcha(opts: { hmacKey: string; cost?: number }) {
  return {
    challenge() {
      return createChallenge({
        algorithm: "SHA-256",
        cost: opts.cost ?? 500,
        deriveKey,
        hmacSignatureSecret: opts.hmacKey,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      });
    },
    async verify(payload: unknown): Promise<boolean> {
      if (typeof payload !== "string" || !payload) return false;
      let decoded: Payload;
      try {
        decoded = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as Payload;
      } catch {
        return false;
      }
      if (!decoded?.challenge || !decoded?.solution) return false;
      try {
        const result = await verifySolution({
          challenge: decoded.challenge,
          solution: decoded.solution,
          deriveKey,
          hmacSignatureSecret: opts.hmacKey,
        });
        return result.verified;
      } catch {
        return false;
      }
    },
  };
}
