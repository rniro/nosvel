import type { NavidromeAdmin } from "./navidrome.js";

export type ScanAlert = (scope: string, err: unknown) => void;

export function createNavidromeScanManager(navidrome: NavidromeAdmin, reportAlert: ScanAlert) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const clear = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    attempt = 0;
  };

  const schedule = (): void => {
    if (timer) return;
    const delay = Math.min(5 * 60_000, 5_000 * 2 ** Math.min(attempt, 4));
    timer = setTimeout(async () => {
      timer = null;
      try {
        await navidrome.startScan();
        attempt = 0;
      } catch (err) {
        console.error("scheduled navidrome scan failed", err);
        reportAlert("Navidrome スキャン", err);
        attempt++;
        schedule();
      }
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  };

  const rescan = async (): Promise<void> => {
    let lastErr: unknown;
    for (let retry = 0; retry < 3; retry++) {
      try {
        await navidrome.startScan();
        clear();
        return;
      } catch (err) {
        lastErr = err;
        if (retry < 2) await new Promise((resolve) => setTimeout(resolve, 1000 * (retry + 1)));
      }
    }
    schedule();
    throw lastErr;
  };

  return { clear, schedule, rescan };
}
