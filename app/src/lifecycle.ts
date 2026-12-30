import type { DatabaseSync } from "node:sqlite";
import type { AdminAlertDispatcher } from "./adminAlerts.js";
import { createAdminAlertDispatcher } from "./adminAlerts.js";
import type { Config } from "./config.js";
import type { DownloadWorker } from "./downloadJobs.js";
import type { UploadWorker } from "./uploadJobs.js";
import type { Server } from "node:http";
import { createPortalServer, type PortalDeps } from "./portal.js";

export function createRuntimeAlerts(deps: {
  db: DatabaseSync;
  config: Pick<Config, "navidromeAdminPassword" | "sessionSecret" | "altchaHmacKey">;
}): AdminAlertDispatcher {
  return createAdminAlertDispatcher({
    db: deps.db,
    ingestDir: "/alerts",
    secrets: [deps.config.navidromeAdminPassword, deps.config.sessionSecret, deps.config.altchaHmacKey],
    send: async (text) => {
      console.error(text);
    },
  });
}

type ProcessEvents = {
  on(event: string, listener: (arg: unknown) => void): unknown;
};

export function installProcessErrorHandlers(
  alerts: Pick<AdminAlertDispatcher, "report">,
  proc: ProcessEvents = process,
  exit: (code: number) => void = (code) => {
    setTimeout(() => process.exit(code), 500);
  },
): void {
  proc.on("unhandledRejection", (reason) => {
    console.error("unhandled rejection", reason);
    alerts.report("unhandledRejection", reason, { source: "process" });
  });
  proc.on("uncaughtException", (err) => {
    console.error("uncaught exception", err);
    alerts.report("uncaughtException", err, { source: "process" });
    exit(1);
  });
}

export async function startBackgroundServices(deps: {
  alerts: Pick<AdminAlertDispatcher, "start">;
  downloadWorker: Pick<DownloadWorker, "resume">;
  uploadWorker: Pick<UploadWorker, "resume">;
}): Promise<void> {
  deps.alerts.start();
  deps.downloadWorker.resume();
  deps.uploadWorker.resume();
}
export async function launchPortalServer(options: {
  deps: PortalDeps;
  port: number;
  host: string;
}): Promise<Server> {
  const { server } = await createPortalServer({ ...options.deps, port: options.port, host: options.host });
  return server;
}

type SignalEvents = {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
};

export function installShutdownHandlers(
  server: Pick<Server, "close">,
  proc: SignalEvents = process,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    proc.on(signal, () => {
      server.close();
      exit(0);
    });
  }
}
