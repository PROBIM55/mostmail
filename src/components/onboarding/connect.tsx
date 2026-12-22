import { useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { call } from "../../ipc/commands";
import { errorMessage, parseError } from "../../ipc/errors";
import type { AddPasswordAccountArgs } from "../../ipc/types";
import { queryClient } from "../../queries/client";
import { useUi } from "../../stores/ui";
import { Button } from "../ui/Button";
import { FormField as Field, inputCls } from "../ui/Field";
import { GoogleRegistration } from "./GoogleRegistration";

/**
 * Account connection, shared by the first-run flow (OnboardingFlow) and the
 * add-account modal opened from Settings (AddAccountCard): the OAuth sign-in
 * hook, the provider buttons, and the IMAP / SMTP form.
 */

interface Preset {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  hasNote?: boolean;
  helpUrl?: string;
}

const PRESETS = {
  ews: { imapHost: "", imapPort: 993, smtpHost: "", smtpPort: 587 },
  eas: { imapHost: "", imapPort: 993, smtpHost: "", smtpPort: 587 },
  gmail: {
    imapHost: "imap.gmail.com",
    imapPort: 993,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    hasNote: true,
    helpUrl: "https://support.google.com/accounts/answer/185833",
  },
  yandex: {
    imapHost: "imap.yandex.ru",
    imapPort: 993,
    smtpHost: "smtp.yandex.ru",
    smtpPort: 465,
    hasNote: true,
    helpUrl: "https://yandex.ru/support/yandex-360/customers/mail/ru/mail-clients/mail-clients-troubleshooting.html",
  },
  mailru: {
    imapHost: "imap.mail.ru",
    imapPort: 993,
    smtpHost: "smtp.mail.ru",
    smtpPort: 465,
    hasNote: true,
    helpUrl: "https://help.mail.ru/mail/login/mailer/",
  },
  fastmail: {
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    hasNote: true,
  },
  icloud: {
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    hasNote: true,
  },
  custom: {
    imapHost: "",
    imapPort: 993,
    smtpHost: "",
    smtpPort: 587,
  },
} satisfies Record<string, Preset>;
type PresetKey = keyof typeof PRESETS;
const DEFAULT_PRESET: PresetKey = "gmail";

export type OAuthProvider = "gmail" | "microsoft";

/** OAuth sign-in. `onDone` runs once the account is stored; a missing OAuth
 *  app opens Settings (and calls `onLeave`), a user cancel stays silent. */
export function useOAuth({ onDone, onLeave }: { onDone?: () => void; onLeave?: () => void } = {}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<OAuthProvider | null>(null);
  const [needsGoogleRegistration, setNeedsGoogleRegistration] = useState(false);

  const start = async (provider: OAuthProvider) => {
    const pushToast = useUi.getState().pushToast;
    setNeedsGoogleRegistration(false);
    setBusy(provider);
    try {
      await call("start_oauth", { provider });
      await queryClient.invalidateQueries({ queryKey: ["accounts"] });
      pushToast({ kind: "info", message: t("onboarding:oauthConnected") });
      onDone?.();
    } catch (err) {
      const raw = parseError(err).message;
      if (provider === "gmail" && raw.includes("Google client secret missing for environment")) {
        pushToast({kind: "error", message: t("onboarding:googleSetup.environment")});
      } else if (provider === "gmail" && (raw.includes("no OAuth app configured") || raw.includes("Google client secret missing"))) {
        setNeedsGoogleRegistration(true);
      } else if (raw.includes("no OAuth app configured")) {
        // Take the user straight to the fields they need to fill in.
        useUi.getState().set({ panel: "settings", settingsTab: "accounts" });
        onLeave?.();
        pushToast({
          kind: "info",
          message: t("onboarding:oauthNotConfigured"),
          durationMs: 6000,
        });
      } else if (!raw.includes("sign-in cancelled")) {
        const reason = provider === "gmail" && (
          raw.includes("access_denied") ? "denied" :
          raw.includes("invalid_client") ? "invalidClient" :
          raw.includes("gmail mail permission missing") ? "mailPermission" :
          raw.includes("gmail offline permission missing") ? "offlinePermission" :
          raw.includes("sign-in timed out") ? "timeout" : null
        );
        if (reason === "invalidClient") setNeedsGoogleRegistration(true);
        pushToast({ kind: "error", message: reason ? t(`onboarding:googleSetup.${reason}`) : errorMessage(err) });
      }
    } finally {
      setBusy(null);
    }
  };

  const cancel = () => {
    void call("cancel_oauth", {}).catch(() => {});
  };

  const registration = needsGoogleRegistration ? <GoogleRegistration onReady={() => {
    setNeedsGoogleRegistration(false);
    void start("gmail");
  }} /> : null;
  return { busy, start, cancel, registration };
}

export function GoogleLogo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <path fill="#4285F4" d="M23.5 12.27c0-.85-.08-1.67-.22-2.45H12v4.64h6.45a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.57-5.17 3.57-8.81z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.96-1.07 7.94-2.9l-3.88-3.01c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.28v3.1A12 12 0 0 0 12 24z" />
      <path fill="#FBBC05" d="M5.29 14.29a7.2 7.2 0 0 1 0-4.58v-3.1H1.28a12 12 0 0 0 0 10.78l4.01-3.1z" />
      <path fill="#EA4335" d="M12 4.76c1.76 0 3.34.61 4.59 1.8l3.44-3.44A11.97 11.97 0 0 0 12 0 12 12 0 0 0 1.28 6.61l4.01 3.1C6.23 6.87 8.88 4.76 12 4.76z" />
    </svg>
  );
}

export function MicrosoftLogo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <path fill="#F25022" d="M1 1h10.5v10.5H1z" />
      <path fill="#7FBA00" d="M12.5 1H23v10.5H12.5z" />
      <path fill="#00A4EF" d="M1 12.5h10.5V23H1z" />
      <path fill="#FFB900" d="M12.5 12.5H23V23H12.5z" />
    </svg>
  );
}

/** Google / Microsoft sign-in buttons. While a provider is waiting on the
 *  browser its button becomes the cancel button; the other is disabled. */
export function OAuthButtons({ oauth }: { oauth: ReturnType<typeof useOAuth> }) {
  const { t } = useTranslation();
  const providers: { id: OAuthProvider; logo: React.ReactNode; label: string; waiting: string }[] = [
    { id: "gmail", logo: <GoogleLogo />, label: t("onboarding:signInWithGoogle"), waiting: t("onboarding:waitingForGoogle") },
    { id: "microsoft", logo: <MicrosoftLogo />, label: t("onboarding:signInWithMicrosoft"), waiting: t("onboarding:waitingForMicrosoft") },
  ];
  return (
    <>
      {providers.map((p) => (
        <button
          key={p.id}
          type="button"
          className="co-provider-btn"
          disabled={oauth.busy != null && oauth.busy !== p.id}
          onClick={() => (oauth.busy === p.id ? oauth.cancel() : void oauth.start(p.id))}
        >
          {oauth.busy === p.id ? <span className="co-spinner size-4 rounded-full border-2 border-hairline-strong border-t-accent" /> : p.logo}
          <span className="flex-1 text-left">
            {oauth.busy === p.id ? t("settings:accounts.cancelWaiting", { waiting: p.waiting }) : p.label}
          </span>
        </button>
      ))}
      {oauth.registration}
    </>
  );
}

/** The IMAP / SMTP form: tests the connection, then stores the account.
 *  Presets only ask for the address and password; their servers sit behind a
 *  one-line summary. Custom shows the server fields, guessing the hosts from
 *  the address domain until they're typed. */
export function ImapForm({
  onDone,
  onBack,
  oauth,
}: {
  onDone?: () => void;
  onBack: () => void;
  oauth: ReturnType<typeof useOAuth>;
}) {
  const { t } = useTranslation();
  const [preset, setPreset] = useState<PresetKey>(DEFAULT_PRESET);
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [imapHost, setImapHost] = useState(PRESETS[DEFAULT_PRESET].imapHost);
  const [imapPort, setImapPort] = useState(PRESETS[DEFAULT_PRESET].imapPort);
  const [smtpHost, setSmtpHost] = useState(PRESETS[DEFAULT_PRESET].smtpHost);
  const [smtpPort, setSmtpPort] = useState(PRESETS[DEFAULT_PRESET].smtpPort);
  const [editServers, setEditServers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isCustom = preset === "custom";
  const isExchange = preset === "ews" || preset === "eas";
  const [exchangeServer, setExchangeServer] = useState("");
  const showServers = isCustom || editServers;
  const domain = email.split("@")[1]?.trim().toLowerCase() || "";
  const imapGuess = isCustom && domain ? `imap.${domain}` : "";
  const smtpGuess = isCustom && domain ? `smtp.${domain}` : "";
  const imapEffective = imapHost.trim() || imapGuess;
  const smtpEffective = smtpHost.trim() || smtpGuess;
  const validPorts = [imapPort, smtpPort].every(port => Number.isInteger(port) && port > 0 && port <= 65535);
  const provider: Preset = PRESETS[preset];

  const applyPreset = (key: PresetKey) => {
    if (key === preset) return;
    setPreset(key);
    setExchangeServer("");
    setEditServers(false);
    setError(null);
    setPassword("");
    setUsername("");
    const p = PRESETS[key];
    setImapHost(p.imapHost);
    setImapPort(p.imapPort);
    setSmtpHost(p.smtpHost);
    setSmtpPort(p.smtpPort);
  };

  const buildArgs = (): AddPasswordAccountArgs => ({
    email: email.trim(),
    displayName: displayName.trim() || null,
    username: showServers && username.trim() ? username.trim() : email.trim(),
    password: preset === "gmail" ? password.replace(/\s+/g, "") : password,
    imapHost: imapEffective,
    imapPort,
    smtpHost: smtpEffective,
    smtpPort,
  });

  const submit = async () => {
    if (busy || !validPorts) return;
    const args = buildArgs();
    setError(null);
    setBusy(true);
    try {
      if (preset === "ews" || preset === "eas") {
        await call("add_exchange_account", { args: {
          protocol: preset, server: exchangeServer.trim(), email: args.email,
          username: username.trim() || args.email, password, displayName: args.displayName,
        } });
        await queryClient.invalidateQueries({ queryKey: ["mostmail-status"] });
      } else {
        await call("add_account_password", { args });
      }
      await queryClient.invalidateQueries({ queryKey: ["accounts"] });
      useUi
        .getState()
        .pushToast({
          kind: "info",
          message: t("onboarding:accountConnected", { email: args.email }),
        });
      onDone?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <fieldset className="contents" disabled={busy || oauth.busy !== null}>
      <Field label={t("onboarding:field.provider")}>
        <select className={inputCls} aria-label={t("onboarding:field.provider")}
          value={preset} onChange={e => applyPreset(e.target.value as PresetKey)}>
          {Object.keys(PRESETS).map(key => <option key={key} value={key}>
            {t(`onboarding:provider.${key}`)}
          </option>)}
        </select>
      </Field>

      <div className="flex flex-col gap-3">
        <Field label={t("onboarding:field.email")}>
          <Input
            value={email}
            onChange={setEmail}
            type="email"
            placeholder={t("onboarding:placeholder.email")}
            autoFocus
          />
        </Field>
        <Field label={t(provider.hasNote ? "onboarding:field.appPassword" : "onboarding:field.password")}>
          <Input
            value={password}
            onChange={setPassword}
            type="password"
            placeholder={t("onboarding:placeholder.password")}
          />
          {provider.hasNote && (
            <span className="text-xs text-ink-faint">
              {t(`onboarding:note.${preset}`)}
            </span>
          )}
          {provider.helpUrl && <button type="button" className="co-onb-link self-start text-sm"
            onClick={() => { const url = provider.helpUrl!; void openUrl(url).catch(() => window.open(url, "_blank", "noopener,noreferrer")); }}>
            {t("onboarding:appPasswordHelp")}
          </button>}
        </Field>
        <Field label={t("onboarding:field.displayName")}>
          <Input
            value={displayName}
            onChange={setDisplayName}
            placeholder={t("onboarding:placeholder.displayName")}
            maxLength={60}
          />
        </Field>
      </div>

      {isExchange ? (
        <div className="flex flex-col gap-3 rounded-control border border-hairline bg-bg0/60 p-3">
          <Field label={t("onboarding:exchangeServer")}>
            <Input value={exchangeServer} onChange={setExchangeServer} placeholder="https://mail.example.org" />
          </Field>
          <Field label={t("onboarding:field.login")}>
            <Input value={username} onChange={setUsername} placeholder={email || "DOMAIN\\user"} />
          </Field>
          <p className="text-xs text-ink-muted">{t("onboarding:exchangeHint")}</p>
        </div>
      ) : showServers ? (
        <div className="flex flex-col gap-3 rounded-control border border-hairline bg-bg0/60 p-3">
          <Field label={t("onboarding:field.login")}>
            <Input value={username} onChange={setUsername} placeholder={email || t("onboarding:placeholder.email")} />
          </Field>
          <ServerRow
            label={t("onboarding:field.imapHost")}
            host={imapHost}
            onHost={setImapHost}
            hostPlaceholder={imapGuess || t("onboarding:placeholder.imapHost")}
            port={imapPort}
            onPort={setImapPort}
          />
          <ServerRow
            label={t("onboarding:field.smtpHost")}
            host={smtpHost}
            onHost={setSmtpHost}
            hostPlaceholder={smtpGuess || t("onboarding:placeholder.smtpHost")}
            port={smtpPort}
            onPort={setSmtpPort}
          />
        </div>
      ) : (
        <div className="flex items-center gap-3 rounded-control border border-hairline bg-bg0/60 px-3 py-2">
          <div className="min-w-0 flex-1 text-xs text-ink-faint">
            <div className="truncate font-mono">
              {imapHost}:{imapPort}
            </div>
            <div className="truncate font-mono">
              {smtpHost}:{smtpPort}
            </div>
          </div>
          <button
            type="button"
            className="co-onb-link shrink-0 text-sm"
            onClick={() => setEditServers(true)}
          >
            {t("onboarding:editServers")}
          </button>
        </div>
      )}
      </fieldset>

      {preset === "gmail" && <div className="flex flex-col gap-2">
        <button type="button" className="co-onb-link self-start text-sm"
          disabled={busy || (oauth.busy !== null && oauth.busy !== "gmail")}
          onClick={() => oauth.busy === "gmail" ? oauth.cancel() : void oauth.start("gmail")}>
          {oauth.busy === "gmail" ? t("settings:accounts.cancelWaiting", {waiting: t("onboarding:waitingForGoogle")}) : t("onboarding:googleSetup.advanced")}
        </button>
        {oauth.registration}
      </div>}

      {error && (
        <p className="rounded-control border border-danger/25 bg-danger/5 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}

      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          disabled={
            busy || oauth.busy != null || !validPorts ||
            !email.trim() ||
            !password ||
            (isExchange ? !exchangeServer.trim() : !imapEffective || !smtpEffective)
          }
        >
          {busy ? t("onboarding:testingConnection") : t("onboarding:connect")}
        </Button>
        <Button variant="ghost" disabled={busy || oauth.busy !== null} onClick={onBack}>
          {t("onboarding:back")}
        </Button>
      </div>
    </form>
  );
}

/** Host and port for one server, on one line. */
function ServerRow({
  label,
  host,
  onHost,
  hostPlaceholder,
  port,
  onPort,
}: {
  label: string;
  host: string;
  onHost: (v: string) => void;
  hostPlaceholder: string;
  port: number;
  onPort: (v: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-[1fr_80px] gap-2">
      <Field label={label}>
        <Input value={host} onChange={onHost} placeholder={hostPlaceholder} />
      </Field>
      <Field label={t("onboarding:field.port")}>
        <Input
          value={port ? String(port) : ""}
          onChange={(v) => onPort(Number(v.replace(/\D/g, "")) || 0)}
          inputMode="numeric"
          maxLength={5}
        />
      </Field>
    </div>
  );
}

function Input({
  value,
  onChange,
  type = "text",
  placeholder,
  autoFocus,
  maxLength,
  inputMode,
}: {
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  autoFocus?: boolean;
  maxLength?: number;
  inputMode?: "numeric";
}) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      type={type}
      placeholder={placeholder}
      autoFocus={autoFocus}
      maxLength={maxLength}
      inputMode={inputMode}
      spellCheck={false}
      className={inputCls}
    />
  );
}
