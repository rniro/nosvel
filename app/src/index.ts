import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createPortalServer } from "./portal.js";
import { createAltcha } from "./altcha.js";
import { createInviteGuard } from "./guards.js";
import { createSessionSigner } from "./session.js";
import { loadDbipCsv, lookupCountry } from "./geoip.js";
import { createNavidromeAdmin } from "./navidrome.js";
import { migrate } from "./schema.js";
import { handleCommand, type BotContext } from "./simplex/bot.js";
import { createSimplexClient } from "./simplex/client.js";
import { registerMember as register } from "./registration.js";
import { consumeSimplexLinkRequest, findUsablePortalInvite, findUsableSimplexLinkRequest, issueLoginToken, issuePortalInvite, issueSimplexLinkRequest } from "./invites.js";
import { createYtDlp } from "./ytdlp.js";
import { clearWorkRoot, createPipeline } from "./pipeline.js";
import { createSerialQueue } from "./queue.js";
import { randomUUID } from "node:crypto";
import { createPendingStore } from "./downloads.js";
import { createDownloadWorker } from "./downloadJobs.js";
import { activeStagedBytes, createUploadJob, createUploadWorker } from "./uploadJobs.js";
import { findActiveById } from "./members.js";
import { getLicense } from "./licenses.js";
import { dirSizeBytes } from "./storage.js";
import { listMyFiles, removeMyFile } from "./myfiles.js";
import { createProvisioner } from "./provision.js";
import { createAdminAlertDispatcher } from "./adminAlerts.js";
import { appendAudit } from "./audit.js";
import { validateAudioFile } from "./mediaCheck.js";
import { processUploadRemote } from "./mediaProcessor.js";
import { issueStreamToken, verifyStreamToken } from "./streamToken.js";
import { safeExistingFile, safeReadText, safeUnlinkInside, safeWriteInside, uniqueUploadName } from "./fsSafe.js";
import { sep } from "node:path";
import { basename, dirname, extname, resolve } from "node:path";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { addSimplexContact, deleteMemberAccount, listSimplexContacts } from "./members.js";

const config = loadConfig();
const db = openDb(config.dbPath);
const avatarDir = resolve(dirname(config.dbPath), "avatars");
const uploadQueues = new Map<string, Promise<unknown>>();
function serialize<T>(queue: { current: Promise<unknown> }, fn: () => Promise<T>): Promise<T> {
  const next = queue.current.catch(() => {}).then(fn);
  queue.current = next.then(() => {}, () => {});
  return next;
}
const registrationSerial = { current: Promise.resolve() as Promise<unknown> };
const linkIssueSerial = { current: Promise.resolve() as Promise<unknown> };
function enqueueUpload<T>(memberId: string, fn: () => Promise<T>): Promise<T> {
  const prev = uploadQueues.get(memberId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  uploadQueues.set(memberId, next);
  next.finally(() => { if (uploadQueues.get(memberId) === next) uploadQueues.delete(memberId); }).catch(() => {});
  return next;
}
migrate(db);

const navidrome = createNavidromeAdmin({
  baseUrl: config.navidromeUrl,
  username: config.navidromeAdminUser,
  password: config.navidromeAdminPassword,
});

const simplex = createSimplexClient({ wsUrl: config.simplexWsUrl });
const botIcon = (() => {
  try {
    const bytes = readFileSync(new URL("../public/bot-icon.png", import.meta.url));
    return `data:image/png;base64,${bytes.toString("base64")}`;
  } catch {
    return undefined;
  }
})();

const alerts = createAdminAlertDispatcher({
  db,
  ingestDir: "/alerts",
  secrets: [config.navidromeAdminPassword, config.sessionSecret, config.altchaHmacKey].filter(Boolean),
  send: async (text) => {
    if (!config.adminSimplexContacts.length) throw new Error("ADMIN_SIMPLEX_CONTACTS が未設定です");
    let lastErr: unknown;
    for (const contact of config.adminSimplexContacts) {
      try {
        await simplex.sendDM(contact, text);
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
  },
});

process.on("unhandledRejection", (reason) => {
  console.error("unhandled rejection", reason);
  alerts.report("unhandledRejection", reason, { source: "process" });
});
process.on("uncaughtException", (err) => {
  console.error("uncaught exception", err);
  alerts.report("uncaughtException", err, { source: "process" });
  setTimeout(() => process.exit(1), 500);
});

async function notifyMemberWithLogin(memberId: string, text: string): Promise<void> {
  const member = findActiveById(db, memberId);
  if (!member) return;
  const contacts = listSimplexContacts(db, memberId);
  if (!contacts.length) return;
  const base = config.publicUrl.replace(/\/+$/, "");
  let lastErr: unknown;
  for (const contact of contacts) {
    let suffix = "";
    try {
      const { token } = issueLoginToken(db, memberId);
      suffix = `\n\nWebで確認・ログイン: ${base}/share/auth/token?token=${encodeURIComponent(token)}`;
    } catch (err) {
      alerts.report("ログイントークン発行", err);
    }
    try {
      await simplex.sendDM(contact, `${text}${suffix}`);
    } catch (err) {
      alerts.report("SimpleX メンバー通知", err);
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
}

const ytdlp = createYtDlp();
const pipeline = createPipeline({
  ...(config.downloadWorkerUrl && config.downloadWorkerToken
    ? { remoteDownload: { baseUrl: config.downloadWorkerUrl, token: config.downloadWorkerToken, maxBytes: config.downloadMaxBytes } }
    : {}),
});
clearWorkRoot();
const downloadQueue = createSerialQueue();
const provisioner = createProvisioner({ dir: config.provisionDir });
const registerDeps = {
  db,
  navidrome,
  libraryRoot: config.memberMusicRoot,
  provision: async (input: { memberId: string; quotaBytes: number }) => {
    try {
      return await provisioner.provision(input);
    } catch (err) {
      alerts.report("ストレージ割当", err);
      throw err;
    }
  },
  publicUrl: config.publicUrl,
};
const geoRanges = await loadDbipCsv(config.geoipCsvPath).catch((err) => {
  console.error("GeoIP DB load failed; invite issuing is disabled", err);
  alerts.report("GeoIP DB 読み込み", err);
  return [];
});
const memberRootOf = (memberId: string) => `${config.memberMusicRoot}/${memberId}`;

const ctx: BotContext = {
  db,
  navidrome,
  isAdminContact: (contactId) => config.adminSimplexContacts.includes(contactId),
  registerMember(contactId) {
    return serialize(registrationSerial, async () => {
      const linkReq = findUsableSimplexLinkRequest(db);
      if (linkReq) {
        const target = findActiveById(db, linkReq.memberId);
        if (target && addSimplexContact(db, target.id, contactId) === "ok") {
          consumeSimplexLinkRequest(db, linkReq.id);
          await simplex.disableCalls(contactId).catch(() => {});
          for (const admin of config.adminSimplexContacts) {
            await simplex.sendDM(admin, `SimpleXアカウントを連携しました: ${target.username}`).catch(() => {});
          }
          return `SimpleXアカウントを ${target.username} に連携しました`;
        }
      }
      const reply = await register(registerDeps, { contactId });
      await simplex.disableCalls(contactId).catch(() => {});
      if (reply.startsWith("SimpleX 接続を確認しました")) {
        const notice = `【Nosvel】新規メンバーが登録されました（SimpleX contact: ${contactId}）`;
        for (const admin of config.adminSimplexContacts) {
          await simplex.sendDM(admin, notice).catch(() => {});
        }
      }
      return reply;
    });
  },
  async notifyAdmin(text) {
    for (const contact of config.adminSimplexContacts) {
      await simplex.sendDM(contact, text);
    }
  },
  broadcast: (text) => simplex.broadcast(text),
  quota: {
    usage: async (memberId) => {
      const lic = getLicense(db, memberId);
      const quotaBytes = lic ? lic.quotaBytes : 0;
      return { usedBytes: dirSizeBytes(memberRootOf(memberId)), quotaBytes };
    },
    list: async (memberId) => listMyFiles(memberRootOf(memberId) + "/music"),
    remove: async (memberId, id) => removeMyFile(memberRootOf(memberId) + "/music", id),
  },
  webUrl: config.publicUrl,
  dl: {
    search: (query) => ytdlp.search(query),
    download: (url, memberId, opts, uploader) =>
      downloadQueue.run(async () => {
        const result = await pipeline.process({
          jobId: randomUUID(),
          url,
          uploader,
          playlist: opts?.playlist,
          memberMusicDir: `${memberRootOf(memberId)}/music`,
        });
        await navidrome.startScan().catch((err) => {
          console.error("scan failed", err);
          alerts.report("Navidrome スキャン", err);
          scheduleScanRetry();
        });
        return [result];
      }),
    remainingBytes: async (memberId) => {
      const lic = getLicense(db, memberId);
      if (!lic) return 0;
      return Math.max(0, lic.quotaBytes - dirSizeBytes(memberRootOf(memberId)));
    },
    pending: createPendingStore(),
  },
};

let scanRetryTimer: ReturnType<typeof setTimeout> | null = null;
let scanRetryAttempt = 0;

function clearScanRetry(): void {
  if (scanRetryTimer) {
    clearTimeout(scanRetryTimer);
    scanRetryTimer = null;
  }
  scanRetryAttempt = 0;
}

function scheduleScanRetry(): void {
  if (scanRetryTimer) return;
  const delay = Math.min(5 * 60_000, 5_000 * 2 ** Math.min(scanRetryAttempt, 4));
  scanRetryTimer = setTimeout(async () => {
    scanRetryTimer = null;
    try {
      await navidrome.startScan();
      scanRetryAttempt = 0;
    } catch (err) {
      console.error("scheduled navidrome scan failed", err);
      alerts.report("Navidrome スキャン", err);
      scanRetryAttempt++;
      scheduleScanRetry();
    }
  }, delay);
  (scanRetryTimer as { unref?: () => void }).unref?.();
}

const downloadWorker = createDownloadWorker({
  db,
  remainingBytes: ctx.dl!.remainingBytes,
  processItem: (url, memberId, uploader) =>
    downloadQueue.run(() =>
      pipeline.process({
        jobId: randomUUID(),
        url,
        uploader,
        memberMusicDir: `${memberRootOf(memberId)}/music`,
      }),
    ),
  rescan: async () => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await navidrome.startScan();
        clearScanRetry();
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
    scheduleScanRetry();
    throw lastErr;
  },
  notify: (memberId, text) => notifyMemberWithLogin(memberId, text),
  publicUrl: config.publicUrl,
  notificationRetryMs: config.notificationRetryMs,
  reportError: (scope, err, context) => alerts.report(scope, err, context),
});

const uploadWorker = createUploadWorker({
  db,
  uploadDir: config.uploadStageDir,
  processStaged: (job) =>
    config.mediaProcessorUrl
      ? processUploadRemote(config.mediaProcessorUrl, { jobId: job.jobId, memberId: job.memberId })
      : pipeline.processUpload({
          jobId: job.jobId,
          stagedDir: job.stagedDir,
          memberMusicDir: `${memberRootOf(job.memberId)}/music`,
        }),
  fallbackStore: async (memberId, filename, stagedDir) => {
    const dir = `${memberRootOf(memberId)}/music`;
    mkdirSync(dir, { recursive: true });
    const src = resolve(stagedDir, basename(filename));
    const st = lstatSync(src);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("staged file is not a regular file");
    const data = readFileSync(src);
    const name = uniqueUploadName(dir, basename(filename));
    safeWriteInside(dir, name, data);
    return { storedAs: name };
  },
  rescan: async () => {
    try {
      await navidrome.startScan();
    } catch (err) {
      scheduleScanRetry();
      throw err;
    }
  },
  notify: (memberId, text) => notifyMemberWithLogin(memberId, text),
  reportError: (scope, err, context) => alerts.report(scope, err, context),
});

let eventChain: Promise<void> = Promise.resolve();
simplex.onMessage((msg) => {
  eventChain = eventChain.then(async () => {
    const reply = await handleCommand(ctx, msg);
    if (reply) await simplex.sendDM(msg.contactId, reply);
  }).catch(async (err) => {
    console.error("command failed", err);
    const errorId = alerts.report("SimpleX コマンド処理", err, { source: "simplex", contactId: msg.contactId });
    await simplex.sendDM(msg.contactId, `エラーが発生しました\nエラーID: ${errorId}`).catch(() => {});
  });
});

simplex.onReconnect(async () => {
  try {
    await simplex.configureBot({ displayName: config.simplexDisplayName, image: botIcon });
  } catch (err) {
    console.error("simplex bot reconfigure failed", err);
    alerts.report("SimpleX Bot 再設定", err);
  }
  await alerts.flush().catch(() => {});
});

await simplex.connect();
alerts.start();
downloadWorker.resume();
uploadWorker.resume();
try {
  await simplex.configureBot({ displayName: config.simplexDisplayName, image: botIcon });
} catch (err) {
  console.error("simplex bot configuration failed", err);
  alerts.report("SimpleX Bot 設定", err);
}
const { server } = await createPortalServer({
  db,
  audit: (actor, action, detail) => appendAudit(db, actor, action, detail),
  operatorName: config.operatorName,
  operatorContact: config.operatorContact,
  youtubeDownloadEnabled: config.enableYoutubeDownload,
  port: config.healthPort,
  host: "0.0.0.0",
  altcha: createAltcha({ hmacKey: config.altchaHmacKey }),
  guard: createInviteGuard({ db, maxMembers: config.maxMembers, cooldownMs: config.inviteCooldownMs }),
  sessions: createSessionSigner(config.sessionSecret),
  countryOf: (ip) => lookupCountry(geoRanges, ip),
  verifyPassword: (username, password) => navidrome.verifyPassword(username, password),
  updateUsername: (userId, username) => navidrome.updateUsername(userId, username),
  setPassword: async (userId, password) => {
    await navidrome.setPassword(userId, password);
  },
  issueInvite: () => serialize(linkIssueSerial, async () => {
    try {
      if (findUsableSimplexLinkRequest(db)) throw new Error("simplex link request pending");
      const link = await simplex.createInviteLink();
      issuePortalInvite(db);
      return link;
    } catch (err) {
      alerts.report("参加リンク発行", err);
      throw err;
    }
  }),
  issueSimplexLink: (memberId) => serialize(linkIssueSerial, async () => {
    if (findUsableSimplexLinkRequest(db)) throw new Error("simplex link request pending");
    if (findUsablePortalInvite(db)) throw new Error("portal invite pending");
    const link = await simplex.createInviteLink();
    issueSimplexLinkRequest(db, memberId);
    return link;
  }),
  deleteAccount: async (member) => {
    const ignore404 = async (fn: () => Promise<void>) => {
      try { await fn(); } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/failed: 404|not found/i.test(msg)) return;
        throw err;
      }
    };
    await ignore404(() => navidrome.deleteUser(member.navidromeUserId));
    const libs = await navidrome.listLibraries();
    const lib = libs.find((l) => l.path.endsWith("/member/" + member.id + "/music"));
    if (lib) await ignore404(() => navidrome.deleteLibrary(lib.id));
    await provisioner.deleteMember(member.id);
    try { unlinkSync(resolve(avatarDir, member.id)); } catch {}
    try { unlinkSync(resolve(avatarDir, member.id + ".mime")); } catch {}
    deleteMemberAccount(db, member.id);
  },
  avatar: {
    set: async (memberId, mime, data) => {
      mkdirSync(avatarDir, { recursive: true });
      writeFileSync(resolve(avatarDir, memberId), data);
      writeFileSync(resolve(avatarDir, memberId + ".mime"), mime);
    },
    get: async (memberId) => {
      try {
        const data = readFileSync(resolve(avatarDir, memberId));
        const mime = readFileSync(resolve(avatarDir, memberId + ".mime"), "utf8").trim();
        return { mime, data };
      } catch { return null; }
    },
  },
  uploadFile: async (memberId, filename, data) => {
    const dir = memberRootOf(memberId) + "/music";
    mkdirSync(dir, { recursive: true });
    const lic = getLicense(db, memberId);
    if (!lic) throw new Error("no license");
    const used = dirSizeBytes(memberRootOf(memberId));
    if (data.byteLength > Math.max(0, lic.quotaBytes - used)) throw new Error("quota exceeded");
    const name = uniqueUploadName(dir, filename);
    safeWriteInside(dir, name, data);
    await navidrome.startScan().catch((err) => alerts.report("Navidrome スキャン", err));
    return { storedAs: name };
  },
  uploadStream: (memberId, filename, stream, declared) => enqueueUpload(memberId, async () => {
    const rawBase = basename(filename).replace(/[\x00-\x1f\\]/g, "_") || "upload";
    const ext = extname(rawBase).toLowerCase().slice(0, 10);
    const stem = rawBase.slice(0, rawBase.length - ext.length).slice(0, 100) || "upload";
    const safeName = stem + ext;
    const stageBase = resolve(config.uploadStageDir);
    mkdirSync(stageBase, { recursive: true });
    if (realpathSync(stageBase) !== stageBase) throw new Error("unsafe upload staging directory");
    const lic = getLicense(db, memberId);
    if (!lic) throw new Error("no license");
    const used = dirSizeBytes(memberRootOf(memberId));
    const staged = activeStagedBytes(db, memberId);
    const remaining = Math.max(0, lic.quotaBytes - used - staged);
    if (declared > 0 && declared > remaining) throw new Error("quota exceeded");
    const jobId = randomUUID();
    const stagedDir = resolve(stageBase, jobId);
    if (!stagedDir.startsWith(stageBase + sep)) throw new Error("invalid staging path");
    mkdirSync(stagedDir, { recursive: true });
    const dest = resolve(stagedDir, safeName);
    if (!dest.startsWith(stagedDir + sep)) throw new Error("invalid upload path");
    const tmp = resolve(stagedDir, ".stream-" + randomUUID());
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o660);
    const reader = stream.getReader();
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (total > remaining) throw new Error("quota exceeded");
        writeSync(fd, Buffer.from(value));
      }
    } catch (err) {
      closeSync(fd);
      try { unlinkSync(tmp); } catch {}
      try { rmSync(stagedDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
    closeSync(fd);
    renameSync(tmp, dest);
    try {
      await validateAudioFile(dest, ext);
    } catch {
      try { rmSync(stagedDir, { recursive: true, force: true }); } catch {}
      throw new Error("invalid media");
    }
    try {
      createUploadJob(db, memberId, safeName, total, jobId);
    } catch (err) {
      try { rmSync(stagedDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
    appendAudit(db, memberId, "upload.accept", safeName + " " + total + " bytes");
    uploadWorker.enqueue(jobId);
    return { storedAs: safeName };
  }),
  download: config.enableYoutubeDownload ? ctx.dl : undefined,
  channel: config.enableYoutubeDownload ? {
    fetch: (url) => ytdlp.fetchChannel(url),
    searchArtists: (query) => ytdlp.searchArtists(query),
    searchAlbums: (query) => ytdlp.searchAlbums(query),
    fetchAlbum: (url) => ytdlp.fetchAlbum(url),
  } : undefined,
  library: {
    albums: async (memberId) => {
      const libs = await navidrome.listLibraries();
      const lib = libs.find((l) => l.path.endsWith(`/member/${memberId}/music`));
      if (!lib) return [];
      return (await navidrome.listAlbums()).filter((a) => a.libraryId === lib.id);
    },
    songs: async (memberId) => {
      const libs = await navidrome.listLibraries();
      const lib = libs.find((l) => l.path.endsWith(`/member/${memberId}/music`));
      if (!lib) return [];
      return (await navidrome.listSongs()).filter((s) => s.libraryId === lib.id);
    },
    song: async (memberId, songId) => {
      const libs = await navidrome.listLibraries();
      const lib = libs.find((l) => l.path.endsWith("/member/" + memberId + "/music"));
      if (!lib) return null;
      const song = (await navidrome.listSongs()).find((s) => s.id === songId && s.libraryId === lib.id);
      if (!song) return null;
      const root = "/music/member/" + memberId + "/music";
      const full = resolve(song.path.startsWith("/") ? song.path : "/music/" + song.path);
      if (!safeExistingFile(root, full)) return null;
      const lrc = full.replace(/\.[^/.]+$/, ".lrc");
      const lyrics = safeReadText(root, lrc, 200 * 1024);
      return { id: song.id, title: song.title, artist: song.artist, album: song.album, duration: song.duration, lyrics, hasLyrics: Boolean(lyrics) };
    },
    stream: async (memberId, songId, range) => {
      const libs = await navidrome.listLibraries();
      const lib = libs.find((l) => l.path.endsWith(`/member/${memberId}/music`));
      if (!lib) return null;
      const song = (await navidrome.listSongs()).find((s) => s.id === songId && s.libraryId === lib.id);
      if (!song) return null;
      const url = navidrome.subsonicStreamUrl(song.id);
      return fetch(url, {
        headers: range ? { range } : {},
        signal: AbortSignal.timeout(30_000),
      });
    },
    deleteSong: async (memberId, songId) => {
      const libs = await navidrome.listLibraries();
      const lib = libs.find((l) => l.path.endsWith("/member/" + memberId + "/music"));
      if (!lib) return false;
      const song = (await navidrome.listSongs()).find((s) => s.id === songId && s.libraryId === lib.id);
      if (!song || !song.path) return false;
      const root = "/music/member/" + memberId + "/music";
      const candidate = song.path.startsWith("/") ? song.path : "/music/" + song.path;
      if (!safeExistingFile(root, candidate)) return false;
      const ok = safeUnlinkInside(root, candidate);
      if (!ok) return false;
      try { safeUnlinkInside(root, candidate.replace(/\.[^/.]+$/, ".lrc")); } catch {}
      await navidrome.startScan().catch(() => {});
      return true;
    },
  },
  enqueueDownload: config.enableYoutubeDownload
    ? (memberId, items) => {
        appendAudit(db, memberId, "download.enqueue", items.length + " item(s)");
        return downloadWorker.enqueue(memberId, items);
      }
    : undefined,
  reportError: (scope, err, context) => alerts.report(scope, err, context),
  issueStreamToken: (memberId, songId) => issueStreamToken(config.sessionSecret, memberId, songId),
  verifyStreamToken: (token) => verifyStreamToken(config.sessionSecret, token),
  youtubeStatus: async () => {
    if (!config.enableYoutubeDownload) return { enabled: false, ok: false, cookieAgeSec: null };
    if (!config.downloadWorkerUrl || !config.downloadWorkerToken) return { enabled: true, ok: false, cookieAgeSec: null };
    try {
      const res = await fetch(config.downloadWorkerUrl + "/health", { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return { enabled: true, ok: false, cookieAgeSec: null };
      const data = (await res.json()) as { cookie_age_sec?: unknown };
      const age = typeof data.cookie_age_sec === "number" && Number.isFinite(data.cookie_age_sec) ? Math.max(0, Math.floor(data.cookie_age_sec)) : null;
      return { enabled: true, ok: true, cookieAgeSec: age };
    } catch {
      return { enabled: true, ok: false, cookieAgeSec: null };
    }
  },
  notifyMember: (memberId, text) => notifyMemberWithLogin(memberId, text),
  publicUrl: config.publicUrl,
});
console.log(`app started, health on :${config.healthPort}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close();
    simplex.close();
    process.exit(0);
  });
}
