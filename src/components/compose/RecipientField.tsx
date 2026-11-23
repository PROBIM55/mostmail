import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Address } from "../../ipc/types";
import { addressName, isValidEmail } from "../../lib/format";
import { Icon } from "../ui/Icon";
import { useContactMatches } from "./useContactMatches";

export function RecipientField({
  label,
  value,
  onChange,
  autoFocus,
  accountId,
  accountEmail,
}: {
  label: string;
  value: Address[];
  onChange: (v: Address[]) => void;
  autoFocus?: boolean;
  /** Suggestions are available after the composer has a sending mailbox. */
  accountId?: number;
  accountEmail?: string;
}) {
  const { t } = useTranslation();
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [focused, setFocused] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const query = input.trim();
  const suggestions = useContactMatches(accountId, accountEmail, browsing || (focused && query) ? query : null)
    .filter(hit => !value.some(a => a.email.toLowerCase() === hit.email.toLowerCase()));

  const commit = (a: Address) => {
    if (!value.some((v) => v.email.toLowerCase() === a.email.toLowerCase())) {
      onChange([...value, a]);
    }
    setInput("");
    setBrowsing(false);
    setCursor(0);
  };

  const commitRaw = (chooseSuggestion: boolean) => {
    const raw = input.trim().replace(/,$/, "");
    if (!raw && !browsing) return true;
    if (isValidEmail(raw)) {
      commit({ name: null, email: raw });
      return true;
    }
    const suggestion = suggestions[Math.min(cursor, suggestions.length - 1)];
    if (chooseSuggestion && suggestion) {
      commit(suggestion);
      return true;
    }
    return false;
  };

  return (
    <div className="co-hairline-b relative flex min-h-9 flex-wrap items-center gap-1.5 py-1.5">
      <span className="w-8 shrink-0 text-sm text-ink-faint">{label}</span>
      {value.map((a) => (
        <span key={a.email} className="co-chip !py-0.5">
          {addressName(a)}
          <button
            className="text-ink-faint hover:text-danger"
            onClick={() => onChange(value.filter((v) => v.email !== a.email))}
            tabIndex={-1}
            aria-label={t("compose:removeNamed", { name: a.email })}
          >
            ✕
          </button>
        </span>
      ))}
      <input
        ref={inputRef}
        data-mm-recipient-input=""
        value={input}
        autoFocus={autoFocus}
        onChange={(e) => { setInput(e.target.value); setCursor(0); }}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setBrowsing(false);
          commitRaw(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && suggestions.length > 0) {
            e.preventDefault();
            setCursor((c) => Math.min(suggestions.length - 1, c + 1));
          } else if (e.key === "ArrowUp" && suggestions.length > 0) {
            e.preventDefault();
            setCursor((c) => Math.max(0, c - 1));
          } else if (e.key === "Escape" && browsing) {
            e.preventDefault();
            e.stopPropagation();
            setBrowsing(false);
          } else if (e.key === "Enter" || e.key === "," || (e.key === "Tab" && input.trim())) {
            if (input.trim() || (browsing && suggestions.length && e.key === "Enter")) {
              e.preventDefault();
              e.stopPropagation();
              commitRaw(true);
            }
          } else if (e.key === "Backspace" && input === "" && value.length > 0) {
            onChange(value.slice(0, -1));
          }
        }}
        className="min-w-32 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink-faint"
        placeholder={value.length === 0 ? t("compose:recipientPlaceholder") : ""}
        spellCheck={false}
      />
      {!!accountId && <button type="button" title={t("compose:addressBook")}
        aria-label={t("compose:addressBook")} aria-expanded={browsing}
        className="shrink-0 rounded-control p-1.5 text-ink-faint hover:bg-bg2 hover:text-ink"
        onMouseDown={e => e.preventDefault()}
        onClick={() => { inputRef.current?.focus(); setCursor(0); setBrowsing(!browsing); }}>
        <Icon name="users" size={15} />
      </button>}
      {(browsing || (focused && suggestions.length > 0)) && (
        <div
          className="co-pop-in absolute top-full left-8 z-10 mt-1 min-w-72 rounded-card border border-hairline bg-bg1 p-1 shadow-elev-2"
        >
          {suggestions.length === 0 && <div className="px-2.5 py-2 text-sm text-ink-muted">
            {t("compose:addressBookSearchHint")}
          </div>}
          {suggestions.map((s, i) => (
            <button
              key={s.email}
              className={`flex w-full items-baseline gap-2 rounded-control px-2.5 py-1.5 text-left ${
                i === cursor ? "bg-[var(--selected-bg)]" : "hover:bg-bg2"
              }`}
              onMouseDown={(e) => {
                e.preventDefault();
                commit(s);
                inputRef.current?.focus();
              }}
              onMouseMove={() => setCursor(i)}
            >
              <span className="text-base text-ink">{addressName(s)}</span>
              <span className="truncate text-xs text-ink-faint">{s.email}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
