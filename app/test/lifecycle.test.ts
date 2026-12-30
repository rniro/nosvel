import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createRuntimeAlerts, installProcessErrorHandlers, installShutdownHandlers, startBackgroundServices } from "../src/lifecycle.js";

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    navidromeAdminPassword: "nd-secret",
    sessionSecret: "session-secret",
    altchaHmacKey: "altcha-secret",
    ...overrides,
  };
}

describe("runtime alerts", () => {
  it("records admin alerts and logs them without an external notification channel", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const alerts = createRuntimeAlerts({ db, config: baseConfig() });
      alerts.report("テスト", new Error("boom-message"));
      await alerts.flush();
      expect(errorSpy).toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain("boom-message");
    } finally {
      errorSpy.mockRestore();
    }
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
  it("starts alerts and resumes workers", async () => {
    const calls: string[] = [];
    await startBackgroundServices({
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
    expect(calls).toEqual(["alerts", "download", "upload"]);
  });
});
describe("shutdown handlers", () => {
  it("closes the portal server on SIGINT and SIGTERM", () => {
    const handlers: Record<string, () => void> = {};
    const proc = {
      on(event: string, listener: () => void) {
        handlers[event] = listener;
      },
    };
    const server = { close: vi.fn() };
    const exit = vi.fn();
    installShutdownHandlers(server, proc, exit);
    handlers.SIGINT();
    handlers.SIGTERM();
    expect(server.close).toHaveBeenCalledTimes(2);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
