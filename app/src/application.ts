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
import { createMemberAccount } from "./memberAccount.js";
import { createMemberRegistration } from "./memberRegistration.js";
import { createMemberNotifier } from "./notifications.js";
import { createNavidromeScanManager } from "./navidromeScan.js";
import { createBotContext, createSimplexRuntime } from "./simplex/runtime.js";
import { createPortalDeps } from "./portal/wiring.js";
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
const memberAccount = createMemberAccount({
  db,
  navidrome,
  provisioner,
  avatarDir,
});
const memberRegistration = createMemberRegistration({
  db,
  navidrome,
  provisioner,
  libraryRoot: config.memberMusicRoot,
  publicUrl: config.publicUrl,
  reportError: (scope, err) => alerts.report(scope, err),
});
const webRegistration = createWebRegistration({
  db,
  navidrome,
  provisioner,
  webPush,
  libraryRoot: config.memberMusicRoot,
  reportError: (scope, err) => alerts.report(scope, err),
});
const memberRootOf = (memberId: string) => memberMediaRoot(config.memberMusicRoot, memberId);
const remainingQuota = (memberId: string) => remainingMemberQuota(db, config.memberMusicRoot, memberId);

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
  }),
  port: config.healthPort,
  host: "0.0.0.0",
});
console.log(`app started, health on :${config.healthPort}`);
installShutdownHandlers(portalServer, simplex);