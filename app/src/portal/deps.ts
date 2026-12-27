import type { DatabaseSync } from "node:sqlite";
import type { Member } from "../members.js";
import type { DownloadContext } from "../downloads.js";
import type { ChannelFetchResult } from "../ytdlp.js";
import type { JobItemInput } from "../downloadJobs.js";
import type { WebPushService } from "../webPush.js";
import type { WebRegisterInput, WebRegisterResult } from "../webRegistration.js";
import type { SubsonicAuthVerifier } from "./subsonic.js";
import type { NavidromeNativeAuth } from "./navidromeNative.js";
import type { CoverArtProvider } from "../coverArt.js";

export type CommonPortalDeps = {
  db: DatabaseSync;
  altcha: { challenge(): Promise<unknown>; verify(payload: unknown): Promise<boolean> };
  guard: { check(ip: string): { ok: true } | { ok: false; reason: string } };
  sessions: { issue(memberId: string): string; verify(token: string): string | null };
  countryOf: (ip: string) => string | null;
  publicUrl?: string;
  reportError?: (scope: string, err: unknown, context?: Record<string, unknown>) => void;
  audit?: (actorMemberId: string | null, action: string, detail?: string | null) => void;
};

export type AuthPortalDeps = {
  verifyPassword(username: string, password: string): Promise<boolean>;
  updateUsername(userId: string, username: string): Promise<void>;
  setPassword(userId: string, password: string): Promise<void>;
  setupAccount?: (userId: string, username: string, password: string) => Promise<void>;
  issueInvite?: (ip: string) => Promise<string | null>;
  issueWebInvite?: (ip: string) => Promise<string | null>;
  webRegistration?: (input: WebRegisterInput) => Promise<WebRegisterResult>;
};

export type DownloadPortalDeps = {
  download?: Pick<DownloadContext, "search" | "remainingBytes">;
  enqueueDownload?: (memberId: string, items: JobItemInput[]) => string | Promise<string>;
  channel?: {
    fetch(url: string): Promise<ChannelFetchResult>;
    searchArtists?(query: string): Promise<{ id: string; name: string; channelUrl: string }[]>;
    searchAlbums?(query: string): Promise<{ id: string; name: string; browseUrl: string; trackCount?: number }[]>;
    fetchAlbum?(url: string): Promise<ChannelFetchResult>;
  };
  youtubeStatus?: () => Promise<{ enabled: boolean; ok: boolean; cookieAgeSec: number | null }>;
  youtubeDownloadEnabled?: boolean;
};

export type UploadPortalDeps = {
  uploadFile?: (memberId: string, filename: string, data: Uint8Array) => Promise<{ storedAs: string }>;
  uploadStream?: (memberId: string, filename: string, stream: ReadableStream<Uint8Array>, declaredSize: number) => Promise<{ storedAs: string }>;
};

export type AccountPortalDeps = {
  issueSimplexLink?: (memberId: string) => Promise<string>;
  avatar?: {
    set(memberId: string, mime: string, data: Uint8Array): Promise<void>;
    get(memberId: string): Promise<{ mime: string; data: Uint8Array } | null>;
  };
  deleteAccount?: (member: Member) => Promise<void>;
  notifyMember?: (memberId: string, text: string) => Promise<void>;
};

export type LibraryPortalDeps = {
  library?: {
    albums(memberId: string): Promise<{ id: string; name: string; artist: string; songCount?: number }[]>;
    songs(memberId: string): Promise<{ id: string; title: string; artist: string; album: string; albumArtist?: string; date?: string; genre?: string; addedAt?: string }[]>;
    deleteSong?: (memberId: string, songId: string) => Promise<boolean>;
    song?: (memberId: string, songId: string) => Promise<{ id: string; title: string; artist: string; album: string; genre?: string; duration?: number; lyrics: string; hasLyrics: boolean } | null>;
    stream?: (memberId: string, songId: string, range?: string) => Promise<Response | null>;
  };
  issueStreamToken?: (memberId: string, songId: string) => string;
  verifyStreamToken?: (token: string) => { memberId: string; songId: string } | null;
};

export type SubsonicPortalDeps = {
  subsonicAuth?: SubsonicAuthVerifier;
  navidromeNativeAuth?: NavidromeNativeAuth;
  coverArt?: CoverArtProvider;
  isAdminMember?: (memberId: string) => boolean;
  adminCreateUser?: (username: string, password: string) => Promise<{ id: string; username: string }>;
  adminUpdateUser?: (memberId: string, input: { username?: string; password?: string }) => Promise<void>;
  adminDeleteUser?: (memberId: string) => Promise<void>;
  ingestPodcast?: (memberId: string, filename: string, data: Uint8Array) => Promise<{ trackId?: string }>;
  deleteTrack?: (memberId: string, trackId: string) => Promise<boolean>;
};

export type OperationsPortalDeps = {
  operatorName?: string;
  operatorContact?: string;
};

export type PushPortalDeps = {
  push?: Pick<WebPushService, "publicKey" | "saveSubscription" | "hasSubscription">;
};

export type PortalDeps =
  & CommonPortalDeps
  & AuthPortalDeps
  & DownloadPortalDeps
  & UploadPortalDeps
  & AccountPortalDeps
  & LibraryPortalDeps
  & OperationsPortalDeps
  & PushPortalDeps
  & SubsonicPortalDeps;
