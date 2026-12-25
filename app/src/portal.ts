import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { decorateHtml, langFromRequest } from "./i18n.js";
import { registerPortalExtras } from "./extras.js";
import { createPortalContext, type PortalDeps } from "./portal/context.js";
import { page } from "./portal/html.js";
import { registerAssets } from "./portal/assets.js";
import { registerPages } from "./portal/pages.js";
import { registerAuth } from "./portal/auth.js";
import { registerAccount } from "./portal/account.js";
import { registerPlaylists } from "./portal/playlists.js";
import { registerLibrary } from "./portal/library.js";
import { registerAdd } from "./portal/add.js";
import { registerAdmin } from "./portal/admin.js";

export type { PortalDeps } from "./portal/context.js";

const CSP = "default-src 'self'; img-src 'self' https://i.ytimg.com data:; style-src 'self'; script-src 'self' blob:; worker-src 'self' blob:; frame-src https://www.youtube-nocookie.com; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";

export function createPortalApp(deps: PortalDeps): Hono {
  const app = new Hono();
  const ctx = createPortalContext(deps);
  const { reportedRequests, reportPortalError } = ctx;

  app.onError((err, c) => {
    let path = "";
    try { path = new URL(c.req.url).pathname; } catch {}
    reportPortalError(c, `HTTP ${c.req.method} ${path}`, err, { status: 500 });
    return c.text("Internal Server Error", 500);
  });
  app.use("/share/*", async (c, next) => {
    await next();
    if (c.res.status >= 500 && !reportedRequests.has(c.req.raw)) {
      let path = "";
      try { path = new URL(c.req.url).pathname; } catch {}
      reportPortalError(c, `HTTP ${c.req.method} ${path} ${c.res.status}`, new Error(`HTTP ${c.res.status}`), { status: c.res.status });
    }
  });

  app.use("/share/*", async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
      const origin = c.req.header("origin");
      let expectedOrigin = "";
      let configuredOrigin = "";
      try { expectedOrigin = new URL(c.req.url).origin; } catch {}
      try { configuredOrigin = new URL(deps.publicUrl ?? "https://nosvel.example.com").origin; } catch {}
      const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0].trim();
      const hostHeader = c.req.header("host");
      if (hostHeader && (forwardedProto === "http" || forwardedProto === "https")) {
        expectedOrigin = `${forwardedProto}://${hostHeader}`;
      }
      if (origin && origin !== expectedOrigin && origin !== configuredOrigin) {
        return c.text("Forbidden", 403);
      }
      const site = c.req.header("sec-fetch-site");
      if (!origin && site && site !== "same-origin" && site !== "none") {
        return c.text("Forbidden", 403);
      }
    }
    await next();
  });

  app.use("/share/*", async (c, next) => {
    await next();
    const contentType = c.res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html")) return;
    const lang = langFromRequest(c.req.header("cookie"), c.req.query("lang"), c.req.header("accept-language"));
    const url = new URL(c.req.url);
    url.searchParams.delete("lang");
    const nextPath = url.pathname + (url.search || "");
    const original = await c.res.text();
    const html = decorateHtml(original, lang, nextPath);
    const headers = new Headers(c.res.headers);
    headers.delete("content-length");
    headers.set("content-security-policy", CSP);
    c.res = new Response(html, { status: c.res.status, headers });
  });

  registerPages(app, ctx);
  registerAssets(app, ctx);
  registerAuth(app, ctx);
  registerAccount(app, ctx);
  registerPlaylists(app, ctx);
  registerLibrary(app, ctx);
  registerAdd(app, ctx);
  registerAdmin(app, ctx);

  registerPortalExtras(app, deps, { current: ctx.current, page });
  return app;
}

export async function createPortalServer(deps: PortalDeps & { port?: number; host?: string }): Promise<{ server: Server; url: string; app: Hono }> {
  const app = createPortalApp(deps);
  const server = await new Promise<Server>((resolve) => {
    const s = serve({ fetch: app.fetch, port: deps.port ?? 8080, hostname: deps.host ?? "0.0.0.0" }, () => resolve(s as unknown as Server));
  });
  const addr = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${addr.port}`, app };
}
