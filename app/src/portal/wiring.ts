import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../config.js";
import type { NavidromeAdmin } from "../navidrome.js";
import type { SimplexClient } from "../simplex/client.js";
import type { AdminAlertDispatcher } from "../adminAlerts.js";
import type { IpRange } from "../geoip.js";
import type { DownloadContext } from "../downloads.js";
import type { DownloadWorker, JobItemInput } from "../downloadJobs.js";
import type { ChannelFetchResult } from "../ytdlp.js";
import type { Member } from "../members.js";
import type { PortalDeps } from "./deps.js";
import { createAltcha } from "../altcha.js";
import { appendAudit } from "../audit.js";
import { createInviteGuard } from "../guards.js";
import { createSessionSigner } from "../session.js";
import { lookupCountry } from "../geoip.js";
import { createMember, findActiveById, findByUsername, updateUsername } from "../members.js";
import { findUsablePortalInvite, findUsableSimplexLinkRequest, issuePortalInvite, issueSimplexLinkRequest } from "../invites.js";
import { createMemberLibrary } from "../memberLibrary.js";
import { issueStreamToken, verifyStreamToken } from "../streamToken.js";

type YoutubeClient = {
  fetchChannel(url: string): Promise<ChannelFetchResult>;
  searchArtists(query: string): Promise<{ id: string; name: string; channelUrl: string }[]>;
  searchAlbums(query: string): Promise<{ id: string; name: string; browseUrl: string; trackCount?: number }[]>;
  fetchAlbum(url: string): Promise<ChannelFetchResult>;
};

export type PortalWiringDeps = {
  config: Pick<
    Config,
    | "publicUrl"
    | "enableYoutubeDownload"
    | "sessionSecret"
    | "altchaHmacKey"
    | "maxMembers"
    | "inviteCooldownMs"
    | "operatorName"
    | "operatorContact"
    | "downloadWorkerUrl"
    | "downloadWorkerToken"
    | "memberMusicRoot"
  >;
  db: DatabaseSync;
  navidrome: NavidromeAdmin;
  simplex: Pick<SimplexClient, "createInviteLink">;
  alerts: Pick<AdminAlertDispatcher, "report">;
  geoRanges: IpRange[];
  linkIssueQueue: { run<T>(task: () => Promise<T>): Promise<T> };
  account: {
    deleteAccount(member: Member): Promise<void>;
    avatar: NonNullable<PortalDeps["avatar"]>;
  };
  uploads: Required<Pick<PortalDeps, "uploadFile" | "uploadStream">>;
  downloadContext?: DownloadContext;
  ytdlp: YoutubeClient;
  downloadWorker: Pick<DownloadWorker, "enqueue">;
  notifyMember(memberId: string, text: string): Promise<void>;
  webPush?: PortalDeps["push"];
  webRegistration?: PortalDeps["webRegistration"];
  library?: PortalDeps["library"];
  subsonicAuth?: PortalDeps["subsonicAuth"];
  coverArt?: PortalDeps["coverArt"];
  adminMemberIds?: string[];
  ingestPodcast?: PortalDeps["ingestPodcast"];
  deleteTrack?: PortalDeps["deleteTrack"];
  navidromeNativeAuth?: PortalDeps["navidromeNativeAuth"];
};

export function createPortalDeps(deps: PortalWiringDeps): PortalDeps {
  const { config, db, navidrome, alerts } = deps;
  const adminIds = new Set(deps.adminMemberIds ?? []);
  return {
    isAdminMember: (memberId) => adminIds.has(memberId),
    adminCreateUser: async (username, password) => {
      if (findByUsername(db, username)) throw new Error("username taken");
      const user = await navidrome.createUser({ username, password });
      try {
        const member = createMember(db, { navidromeUserId: user.id, username });
        return { id: member.id, username };
      } catch (err) {
        await navidrome.deleteUser(user.id).catch(() => {});
        throw err;
      }
    },
    adminUpdateUser: async (memberId, input) => {
      const member = findActiveById(db, memberId);
      if (!member) throw new Error("member not found");
      if (input.username && input.username !== member.username) {
        if (findByUsername(db, input.username)) throw new Error("username taken");
        await navidrome.updateUsername(member.navidromeUserId, input.username);
        updateUsername(db, memberId, input.username);
      }
      if (input.password) await navidrome.setPassword(member.navidromeUserId, input.password);
    },
    adminDeleteUser: async (memberId) => {
      const member = findActiveById(db, memberId);
      if (!member) throw new Error("member not found");
      await deps.account.deleteAccount(member);
    },
    ...(deps.ingestPodcast ? { ingestPodcast: deps.ingestPodcast } : {}),
    ...(deps.deleteTrack ? { deleteTrack: deps.deleteTrack } : {}),
    db,
    audit: (actor, action, detail) => appendAudit(db, actor, action, detail),
    operatorName: config.operatorName,
    operatorContact: config.operatorContact,
    youtubeDownloadEnabled: config.enableYoutubeDownload,
    altcha: createAltcha({ hmacKey: config.altchaHmacKey }),
    guard: createInviteGuard({ db, maxMembers: config.maxMembers, cooldownMs: config.inviteCooldownMs }),
    sessions: createSessionSigner(config.sessionSecret),
    countryOf: (ip) => lookupCountry(deps.geoRanges, ip),
    verifyPassword: (username, password) => navidrome.verifyPassword(username, password),
    updateUsername: (userId, username) => navidrome.updateUsername(userId, username),
    setPassword: async (userId, password) => {
      await navidrome.setPassword(userId, password);
    },
    setupAccount: (userId, username, password) => navidrome.setupAccount(userId, username, password),
    issueWebInvite: () => deps.linkIssueQueue.run(async () => {
      try {
        const invite = issuePortalInvite(db);
        return `${config.publicUrl.replace(/\/+$/, "")}/share/register?invite=${encodeURIComponent(invite.id)}`;
      } catch (err) {
        alerts.report("参加リンク発行", err);
        return null;
      }
    }),
    webRegistration: deps.webRegistration,
    issueInvite: () => deps.linkIssueQueue.run(async () => {
      try {
        if (findUsableSimplexLinkRequest(db)) throw new Error("simplex link request pending");
        const link = await deps.simplex.createInviteLink();
        issuePortalInvite(db);
        return link;
      } catch (err) {
        alerts.report("参加リンク発行", err);
        throw err;
      }
    }),
    issueSimplexLink: (memberId) => deps.linkIssueQueue.run(async () => {
      if (findUsableSimplexLinkRequest(db)) throw new Error("simplex link request pending");
      if (findUsablePortalInvite(db)) throw new Error("portal invite pending");
      const link = await deps.simplex.createInviteLink();
      issueSimplexLinkRequest(db, memberId);
      return link;
    }),
    deleteAccount: deps.account.deleteAccount,
    avatar: deps.account.avatar,
    uploadFile: deps.uploads.uploadFile,
    uploadStream: deps.uploads.uploadStream,
    download: config.enableYoutubeDownload ? deps.downloadContext : undefined,
    channel: config.enableYoutubeDownload ? {
      fetch: (url) => deps.ytdlp.fetchChannel(url),
      searchArtists: (query) => deps.ytdlp.searchArtists(query),
      searchAlbums: (query) => deps.ytdlp.searchAlbums(query),
      fetchAlbum: (url) => deps.ytdlp.fetchAlbum(url),
    } : undefined,
    library: deps.library ?? createMemberLibrary(navidrome, config.memberMusicRoot),
    enqueueDownload: config.enableYoutubeDownload
      ? (memberId, items) => {
          appendAudit(db, memberId, "download.enqueue", items.length + " item(s)");
          return deps.downloadWorker.enqueue(memberId, items);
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
    notifyMember: (memberId, text) => deps.notifyMember(memberId, text),
    publicUrl: config.publicUrl,
    push: deps.webPush,
    ...(deps.subsonicAuth ? { subsonicAuth: deps.subsonicAuth } : {}),
    ...(deps.coverArt ? { coverArt: deps.coverArt } : {}),
    ...(deps.navidromeNativeAuth ? { navidromeNativeAuth: deps.navidromeNativeAuth } : {}),
  };
}