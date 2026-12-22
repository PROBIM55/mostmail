import { useEffect } from "react";
import { create } from "zustand";
import { updateClient } from "../ipc/updater";
import { useUi } from "../stores/ui";

type UpdateStatus = "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "installing";
type Problem = "checkFailed" | "downloadFailed" | "installFailed" | "finishEditing" | "waitForMail";
type UpdateState = {
  status: UpdateStatus;
  version: string | null;
  percent: number | null;
  problem: Problem | null;
  check: (manual?: boolean) => Promise<void>;
  install: () => Promise<void>;
};

function editing() {
  const ui = useUi.getState();
  const inAbout = ui.panel === "settings" && typeof document !== "undefined" &&
    document.querySelector("[data-update-settings]");
  return !!(ui.composerDirty || (ui.composer && !ui.composer.passive) ||
    ui.eventCreate || ui.addAccountOpen || (ui.panel && !inAbout) ||
    Object.values(ui.minimizedReplies).some(reply => reply?.saving || reply?.initial?.unsaved));
}

// A single check, download and verified package are shared by Settings and
// the top bar. A background check must never install an update on its own.
export function createUpdateStore(client: typeof updateClient, blocked = editing) {
  return create<UpdateState>((set, get) => ({
    status: "idle", version: null, percent: null, problem: null,
    async check(manual = false) {
      if (!client.supported || !["idle", "current"].includes(get().status)) return;
      set({ status: "checking", problem: null });
      try {
        const version = await client.check();
        set({ status: version ? "available" : "current", version });
      } catch {
        set({ status: "idle", problem: manual ? "checkFailed" : null });
      }
    },
    async install() {
      const { version, status } = get();
      if (!version || (status !== "available" && status !== "ready")) return;
      if (blocked()) {
        set({ problem: "finishEditing" });
        return;
      }
      if (status !== "ready") {
        set({ status: "downloading", problem: null, percent: null });
        try {
          await client.download(version, percent => {
            if (get().status === "downloading") set({ percent });
          });
        } catch {
          set({ status: "idle", problem: "downloadFailed", version: null, percent: null });
          return;
        }
      }
      // The user may have started a reply while the package was downloading.
      // Keep the verified file and require another click after editing.
      if (blocked()) {
        set({ status: "ready", problem: "finishEditing" });
        return;
      }
      set({ status: "installing", problem: null });
      try {
        await client.install(version);
      } catch (err) {
        if (err === "stale") {
          set({ status: "idle", version: null, problem: "checkFailed" });
        } else {
          set({ status: "ready", problem: err === "busy" ? "waitForMail" : "installFailed" });
        }
      }
    },
  }));
}

export const useInstallUpdate = createUpdateStore(updateClient);

const INTERVAL = 6 * 60 * 60 * 1000;

export function useUpdateChecks() {
  useEffect(() => {
    if (!updateClient.supported) return;
    let lastCheck = 0;
    const check = () => {
      if (!navigator.onLine || Date.now() - lastCheck < 60_000) return;
      lastCheck = Date.now();
      void useInstallUpdate.getState().check();
    };
    const first = window.setTimeout(check, 12_000);
    const periodic = window.setInterval(check, INTERVAL);
    const visible = () => {
      if (!document.hidden && Date.now() - lastCheck >= INTERVAL) check();
    };
    const stopShortcuts = (event: KeyboardEvent) => {
      if (useInstallUpdate.getState().status !== "installing") return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", stopShortcuts, true);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(periodic);
      window.removeEventListener("keydown", stopShortcuts, true);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
}
