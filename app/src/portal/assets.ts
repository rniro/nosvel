import type { Hono } from "hono";
import { readFile } from "node:fs/promises";
import type { PortalContext } from "./context.js";
import { langFromRequest, translateText, type Lang } from "../i18n.js";

export function registerAssets(app: Hono, _ctx: PortalContext): void {
  const publicText = (name: string, type: string) => {
    let cached: Promise<string> | null = null;
    app.get(`/share/assets/${name}`, async (c) => {
      cached ??= readFile(new URL(`../../public/${name}`, import.meta.url), "utf8").catch(() => "");
      return new Response(await cached, { headers: { "content-type": type } });
    });
  };
  publicText("portal.css", "text/css; charset=utf-8");

  const translatedJs = new Map<Lang, string>();
  let portalJs: Promise<string> | null = null;
  app.get("/share/assets/portal.js", async (c) => {
    portalJs ??= readFile(new URL("../../public/portal.js", import.meta.url), "utf8").catch(() => "");
    const original = await portalJs;
    const lang = langFromRequest(c.req.header("cookie"), c.req.query("lang"), c.req.header("accept-language"));
    let body = translatedJs.get(lang);
    if (body === undefined) {
      body = lang === "ja" ? original : translateText(original, lang);
      translatedJs.set(lang, body);
    }
    return new Response(body, { headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "private, max-age=300",
      vary: "Cookie, Accept-Language",
    } });
  });

  let altchaJs: Promise<string> | null = null;
  app.get("/share/assets/altcha.js", async (c) => {
    altchaJs ??= readFile(new URL("../../node_modules/altcha/dist/main/altcha.min.js", import.meta.url), "utf8").catch(() => "");
    return new Response(await altchaJs, { headers: { "content-type": "text/javascript; charset=utf-8" } });
  });

  let iconPromises: { site: Promise<Buffer>; simplex: Promise<Buffer> } | null = null;
  app.get("/share/manifest.webmanifest", (c) => c.json({
    name: "Nosvel Music Community Server",
    short_name: "Nosvel",
    description: "Nosvel 音楽コミュニティ",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: "/share/assets/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/share/assets/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  }, 200, { "content-type": "application/manifest+json; charset=utf-8" }));

  app.get("/share/sw.js", (c) => new Response(
    'self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",(e)=>e.waitUntil(self.clients.claim()));self.addEventListener("fetch",()=>{});',
    { headers: { "content-type": "application/javascript; charset=utf-8", "service-worker-allowed": "/", "cache-control": "no-cache" } },
  ));

  let pwaIconPromises: { i192: Promise<Buffer>; i512: Promise<Buffer> } | null = null;
  const pwaIcon = (size: "i192" | "i512") => {
    pwaIconPromises ??= {
      i192: readFile(new URL("../../public/icon-192.png", import.meta.url)),
      i512: readFile(new URL("../../public/icon-512.png", import.meta.url)),
    };
    return pwaIconPromises[size];
  };
  app.get("/share/assets/icon-192.png", async (c) => new Response(new Uint8Array(await pwaIcon("i192")), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } }));
  app.get("/share/assets/icon-512.png", async (c) => new Response(new Uint8Array(await pwaIcon("i512")), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } }));

  app.get("/share/assets/icon.png", async (c) => {
    iconPromises ??= {
      site: readFile(new URL("../../public/site-icon.png", import.meta.url)),
      simplex: readFile(new URL("../../public/simplex-chat.png", import.meta.url)),
    };
    const data = await iconPromises.site;
    return new Response(new Uint8Array(data), {
      headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
    });
  });
  app.get("/share/assets/simplex-chat.png", async (c) => {
    iconPromises ??= {
      site: readFile(new URL("../../public/site-icon.png", import.meta.url)),
      simplex: readFile(new URL("../../public/simplex-chat.png", import.meta.url)),
    };
    const data = await iconPromises.simplex;
    return new Response(new Uint8Array(data), {
      headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
    });
  });
}
