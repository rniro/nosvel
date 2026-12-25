import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";

export async function createHealthServer(deps: {
  db: DatabaseSync;
  port?: number;
  host?: string;
}): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/share/health") {
      const row = deps.db.prepare("SELECT COUNT(*) AS n FROM members").get() as { n: number };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, members: Number(row.n) }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(deps.port ?? 0, deps.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}
