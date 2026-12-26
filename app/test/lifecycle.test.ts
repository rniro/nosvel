import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createRuntimeAlerts, installProcessErrorHandlers, installShutdownHandlers, startBackgroundServices } from "../src/lifecycle.js";

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    adminSimplexContacts: ["admin-1"],
    navidromeAdminPassword: "nd-secret",
    sessionSecret: "session-secret",
    altchaHmacKey: "altcha-secret",
    ...overrides,
  };
}

describe("runtime alerts", () => {
  it("sends queued admin alerts to every configured admin contact", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const sendDM = vi.fn(async () => {});
    const alerts = createRuntimeAlerts({
      db,
      config: baseConfig({ adminSimplexContacts: ["admin-1", "admin-2"] }),
      simplex: { sendDM },
    });
    alerts.report("テスト", new Error("boom-message"));
    await alerts.flush();
    expect(sendDM).toHaveBeenCalledTimes(2);
    expect(sendDM.mock.calls[0][0]).toBe("admin-1");
    expect(sendDM.mock.calls[1][0]).toBe("admin-2");
    expect(String(sendDM.mock.calls[0][1])).toContain("boom-message");
  });
});

describe("process error handlers", () => {
  it("reports unhandled rejections and uncaught exceptions, then exits", () => {
    const handlers: Record<string, (arg: unknown) => void> = {};
    const proc = {
      on(event: string, listener: (arg: unknown) => void) {
        handlers[event] = listener;
      },
    };
    const report = vi.fn(() => "alert-1");
    const exit = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      installProcessErrorHandlers({ report }, proc, exit);
      const reason = new Error("unhandled");
      handlers.unhandledRejection(reason);
      expect(report).toHaveBeenCalledWith("unhandledRejection", reason, { source: "process" });
      expect(exit).not.toHaveBeenCalled();

      const err = new Error("crash");
      handlers.uncaughtException(err);
      expect(report).toHaveBeenCalledWith("uncaughtException", err, { source: "process" });
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("background service startup", () => {
  it("attaches handlers, connects, starts alerts, resumes workers, then configures simplex", async () => {
    const calls: string[] = [];
    await startBackgroundServices({
      simplex: {
        connect: vi.fn(async () => { calls.push("connect"); }),
      },
      simplexRuntime: {
        attach: vi.fn(() => { calls.push("attach"); }),
        configure: vi.fn(async () => { calls.push("configure"); }),
      },
      alerts: {
        start: vi.fn(() => { calls.push("alerts"); }),
      },
      downloadWorker: {
        resume: vi.fn(() => { calls.push("download"); }),
      },
      uploadWorker: {
        resume: vi.fn(() => { calls.push("upload"); }),
      },
    });
    expect(calls).toEqual(["attach", "connect", "alerts", "download", "upload", "configure"]);
  });
});
describe("shutdown handlers", () => {
  it("closes the portal server and simplex connection on SIGINT and SIGTERM", () => {
    const handlers: Record<string, () => void> = {};
    const proc = {
      on(event: string, listener: () => void) {
        handlers[event] = listener;
      },
    };
    const server = { close: vi.fn() };
    const simplex = { close: vi.fn() };
    const exit = vi.fn();
    installShutdownHandlers(server, simplex, proc, exit);
    handlers.SIGINT();
    handlers.SIGTERM();
    expect(server.close).toHaveBeenCalledTimes(2);
    expect(simplex.close).toHaveBeenCalledTimes(2);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
