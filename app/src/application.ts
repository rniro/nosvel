import { createBootstrap } from "./bootstrap.js";
import { createYtDlp } from "./ytdlp.js";
import { clearWorkRoot, createPipeline } from "./pipeline.js";
import { createProvisioner } from "./provision.js";
import { createSerialQueue } from "./queue.js";
import {
  installProcessErrorHandlers,
  installShutdownHandlers,
  launchPortalServer,
  startBackgroundServices,
} from "./lifecycle.js";
import { memberMediaRoot, remainingMemberQuota } from "./memberMedia.js";
import { createB2ObjectStorage } from "./objectStorage.js";
import { createTrackCache } from "./trackCache.js";
import { createCloudIngest, createCloudMemberLibrary, remainingLibraryQuota } from "./cloudLibrary.js";
import { createCoverArtProvider, deleteCoverArt } from "./coverArt.js";
import { createMemberAccount } from "./memberAccount.js";
import { createMemberRegistration } from "./memberRegistration.js";
import { createMemberNotifier } from "./notifications.js";
import { createNavidromeScanManager } from "./navidromeScan.js";
import { createBotContext, createSimplexRuntime } from "./simplex/runtime.js";
import { createPortalDeps } from "./portal/wiring.js";
import { createNavidromeSubsonicAuth } from "./portal/subsonic.js";
import { createNavidromeNativeAuth } from "./portal/navidromeNative.js";
import { createMediaWorkers } from "./mediaWorkers.js";
import { createWebRegistration } from "./webRegistration.js";

const {
  config,
  db,
  avatarDir,
  registrationQueue,
  linkIssueQueue,
  navidrome,
  simplex,
  botIcon,
  alerts,
  webPush,
  geoRanges,
} = await createBootstrap();
installProcessErrorHandlers(alerts);

const notifyMemberWithLogin = createMemberNotifier({
  db,
  simplex,
  publicUrl: config.publicUrl,
  reportError: (scope, err) => alerts.report(scope, err),
  webPush,
});

const ytdlp = createYtDlp();
const pipeline = createPipeline({
  ...(config.downloadWorkerUrl && config.downloadWorkerToken
    ? { remoteDownload: { baseUrl: config.downloadWorkerUrl, token: config.downloadWorkerToken, maxBytes: config.downloadMaxBytes } }
    : {}),
});
clearWorkRoot();
const downloadQueue = createSerialQueue();
const provisioner = createProvisioner({ dir: config.provisionDir });
const cloud = config.b2S3Endpoint && config.b2S3Region && config.b2S3Bucket
  && config.b2S3AccessKeyId && config.b2S3SecretAccessKey && config.musicEncryptionKey
  ? (() => {
      const storage = createB2ObjectStorage({
        endpoint: config.b2S3Endpoint,
        region: config.b2S3Region,
        bucket: config.b2S3Bucket,
        accessKeyId: config.b2S3AccessKeyId,
        secretAccessKey: config.b2S3SecretAccessKey,
        encryptionKey: config.musicEncryptionKey,
      });
      const cache = createTrackCache({
        db,
        storage,
        cacheDir: config.musicCacheDir,
        maxBytes: config.musicCacheMaxBytes,
      });
      return {
        storage,
        cache,
        library: createCloudMemberLibrary({ db, storage, cache, deleteCover: (trackId) => deleteCoverArt(config.musicCacheDir, trackId) }),
        ingest: createCloudIngest({ db, storage, processedDir: config.processedDir }),
        coverArt: createCoverArtProvider({ db, cache, cacheDir: config.musicCacheDir }),
        remainingQuota: (memberId: string) => remainingLibraryQuota(db, memberId),
      };
    })()
  : null;
const memberAccount = createMemberAccount({
  db,
  navidrome,
  provisioner,
  avatarDir,
  ...(cloud ? { deleteCloudData: (memberId: string) => cloud.library.deleteMemberData(memberId) } : {}),
});
const memberRegistration = createMemberRegistration({
  db,
  navidrome,
  provisioner,
  libraryRoot: config.memberMusicRoot,
  publicUrl: config.publicUrl,
  cloudStorage: Boolean(cloud),
  reportError: (scope, err) => alerts.report(scope, err),
});
const webRegistration = createWebRegistration({
  db,
  navidrome,
  provisioner,
  webPush,
  libraryRoot: config.memberMusicRoot,
  cloudStorage: Boolean(cloud),
  reportError: (scope, err) => alerts.report(scope, err),
});
const memberRootOf = (memberId: string) => memberMediaRoot(config.memberMusicRoot, memberId);
const remainingQuota = (memberId: string) => cloud
  ? cloud.remainingQuota(memberId)
  : remainingMemberQuota(db, config.memberMusicRoot, memberId);

const scanManager = createNavidromeScanManager(navidrome, (scope, err) => {
  alerts.report(scope, err);
});

const ctx = createBotContext({
  db,
  navidrome,
  simplex,
  adminContacts: config.adminSimplexContacts,
  register: memberRegistration,
  registrationQueue,
  downloadQueue,
  ytdlp,
  pipeline,
  scanManager,
  memberRootOf,
  remainingQuota,
  reportError: (scope, err) => alerts.report(scope, err),
});

const { downloadWorker, uploadWorker, memberUploads } = createMediaWorkers({
  config,
  db,
  navidrome,
  alerts,
  pipeline,
  scanManager,
  downloadQueue,
  remainingBytes: ctx.dl!.remainingBytes,
  memberRootOf,
  notify: (memberId, text) => notifyMemberWithLogin(memberId, text),
  ...(cloud ? {
    cloud: {
      ingest: cloud.ingest,
      remainingQuota: cloud.remainingQuota,
      storeFile: (memberId: string, filename: string, data: Uint8Array) =>
        cloud.ingest.ingestBytes(memberId, filename, data),
    },
  } : {}),
});

const simplexRuntime = createSimplexRuntime({
  simplex,
  ctx,
  alerts,
  displayName: config.simplexDisplayName ?? "Nosvel",
  botIcon,
});
await startBackgroundServices({ simplex, simplexRuntime, alerts, downloadWorker, uploadWorker });

const portalServer = await launchPortalServer({
  deps: createPortalDeps({
    config,
    db,
    navidrome,
    simplex,
    alerts,
    geoRanges,
    linkIssueQueue,
    account: memberAccount,
    uploads: memberUploads,
    downloadContext: ctx.dl,
    ytdlp,
    downloadWorker,
    notifyMember: notifyMemberWithLogin,
    webPush,
    webRegistration,
    adminMemberIds: (process.env.ADMIN_MEMBER_IDS ?? "").split(",").map((v) => v.trim()).filter(Boolean),
    ...(cloud ? {
      ingestPodcast: async (memberId: string, filename: string, data: Uint8Array) => {
        const res = await cloud.ingest.ingestBytes(memberId, filename, data);
        return { trackId: res.trackId };
      },
      deleteTrack: (memberId: string, trackId: string) => cloud.library.deleteSong(memberId, trackId),
    } : {}),
    subsonicAuth: createNavidromeSubsonicAuth(config.navidromeUrl),
    navidromeNativeAuth: createNavidromeNativeAuth(config.navidromeUrl),
    ...(cloud ? { library: cloud.library, coverArt: cloud.coverArt } : {}),
  }),
  port: config.healthPort,
  host: "0.0.0.0",
});
console.log(`app started, health on :${config.healthPort}`);
installShutdownHandlers(portalServer, simplex);