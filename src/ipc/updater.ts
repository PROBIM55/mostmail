import { Channel, invoke } from "@tauri-apps/api/core";
import { MOCK_MODE } from "./mock";

export async function appVersion(): Promise<string> {
  if (MOCK_MODE) return import.meta.env.VITE_APP_VERSION ?? "dev";
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}

export const updateClient = {
  supported: !MOCK_MODE && typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window && /Windows/i.test(navigator.userAgent),
  check: () => invoke<string | null>("check_update"),
  download(version: string, report: (percent: number) => void) {
    const progress = new Channel<number>();
    progress.onmessage = report;
    return invoke<void>("download_update", { version, progress });
  },
  install: (version: string) => invoke<void>("install_update", { version }),
};
