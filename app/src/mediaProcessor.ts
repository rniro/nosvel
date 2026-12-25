import type { TrackResult } from "./pipeline.js";

export async function processUploadRemote(
  baseUrl: string,
  job: { jobId: string; memberId: string },
): Promise<TrackResult> {
  const url = baseUrl.replace(/\/+$/, "") + "/process";
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(job),
      signal: AbortSignal.timeout(330_000),
    });
  } catch (err) {
    throw new Error("media processor unavailable: " + (err instanceof Error ? err.message : String(err)));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let msg = text;
    try { const data = JSON.parse(text) as { error?: unknown }; if (typeof data.error === "string") msg = data.error; } catch {}
    throw new Error("media processor failed: " + msg.slice(0, 300));
  }
  return (await res.json()) as TrackResult;
}
