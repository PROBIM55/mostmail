import { describe, expect, it, vi } from "vitest";

vi.mock("../ipc/updater", () => ({ updateClient: { supported: false } }));
import { createUpdateStore } from "./useInstallUpdate";
import { useUi } from "../stores/ui";

function setup() {
  const client = {
    supported: true,
    check: vi.fn(async (): Promise<string | null> => "0.2.48"),
    download: vi.fn(async (_version: string, report: (n: number) => void) => { report(68); }),
    install: vi.fn(async (_version: string) => {}),
  };
  const editing = vi.fn(() => false);
  const store = createUpdateStore(client, editing);
  return { ...client, editing, state: store.getState };
}

describe("signed updates", () => {
  it("keeps the application open in settings and template editors", async () => {
    const { supported, check, download, install } = setup();
    const store = createUpdateStore({ supported, check, download, install });
    await store.getState().check();
    const { panel } = useUi.getState();
    try {
      for (const editor of ["snippets", "settings"] as const) {
        useUi.setState({ panel: editor });
        await store.getState().install();
        expect(store.getState().problem).toBe("finishEditing");
      }
      expect(download).not.toHaveBeenCalled();
    } finally {
      useUi.setState({ panel });
    }
  });

  it("offers a version without downloading and shares concurrent clicks", async () => {
    const app = setup();
    await Promise.all([app.state().check(), app.state().check(true)]);
    expect(app.check).toHaveBeenCalledTimes(1);
    expect(app.state().status).toBe("available");
    expect(app.download).not.toHaveBeenCalled();
    await Promise.all([app.state().install(), app.state().install()]);
    expect(app.download).toHaveBeenCalledTimes(1);
    expect(app.install).toHaveBeenCalledExactlyOnceWith("0.2.48");
  });

  it("does not restart while editing and reuses a verified download", async () => {
    const app = setup();
    await app.state().check();
    app.editing.mockReturnValue(true);
    await app.state().install();
    expect(app.download).not.toHaveBeenCalled();
    app.editing.mockReturnValueOnce(false);
    await app.state().install();
    expect(app.state().status).toBe("ready");
    expect(app.install).not.toHaveBeenCalled();
    app.editing.mockReturnValue(false);
    await app.state().install();
    expect(app.download).toHaveBeenCalledTimes(1);
    expect(app.install).toHaveBeenCalledTimes(1);
  });

  it("keeps mail running when the package fails signature verification", async () => {
    const app = setup();
    await app.state().check();
    app.download.mockRejectedValueOnce("download");
    await app.state().install();
    expect(app.install).not.toHaveBeenCalled();
    expect(app.state().problem).toBe("downloadFailed");
    await app.state().check(true);
    expect(app.state().status).toBe("available");
  });

  it("distinguishes offline, current and busy states", async () => {
    const app = setup();
    app.check.mockRejectedValueOnce("offline").mockRejectedValueOnce("offline").mockResolvedValueOnce(null);
    await app.state().check();
    expect(app.state().problem).toBeNull();
    await app.state().check(true);
    expect(app.state().problem).toBe("checkFailed");
    await app.state().check(true);
    expect(app.state().status).toBe("current");
    await app.state().check();
    app.install.mockRejectedValueOnce("busy");
    await app.state().install();
    expect(app.state().status).toBe("ready");
    expect(app.state().problem).toBe("waitForMail");
    await app.state().install();
    expect(app.install).toHaveBeenCalledTimes(2);
    expect(app.download).toHaveBeenCalledTimes(1);
  });
});
