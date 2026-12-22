import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { updateClient } from "../../ipc/updater";
import { useInstallUpdate } from "../../lib/useInstallUpdate";
import { Button } from "../ui/Button";

export function UpdateControl({ settings = false }: { settings?: boolean }) {
  const { t } = useTranslation();
  const { status, version, percent, problem, check, install } = useInstallUpdate();
  if (!updateClient.supported) return null;
  if (!settings && !version && problem !== "downloadFailed") return null;
  const busy = status === "checking" || status === "downloading" || status === "installing";
  const label = status === "checking" ? t("settings:about.checking")
    : status === "downloading" ? percent == null
      ? t("settings:about.downloadingUnknown") : t("settings:about.downloading", { percent })
    : status === "installing" ? t("settings:about.installing")
    : version ? t("settings:about.updateTo", { version })
    : problem ? t("settings:about.retryCheck") : t("settings:about.checkUpdates");
  return (
    <div data-update-settings={settings || undefined} className="flex min-w-0 flex-col items-end gap-1">
      <Button size="sm" variant={version ? "primary" : "secondary"} busy={busy}
        icon={version ? "refresh" : undefined}
        title={version ? t("settings:about.restartHint") : label}
        onClick={() => void (version ? install() : check(true))}>
        {label}
      </Button>
      {settings && (
        <div role="status" className="max-w-72 text-right text-xs text-ink-muted">
          {problem ? <span className="text-danger">{t("settings:about." + problem)}</span>
            : version ? t("settings:about.restartHint")
            : status === "current" ? t("settings:about.upToDate") : null}
        </div>
      )}
    </div>
  );
}

export function UpdateOverlay() {
  const { t } = useTranslation();
  const installing = useInstallUpdate(s => s.status === "installing");
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!installing || !node) return;
    node.showModal();
    return () => node.close();
  }, [installing]);
  return installing ? (
    <dialog ref={dialog} onCancel={event => event.preventDefault()} aria-label={t("settings:about.installing")}
      className="m-auto rounded-sheet bg-transparent p-0 backdrop:bg-black/60">
      <div className="flex items-center gap-3 rounded-sheet border border-hairline bg-bg1 p-5 text-ink shadow-elev-2">
        <span className="co-spinner size-4 rounded-full border-2 border-hairline-strong border-t-accent" />
        {t("settings:about.installing")}
      </div>
    </dialog>
  ) : null;
}
