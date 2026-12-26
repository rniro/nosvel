import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { loadDbipCsv } from "./geoip.js";
import { createNavidromeAdmin } from "./navidrome.js";
import { migrate } from "./schema.js";
import { createSimplexClient } from "./simplex/client.js";
import { createSerialQueue } from "./queue.js";
import { createRuntimeAlerts } from "./lifecycle.js";
import { createWebPush } from "./webPush.js";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";

export function loadBotIcon(): string | undefined {
  try {
    const bytes = readFileSync(new URL("../public/bot-icon.png", import.meta.url));
    return `data:image/png;base64,${bytes.toString("base64")}`;
  } catch {
    return undefined;
  }
}

export async function createBootstrap() {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  migrate(db);
  const avatarDir = resolve(dirname(config.dbPath), "avatars");
  const registrationQueue = createSerialQueue();
  const linkIssueQueue = createSerialQueue();

  const navidrome = createNavidromeAdmin({
    baseUrl: config.navidromeUrl,
    username: config.navidromeAdminUser,
    password: config.navidromeAdminPassword,
  });
  const simplex = createSimplexClient({ wsUrl: config.simplexWsUrl });
  const alerts = createRuntimeAlerts({ db, config, simplex });
  const webPush = createWebPush({
    db,
    config: {
      publicKey: config.webPushPublicKey,
      privateKey: config.webPushPrivateKey,
      subject: config.webPushSubject,
    },
  });
  const geoRanges = await loadDbipCsv(config.geoipCsvPath).catch((err) => {
    console.error("GeoIP DB load failed; invite issuing is disabled", err);
    alerts.report("GeoIP DB 読み込み", err);
    return [];
  });

  return {
    config,
    db,
    avatarDir,
    registrationQueue,
    linkIssueQueue,
    navidrome,
    simplex,
    botIcon: loadBotIcon(),
    alerts,
    webPush,
    geoRanges,
  };
}