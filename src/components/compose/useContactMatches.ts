import { useEffect, useState } from "react";
import { call } from "../../ipc/commands";
import type { Address } from "../../ipc/types";
import { isValidEmail } from "../../lib/format";

type Result = { identity: string; query: string; addresses: Address[] };

/** Paint local hits first. A slow corporate lookup never blocks typing. */
export function useContactMatches(accountId: number | undefined, email: string | undefined, query: string | null) {
  const [local, setLocal] = useState<Result>();
  const [directory, setDirectory] = useState<Result>();
  const identity = accountId && email ? `${accountId}:${email.toLowerCase()}` : "";
  useEffect(() => {
    if (!accountId || !identity || query === null) return;
    let cancelled = false;
    const localTimer = setTimeout(() => {
      void call("list_contacts", { accountId, prefix: query, limit: 8 }).then(addresses => {
        if (!cancelled) setLocal({ identity, query, addresses });
      }).catch(() => undefined);
    }, query ? 100 : 0);
    const directoryTimer = query.length >= 3 && query.length <= 80 && !isValidEmail(query)
      ? setTimeout(() => {
          void call("search_exchange_directory", { accountId, query }).then(addresses => {
            if (!cancelled) setDirectory({ identity, query, addresses });
          }).catch(() => undefined);
        }, 330)
      : undefined;
    return () => {
      cancelled = true;
      clearTimeout(localTimer);
      clearTimeout(directoryTimer);
    };
  }, [accountId, identity, query]);
  const results = [local, directory].flatMap(list =>
    list && list.identity === identity && list.query === query ? list.addresses : []);
  const seen = new Set<string>();
  return results.filter(({ email }) => {
    const key = email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8);
}
