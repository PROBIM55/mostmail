import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { call } from "../../ipc/commands";
import { errorMessage } from "../../ipc/errors";
import { readGoogleRegistration } from "../../lib/googleRegistration";
import { queryClient } from "../../queries/client";
import { Button } from "../ui/Button";

export function GoogleRegistration({ onReady }: { onReady: () => void }) {
  const { t } = useTranslation();
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function importFile(file: File) {
    setError("");
    setSaving(true);
    try {
      const credentials = file.size <= 65536 && readGoogleRegistration(await file.text());
      if (!credentials) {
        setError(t("onboarding:googleSetup.invalid"));
        return;
      }
      // Load the current profile before merging, including during first-run setup.
      const settings = await call("get_settings", {});
      if (!mounted.current) return;
      await call("set_settings", {settings: {...settings, ...credentials}});
      await queryClient.invalidateQueries({queryKey: ["settings"]});
      if (mounted.current) onReady();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="flex flex-col gap-2 rounded-control border border-hairline bg-bg0 p-3">
      <strong className="text-sm text-ink">{t("onboarding:googleSetup.title")}</strong>
      <p className="text-sm text-ink-muted">{t("onboarding:googleSetup.body")}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void openUrl("https://console.cloud.google.com/auth/clients")
          .catch(err => setError(errorMessage(err)))}>{t("onboarding:googleSetup.console")}</Button>
        <Button size="sm" variant="primary" busy={saving} onClick={() => picker.current?.click()}>
          {t("onboarding:googleSetup.import")}
        </Button>
      </div>
      <input ref={picker} type="file" hidden accept=".json,application/json" onChange={e => {
        const file = e.currentTarget.files?.[0];
        e.currentTarget.value = "";
        if (file) void importFile(file);
      }} />
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </section>
  );
}
