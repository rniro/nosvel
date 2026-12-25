import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createHealthServer } from "../src/health.js";

describe("health", () => {
  it("reports ok and the member count", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const { server, url } = await createHealthServer({ db });
    const res = await fetch(`${url}/share/health`);
    expect(await res.json()).toEqual({ ok: true, members: 0 });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
});
