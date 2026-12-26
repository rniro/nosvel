import type { DatabaseSync } from "node:sqlite";
import type { AdminAlertDispatcher } from "./adminAlerts.js";
import { createAdminAlertDispatcher } from "./adminAlerts.js";
import type { Config } from "./config.js";
import type { SimplexClient } from "./simplex/client.js";
import type { SimplexRuntime } from "./simplex/runtime.js";
import type { DownloadWorker } from "./downloadJobs.js";
import type { UploadWorker } from "./uploadJobs.js";
import type { Server } from "node:http";
import { createPortalServer, type PortalDeps } from "./portal.js";

export function createRuntimeAlerts(deps: {
  db: DatabaseSync;
  config: Pick<Config, "adminSimplexContacts" | "navidromeAdminPassword" | "sessionSecret" | "altchaHmacKey">;
  simplex: Pick<SimplexClient, "sendDM">;
}): AdminAlertDispatcher {
  return createAdminAlertDispatcher({
    db: deps.db,
    ingestDir: "/alerts",
    secrets: [deps.config.navidromeAdminPassword, deps.config.sessionSecret, deps.config.altchaHmacKey],
    send: async (text) => {
      if (!deps.config.adminSimplexContacts.length) throw new Error("ADMIN_SIMPLEX_CONTACTS が未設定です");
      let lastErr: unknown;
      for (const contact of deps.config.adminSimplexContacts) {
        try {
          await deps.simplex.sendDM(contact, text);
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) throw lastErr;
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
  simplex: Pick<SimplexClient, "connect">;
  simplexRuntime: Pick<SimplexRuntime, "attach" | "configure">;
  alerts: Pick<AdminAlertDispatcher, "start">;
  downloadWorker: Pick<DownloadWorker, "resume">;
  uploadWorker: Pick<UploadWorker, "resume">;
}): Promise<void> {
  deps.simplexRuntime.attach();
  await deps.simplex.connect();
  deps.alerts.start();
  deps.downloadWorker.resume();
  deps.uploadWorker.resume();
  await deps.simplexRuntime.configure();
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
  simplex: Pick<SimplexClient, "close">,
  proc: SignalEvents = process,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    proc.on(signal, () => {
      server.close();
      simplex.close();
      exit(0);
    });
  }
}
