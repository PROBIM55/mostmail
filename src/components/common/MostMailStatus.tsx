import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { call } from "../../ipc/commands";

export function useExchangeStatus() {
  return useQuery({queryKey:["mostmail-status"],queryFn:()=>call("mostmail_status",{}),refetchInterval:30_000,staleTime:10_000});
}

export function MostMailStatus() {
  const { t } = useTranslation();
  const { data } = useExchangeStatus();
  const failed = [];
  const delayed = [];
  for (const status of data ?? []) {
    const account = status.account;
    const checkedAt = Date.parse(status.checkedAt);
    if (!status.ready || status.error || !Number.isFinite(checkedAt) || Date.now() - checkedAt > 120_000) {
      failed.push(account);
    } else if (status.bodyDelayed) {
      delayed.push(account);
    }
  }
  if (!failed.length && !delayed.length) return null;
  return <div role="status" className="border-b border-amber-500/30 bg-amber-500/10 px-5 py-2 text-sm text-ink">
    {failed.length > 0 && <div>{t("common:mostmail.connectionWarning", { account: failed.join(", ") })}</div>}
    {delayed.length > 0 && <div>{t("common:mostmail.bodyWarning", { account: delayed.join(", ") })}</div>}
  </div>;
}
