export type Config = {
  navidromeUrl: string;
  navidromeAdminUser: string;
  navidromeAdminPassword: string;
  simplexWsUrl: string;
  simplexGroupId?: string;
  simplexDisplayName?: string;
  adminSimplexContacts: string[];
  dbPath: string;
  provisionDir: string;
  healthPort: number;
  memberMusicRoot: string;
  sessionSecret: string;
  altchaHmacKey: string;
  maxMembers: number;
  inviteCooldownMs: number;
  geoipCsvPath: string;
  publicUrl: string;
  notificationRetryMs: number;
  uploadStageDir: string;
  downloadWorkerUrl: string | null;
  downloadWorkerToken: string | null;
  operatorName: string;
  operatorContact: string;
  enableYoutubeDownload: boolean;
  downloadMaxBytes: number;
  mediaProcessorUrl: string | null;
  b2S3Endpoint: string | null;
  b2S3Region: string | null;
  b2S3Bucket: string | null;
  b2S3AccessKeyId: string | null;
  b2S3SecretAccessKey: string | null;
  musicEncryptionKey: string | null;
  musicCacheDir: string;
  musicCacheMaxBytes: number;
  processedDir: string;
  webPushPublicKey: string;
  webPushPrivateKey: string;
  webPushSubject: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (key: string): string => {
    const value = env[key];
    if (!value) throw new Error(`missing env ${key}`);
    return value;
  };
  const b2Keys = [
    "B2_S3_ENDPOINT",
    "B2_S3_REGION",
    "B2_S3_BUCKET",
    "B2_S3_ACCESS_KEY_ID",
    "B2_S3_SECRET_ACCESS_KEY",
    "MUSIC_ENCRYPTION_KEY",
  ] as const;
  const b2Values = b2Keys.map((key) => env[key]?.trim() || "");
  const b2Any = b2Values.some(Boolean);
  const b2Complete = b2Values.every(Boolean);
  if (b2Any && !b2Complete) throw new Error("B2 storage configuration is incomplete");
  const b2 = b2Complete ? b2Values : Array(6).fill("");
  return {
    navidromeUrl: required("NAVIDROME_URL"),
    navidromeAdminUser: required("NAVIDROME_ADMIN_USER"),
    navidromeAdminPassword: required("NAVIDROME_ADMIN_PASSWORD"),
    simplexWsUrl: env.SIMPLEX_WS_URL ?? "ws://127.0.0.1:5225",
    simplexGroupId: env.SIMPLEX_GROUP_ID,
    simplexDisplayName: env.SIMPLEX_DISPLAY_NAME?.trim() || "Nosvel",
    adminSimplexContacts: (env.ADMIN_SIMPLEX_CONTACTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    dbPath: env.DB_PATH ?? "/data/app.db",
    provisionDir: env.PROVISION_DIR ?? "/provision",
    healthPort: Number(env.HEALTH_PORT ?? 8080),
    memberMusicRoot: env.MEMBER_MUSIC_ROOT ?? "/music/member",
    sessionSecret: required("SESSION_SECRET"),
    altchaHmacKey: required("ALTCHA_HMAC_KEY"),
    maxMembers: Number(env.MAX_MEMBERS ?? 20),
    inviteCooldownMs: Math.max(0, Number(env.INVITE_COOLDOWN_MS ?? 3600000) || 0),
    geoipCsvPath: env.GEOIP_CSV_PATH ?? "/data/dbip-country-lite.csv",
    publicUrl: env.PUBLIC_URL ?? "https://nosvel.example.com",
    notificationRetryMs: Math.max(1000, Number(env.NOTIFICATION_RETRY_MS ?? 60_000) || 60_000),
    uploadStageDir: env.UPLOAD_STAGE_DIR ?? "/data/uploads",
    downloadWorkerUrl: env.DOWNLOAD_WORKER_URL?.trim().replace(/\/+$/, "") || null,
    downloadWorkerToken: env.DOWNLOAD_WORKER_TOKEN?.trim() || null,
    operatorName: env.OPERATOR_NAME?.trim() || "Nosvel運営",
    operatorContact: env.OPERATOR_CONTACT?.trim() || "",
    enableYoutubeDownload: env.ENABLE_YOUTUBE_DOWNLOAD !== "0",
    downloadMaxBytes: Math.max(1_000_000, Number(env.DOWNLOAD_MAX_BYTES ?? 256 * 1024 ** 2) || 256 * 1024 ** 2),
    mediaProcessorUrl: env.MEDIA_PROCESSOR_URL?.trim().replace(/\/+$/, "") || null,
    b2S3Endpoint: b2[0].replace(/\/+$/, "") || null,
    b2S3Region: b2[1] || null,
    b2S3Bucket: b2[2] || null,
    b2S3AccessKeyId: b2[3] || null,
    b2S3SecretAccessKey: b2[4] || null,
    musicEncryptionKey: b2[5] || null,
    musicCacheDir: env.MUSIC_CACHE_DIR?.trim() || "/data/cache",
    musicCacheMaxBytes: Math.max(1_000_000, Number(env.MUSIC_CACHE_MAX_BYTES ?? 700 * 1024 * 1024) || 700 * 1024 * 1024),
    processedDir: env.PROCESSED_DIR?.trim() || "/processed",
    webPushPublicKey: env.WEB_PUSH_PUBLIC_KEY?.trim() || "",
    webPushPrivateKey: env.WEB_PUSH_PRIVATE_KEY?.trim() || "",
    webPushSubject: env.WEB_PUSH_SUBJECT?.trim() || env.OPERATOR_CONTACT?.trim() || "mailto:operator@localhost",
  };
}
