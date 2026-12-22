import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { replyRecipients } from "../../lib/replyRecipients";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Nextcloud } from "../common/Nextcloud";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import i18n from "../../i18n";
import { errorMessage } from "../../ipc/errors";
import { call } from "../../ipc/commands";
import { MOCK_MODE } from "../../ipc/mock";
import { subscribeEvent } from "../../ipc/events";
import type { Account, Address, AiDraftAction, DraftAttachment, MessageDetail, Snippet } from "../../ipc/types";
import { RecipientField } from "./RecipientField";
import { Checkbox } from "../ui/Field";
import { onComposerAction } from "../../keyboard/commands";
import { advanceAfter, buildCommandContext } from "../../keyboard/context";
import { calendarPrefill } from "../../lib/calendarSuggestion";
import { accountColor, accountShortName, addressName, longTime, MOD_LABEL } from "../../lib/format";
import { MailboxBadge } from "../common/MailboxBadge";
import { stripQuoteMarkers } from "../../lib/quotes";
import { escapeHtml, htmlToText, isHtmlEmpty, textToHtml } from "../../lib/richtext";
import { outgoingHtml } from "../../lib/outgoingHtml";
import {
  pickSignature,
  replaceSignature,
  signaturesForAccount,
  stripSignature,
  type ComposeMode,
} from "../../lib/signatures";
import { playSound } from "../../lib/sound";
import { RichBody, type RichBodyHandle } from "./RichBody";
import { deleteDrafts, performThreadAction } from "../../queries/actions";
import { queryClient } from "../../queries/client";
import { useAccounts, useReaderBody, useSettings, useSnippets } from "../../queries/hooks";
import { useUi, type ComposerState } from "../../stores/ui";
import { TimePopover } from "../common/TimePopover";
import { AvailabilityPicker } from "../calendar/AvailabilityPicker";
import { Button } from "../ui/Button";
import { AiBadge, AiSparkle, AiSurface } from "../ui/Ai";
import { Icon } from "../ui/Icon";
import { MenuDivider, MenuItem, Popover } from "../ui/Menu";
import { Spinner } from "../ui/Spinner";

function quote(m: MessageDetail): string {
  const body = (m.textBody ?? m.snippet)
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
  const header = i18n.t("compose:quoteHeader", {
    date: longTime(m.date),
    name: addressName(m.from),
    email: m.from.email,
  });
  return `${header}\n${body}`;
}

function forwardBlock(m: MessageDetail): string {
  return [
    i18n.t("compose:forwardedMessage"),
    i18n.t("compose:forwardFrom", { name: addressName(m.from), email: m.from.email }),
    i18n.t("compose:forwardDate", { date: longTime(m.date) }),
    i18n.t("compose:forwardSubject", { subject: m.subject }),
    i18n.t("compose:forwardTo", { recipients: m.to.map((a) => a.email).join(", ") }),
    "",
    m.textBody ?? m.snippet,
  ].join("\n");
}

/** The quoted/forwarded original, kept out of the editable body and shown
 *  collapsed behind a "⋯" toggle; appended back at save/send time. */
function quoteFor(c: ComposerState): string {
  const m = c.replyTo;
  if (!m || c.mode === "new") return "";
  return c.mode === "forward" ? forwardBlock(m) : quote(m);
}

function initialFields(c: ComposerState, selfEmails: Set<string>) {
  if (c.initial) {
    // Drafts saved before the collapsed-quote model carry the quote inside
    // the body; pull it back out so it isn't doubled at send time.
    const q = quoteFor(c);
    let body = c.initial.body ?? "";
    let bodyHtml = c.initial.bodyHtml;
    if (q && body.includes(q)) {
      body = body.replace(q, "").replace(/\n+$/, "");
    }
    if (q && bodyHtml) {
      const quoteSuffix = `<br><br>${quoteToHtml(q)}`;
      if (bodyHtml.endsWith(quoteSuffix)) {
        bodyHtml = bodyHtml.slice(0, -quoteSuffix.length);
      }
    }
    return {
      to: c.initial.to ?? [],
      cc: c.initial.cc ?? [],
      bcc: c.initial.bcc ?? [],
      subject: c.initial.subject ?? "",
      bodyHtml: (bodyHtml ?? textToHtml(body)) + (c.prefillQuote ? selectionQuoteHtml(c.prefillQuote) : ""),
      quote: q,
    };
  }
  const m = c.replyTo;
  if (!m || c.mode === "new") {
    return { to: [], cc: [], bcc: [], subject: "", bodyHtml: "", quote: "" };
  }
  // A passage the user selected in the thread seeds the body as a blockquote.
  const prefillHtml = c.prefillQuote ? selectionQuoteHtml(c.prefillQuote) : "";
  const reSubject = /^re:/i.test(m.subject)
    ? m.subject
    : i18n.t("compose:replyPrefix", { subject: m.subject });
  if (c.mode === "forward") {
    return {
      to: [],
      cc: [],
      bcc: [],
      subject: /^fwd:/i.test(m.subject)
        ? m.subject
        : i18n.t("compose:forwardPrefix", { subject: m.subject }),
      bodyHtml: "",
      quote: forwardBlock(m),
    };
  }
  return {
    ...replyRecipients(m, c.mode, selfEmails),
    bcc: [],
    subject: reSubject,
    bodyHtml: prefillHtml,
    quote: quote(m),
  };
}

/** Bare closing words a draft might end on ("Best,", "Kind regards", ...). Used
 *  to drop a model-generated sign-off before the stored signature is appended,
 *  so the reply never shows two closings. */
const SIGNOFF_RE =
  /^(best|regards|thanks|thank you|cheers|sincerely|warmly|best regards|kind regards|best wishes|all the best|warm regards|many thanks)[\s,.!]*$/i;

/** Trim trailing blank lines and a single trailing sign-off line from a plain
 *  text draft (the appended signature carries its own closing). */
function stripTrailingSignoff(text: string): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length > 1 && SIGNOFF_RE.test(lines[lines.length - 1].trim())) {
    lines.pop();
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  }
  return lines.join("\n");
}

/** Follow-up edits offered on an AI result (Superhuman's chip row). Sent to
 *  the model as the instruction, so they stay English like the backend prompts. */
const AI_REFINE = {
  shorten: "Make it shorter and more concise, keeping the meaning and tone.",
  lengthen: "Make it a little longer with more helpful detail, keeping the tone.",
  improve: "Improve the writing: clarity, flow and grammar, keeping the meaning.",
} as const;

/** A passage selected from the thread, rendered as a leading blockquote with a
 *  blank line after it for the reply. Shared by the seeded-reply path and the
 *  "insert into the open composer" action. */
function selectionQuoteHtml(text: string): string {
  return `<blockquote>${textToHtml(text)}</blockquote><div><br></div>`;
}

/** The plain-text wire quote rendered as HTML: attribution line + blockquote. */
function quoteToHtml(quoteText: string): string {
  const lines = quoteText.split("\n");
  const header = lines[0] ?? "";
  const rest = stripQuoteMarkers(lines.slice(1).join("\n"));
  return `<div>${escapeHtml(header)}</div><blockquote>${textToHtml(rest)}</blockquote>`;
}

export function Composer({ state, inline, chatReply, onSendingChange }: {
  state: ComposerState; inline?: boolean; chatReply?: { excerpt:string; jump:()=>void }; onSendingChange?: (sending:boolean)=>void;
}) {
  const { t } = useTranslation();
  const { data: accounts } = useAccounts();
  const { data: snippets } = useSnippets();
  const { data: aiSettings } = useSettings();
  const confirmOpen = useUi((s) => s.composerConfirmOpen);
  const accountFilter = useUi((s) => s.accountFilter);
  const set = useUi((s) => s.set);
  const closeComposer = useUi((s) => s.closeComposer);
  const pushToast = useUi((s) => s.pushToast);
  const availabilityOpen = useUi((s) => s.availabilityOpen);

  const selfEmails = useMemo(
    () => new Set((accounts ?? []).filter((a) => a.id === (state.replyTo?.accountId ?? state.accountId)).map((a) => a.email.toLowerCase())),
    [accounts, state.replyTo?.accountId, state.accountId],
  );
  const init = useMemo(() => initialFields(state, selfEmails), [state, selfEmails]);
  const needsOriginal = state.replyTo?.bodyState === "none" || state.replyTo?.bodyState === "fetching";
  const { data: fetchedOriginal } = useReaderBody(needsOriginal ? state.replyTo ?? null : null, !state.passive);
  const hydratedOriginal = fetchedOriginal?.bodyState === "cached" ? fetchedOriginal : undefined;
  const original = hydratedOriginal ?? state.replyTo;
  const originalQuote = useMemo(
    () => hydratedOriginal ? quoteFor({ ...state, replyTo: hydratedOriginal }) : init.quote,
    [hydratedOriginal, init.quote, state],
  );

  const fixedAccount = state.mode !== "new" ? state.replyTo?.accountId ?? state.accountId : undefined;
  const [selectedAccountId, setAccountId] = useState<number>(
    () => state.accountId ?? accountFilter ?? (accounts?.length === 1 ? accounts[0].id : 0),
  );
  const accountId = fixedAccount ?? selectedAccountId;
  const [selectedEmail, setSelectedEmail] = useState(() => accounts?.find(a => a.id === accountId)?.email);
  const sender = accounts?.find(a => a.id === accountId && a.email === selectedEmail);
  const [to, setTo] = useState<Address[]>(init.to);
  const [cc, setCc] = useState<Address[]>(init.cc);
  const [bcc, setBcc] = useState<Address[]>(init.bcc);
  const [subject, setSubject] = useState(init.subject);
  /** rich HTML body (plain-text fallback is derived at save/send time) */
  const latestBody = useRef(init.bodyHtml);
  const [replacement, setReplacement] = useState({ html: init.bodyHtml });
  const [bodyEmpty, setBodyEmpty] = useState(() => isHtmlEmpty(stripSignature(init.bodyHtml)));
  const setBody = (html: string) => {
    latestBody.current = html;
    fieldsRef.current.body = html;
    setReplacement({ html });
    setBodyEmpty(isHtmlEmpty(stripSignature(html)));
  };
  const [showCc, setShowCc] = useState(init.cc.length > 0 || init.bcc.length > 0);
  const [showBcc, setShowBcc] = useState(init.bcc.length > 0);
  const [addressesOpen, setAddressesOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [repliesMenu, setRepliesMenu] = useState<{x:number; y:number} | null>(null);
  const repliesTrigger = useRef<HTMLButtonElement>(null);
  const [generating, setGenerating] = useState(false);
  const generation = useRef(0);
  const [draftId, setDraftId] = useState<number | null>(state.draftId ?? null);
  const storedDraftId = useRef<number | null>(state.draftId ?? null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [sendLaterOpen, setSendLaterOpen] = useState(false);
  const [snippetOpen, setSnippetOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [attachments, setAttachments] = useState<DraftAttachment[]>(
    state.initial?.attachments ?? [],
  );
  const [dragOver, setDragOver] = useState(false);
  /** forwarded originals still being extracted; sending waits for them */
  const [forwardPending, setForwardPending] = useState(0);
  const forwardPendingRef = useRef(0);
  /** the original's extracted files, kept so the toggle can re-add them */
  const forwardFilesRef = useRef<DraftAttachment[]>([]);
  const requestedForwardFiles = useRef(new Set<number>());
  const [includeForwardFiles, setIncludeForwardFiles] = useState(false);
  const includeForwardFilesRef = useRef(false);
  const forwardFileCount = (original?.attachments ?? []).filter((a) => !a.isInline).length;
  const offerForwardFiles =
    state.mode === "forward" && !state.initial && !state.draftId && forwardFileCount > 0;

  // Quoted original: collapsed behind "⋯", appended back on save/send.
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [quoteRemoved, setQuoteRemoved] = useState(state.initial?.quoteRemoved ?? false);
  const originalPending = needsOriginal && !hydratedOriginal;
  const waitForOriginal = originalPending && (state.mode === "forward" || !quoteRemoved);
  const draftQuote = originalPending ? "" : originalQuote;
  const forwardFilesPreparing = includeForwardFiles && (
    forwardPending > 0 ||
    (offerForwardFiles && original?.attachments.some((attachment) => !attachment.isInline && !requestedForwardFiles.current.has(attachment.id)))
  );
  const forwardDraftPreparing = state.mode === "forward" && (originalPending || forwardFilesPreparing);

  // "Write with AI" inline bar
  const [aiOpen, setAiOpen] = useState(false);
  const [aiInstruction, setAiInstruction] = useState("");
  const [aiPending, setAiPending] = useState(false);
  useLayoutEffect(() => {
    onSendingChange?.(sending || aiPending);
    return () => onSendingChange?.(false);
  }, [sending, aiPending, onSendingChange]);
  const bodyBeforeStream = useRef<string | null>(null);
  /** null = follow the saved setting; true/false = per-draft override */
  const [aiVoice, setAiVoice] = useState<boolean | null>(null);
  /** one-shot undo: body as it was before the current run of AI edits */
  const [aiPrevBody, setAiPrevBody] = useState<string | null>(null);
  /** The last AI draft/edit, so the result row's Retry can run it again on the
   *  body it started from. */
  const [aiLastRun, setAiLastRun] = useState<{ instruction: string; base: string } | null>(null);
  /** Typed follow-ups the AI suggested for the last draft (e.g. create an event). */
  const [aiActions, setAiActions] = useState<AiDraftAction[]>([]);
  const [signatureMenu, setSignatureMenu] = useState<{ x: number; y: number } | null>(null);
  const [proofPending, setProofPending] = useState(false);
  const [teamsPending, setTeamsPending] = useState(false);
  const aiInputRef = useRef<HTMLTextAreaElement>(null);

  // Quick-reply chips: nothing shows while the AI is generating; the chips pop
  // in once its suggestions arrive. The static i18n chips are the fallback
  // when AI quick replies are off, AI isn't configured, or the request fails.
  const [quickReplies, setQuickReplies] = useState<string[] | null>(null);
  const [quickRepliesFallback, setQuickRepliesFallback] = useState(false);
  const aiQuickReplies = aiSettings?.aiQuickReplies;
  const showSuggestions = chatReply ? repliesMenu !== null : bodyEmpty;
  useEffect(() => {
    if (!showSuggestions) return;
    if (state.mode !== "reply" && state.mode !== "reply_all") return;
    const threadId = state.replyTo?.sourceThreadId ?? state.replyTo?.threadId;
    if (threadId == null) return;
    // Wait for settings: the request sends the whole thread to the AI.
    if (aiQuickReplies === undefined) return;
    if (!aiQuickReplies) {
      setQuickRepliesFallback(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const status = await call("ai_status", {});
        if (cancelled) return;
        if (!status.configured) {
          setQuickRepliesFallback(true);
          return;
        }
        const suggestions = await queryClient.fetchQuery({
          queryKey:["quick-replies", threadId, state.replyTo?.id], staleTime:60_000,
          queryFn:() => call("ai_quick_replies", { threadId }),
        });
        if (cancelled) return;
        if (suggestions.length > 0) setQuickReplies(suggestions);
        else setQuickRepliesFallback(true);
      } catch {
        if (!cancelled) setQuickRepliesFallback(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [state.mode, state.replyTo?.threadId, state.replyTo?.id, aiQuickReplies, showSuggestions]);

  const bodyRef = useRef<RichBodyHandle>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(state.initial?.unsaved ?? false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const revision = useRef(0);
  const lastEditAt = useRef(0);
  const saving = useRef<Promise<number> | null>(null);
  const fieldsRef = useRef({
    accountId, senderEmail: selectedEmail, to, cc, bcc, subject, body: latestBody.current, draftId, attachments,
    mode: state.mode, parentId: state.replyTo?.id,
    quote: draftQuote, quoteRemoved,
  });
  fieldsRef.current = {
    accountId, senderEmail: selectedEmail, to, cc, bcc, subject, body: latestBody.current, draftId, attachments,
    mode: state.mode, parentId: state.replyTo?.id,
    quote: draftQuote, quoteRemoved,
  };

  useEffect(() => {
    if (accountId === 0 && state.mode === "new" && accounts?.length === 1) {
      setAccountId(accounts[0].id);
      setSelectedEmail(accounts[0].email);
    } else if (accountId && selectedEmail === undefined && accounts) {
      setSelectedEmail(accounts.find(a => a.id === accountId)?.email);
    }
  }, [accounts, accountId, selectedEmail, state.mode]);

  // Manual signature override for this compose: undefined = follow the mode
  // default, null = explicitly none, string = a specific signature id.
  const [manualSigId, setManualSigId] = useState<string | null | undefined>(undefined);
  // A manual pick belongs to the account it was made on; reset when it changes.
  useEffect(() => setManualSigId(undefined), [accountId]);

  const accountSigs = useMemo(
    () => (aiSettings ? signaturesForAccount(aiSettings, accountId) : []),
    [aiSettings, accountId],
  );

  const activeSig = useMemo(() => {
    if (!aiSettings) return null;
    if (manualSigId === null) return null;
    if (manualSigId !== undefined) {
      return accountSigs.find((s) => s.id === manualSigId) ?? null;
    }
    return pickSignature(aiSettings, accountId, state.mode as ComposeMode);
  }, [aiSettings, accountId, manualSigId, accountSigs, state.mode]);

  // Keep the active signature block in the body (fresh composes only; reopened
  // drafts keep their content untouched). The block is swapped in place, so
  // changing the account, mode default, or manual pick works after typing too.
  useEffect(() => {
    if (state.initial) return;
    const cur = fieldsRef.current.body;
    const next = replaceSignature(cur, activeSig?.html ?? "");
    if (next === cur) return;
    const pristine = stripSignature(cur) === init.bodyHtml || isHtmlEmpty(stripSignature(cur));
    setBody(next);
    // keep the caret at the top for replies so typing lands above the signature
    if (!state.passive && pristine && (state.mode === "reply" || state.mode === "reply_all")) {
      requestAnimationFrame(() => bodyRef.current?.focusStart());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSig]);

  // Fetch the original files only after "Include attachments" is selected.
  useEffect(() => {
    if (!includeForwardFiles || state.mode !== "forward" || state.initial || state.draftId) return;
    const files = (original?.attachments ?? []).filter((a) => !a.isInline && !requestedForwardFiles.current.has(a.id));
    if (files.length === 0) return;
    for (const file of files) requestedForwardFiles.current.add(file.id);
    forwardPendingRef.current += files.length;
    setForwardPending(forwardPendingRef.current);
    void Promise.all(
      files.map(async (a) => {
        try {
          const filePath = await call("get_attachment", { attachmentId: a.id });
          if (!mounted.current) return;
          const file = { filePath, filename: a.filename ?? t("thread:attachment.fallbackName") };
          forwardFilesRef.current.push(file);
          if (!includeForwardFilesRef.current) return;
          setAttachments((cur) =>
            cur.some((x) => x.filePath === filePath) ? cur : [...cur, file],
          );
        } catch (e) {
          if (mounted.current) {
            pushToast({
              kind: "error",
              message: t("compose:forwardAttachFailed", {
                name: a.filename ?? t("thread:attachment.fallbackName"),
                detail: errorMessage(e),
              }),
            });
          }
        } finally {
          if (mounted.current) {
            forwardPendingRef.current -= 1;
            setForwardPending(forwardPendingRef.current);
          }
        }
      }),
    );
  }, [includeForwardFiles, state.mode, state.initial, state.draftId, original?.attachments, t, pushToast]);

  const markDirty = () => {
    if (!mounted.current) return;
    lastEditAt.current = Date.now();
    revision.current++;
    if (dirtyRef.current) return;
    const ui = useUi.getState();
    if (ui.composer?.passive && ui.composer.replyTo?.threadId === state.replyTo?.threadId)
      ui.set({composer:{...ui.composer, passive:false}});
    dirtyRef.current = true;
    set({ composerDirty: true });
  };

  const savedQuote = useRef(draftQuote);
  useEffect(() => {
    const previous = savedQuote.current;
    savedQuote.current = draftQuote;
    if (!hydratedOriginal || quoteRemoved || previous === draftQuote ||
        (storedDraftId.current == null && !saving.current)) return;
    // Autosave can run while the original is loading. Persist the hydrated
    // quote in that draft without replacing anything the user has typed.
    revision.current++;
    lastEditAt.current = Date.now();
    dirtyRef.current = true;
    set({ composerDirty: true });
  }, [draftQuote, hydratedOriginal, quoteRemoved, set]);

  const target = state.replyTo;
  const replyIdentity = String(target?.id) + "/" + state.mode;
  const previousReply = useRef(state.previousReplyIdentity ?? replyIdentity);
  useLayoutEffect(() => {
    if (previousReply.current === replyIdentity) return;
    previousReply.current = replyIdentity;
    if (!chatReply || !target || (state.mode !== "reply" && state.mode !== "reply_all")) return;
    generation.current++;
    setGenerating(false);
    setRepliesMenu(null);
    setAiPrevBody(null);
    setAiLastRun(null);
    setAiActions([]);
    setQuickReplies(null);
    const recipients = replyRecipients(target, state.mode, selfEmails);
    setTo(recipients.to);
    setCc(recipients.cc);
    setBcc([]);
    setShowCc(recipients.cc.length > 0);
    setShowBcc(false);
    setAddressesOpen(false);
    if (!state.passive) bodyRef.current?.focus();
    setQuoteOpen(false);
    setQuoteRemoved(false);
    setSubject(/^re:/i.test(target.subject) ? target.subject : i18n.t("compose:replyPrefix", {subject:target.subject}));
    // A selection on an otherwise empty reply needn't create a stored draft.
    if (dirtyRef.current || fieldsRef.current.draftId != null || saving.current) markDirty();
  }, [chatReply, replyIdentity, target, state.mode, selfEmails]);

  const saveDraft = useCallback(async (snapshot?:typeof fieldsRef.current): Promise<number> => {
    while (saving.current) await saving.current;
    const version = revision.current;
    const f = snapshot ?? fieldsRef.current;
    if (!queryClient.getQueryData<Account[]>(["accounts"])?.some(a => a.id === f.accountId && a.email === f.senderEmail))
      throw new Error(i18n.t("compose:chooseMailbox"));
    const portable = outgoingHtml(f.body);
    const plain = htmlToText(portable);
    const withQuote = f.quote !== "" && !f.quoteRemoved;
    const fullBody = withQuote ? `${plain.replace(/\s+$/, "")}\n\n${f.quote}` : plain;
    const fullHtml = withQuote ? `${portable}<br><br>${quoteToHtml(f.quote)}` : portable;
    const pending = call("save_draft", {
      args: {
        draftId: storedDraftId.current,
        accountId: f.accountId,
        to: f.to,
        cc: f.cc,
        bcc: f.bcc,
        subject: f.subject,
        bodyText: fullBody,
        bodyHtml: fullHtml,
        mode: f.mode,
        inReplyToMessageId: f.parentId ?? null,
        attachments: f.attachments,
      },
    }).then(result => result.draftId);
    saving.current = pending;
    try {
      const newId = await pending;
      storedDraftId.current = newId;
      setDraftId(newId);
      fieldsRef.current.draftId = newId;
      setSavedAt(Date.now());
      dirtyRef.current = revision.current !== version;
      if (mounted.current && useUi.getState().composer) set({ composerDirty: dirtyRef.current, editingDraftId: newId });
      return newId;
    } finally {
      saving.current = null;
    }
  }, [set]);

  // Serialize the draft after a pause, outside the typing path.
  useEffect(() => {
    const t = setInterval(() => {
      if (sender && dirtyRef.current && !sending && !forwardDraftPreparing && !saving.current && Date.now() - lastEditAt.current >= 1250)
        void saveDraft().catch(() => undefined);
    }, 1000);
    return () => clearInterval(t);
  }, [saveDraft, sending, sender, forwardDraftPreparing]);

  // Focus: recipients for new/forward, body for replies.
  useEffect(() => {
    if (!state.passive && (state.mode === "reply" || state.mode === "reply_all") &&
      !document.activeElement?.closest(".co-composer")) {
      bodyRef.current?.focusStart();
    }
    // new/forward: RecipientField autoFocus handles it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.passive]);

  const doSend = useCallback(
    async (opts: { sendAt?: number; markDone?: boolean; instant?: boolean } = {}) => {
      const f = fieldsRef.current;
      if (!sender) {
        pushToast({ kind: "error", message: t("compose:chooseMailbox") });
        return;
      }
      const pendingRecipient = Array.from(
        composerRef.current?.querySelectorAll<HTMLInputElement>("[data-mm-recipient-input]") ?? [],
      ).find(input => input.value.trim());
      if (pendingRecipient) {
        pendingRecipient.focus();
        pushToast({ kind: "error", message: t("compose:confirmRecipient") });
        return;
      }
      if (chatReply && (generating || (isHtmlEmpty(stripSignature(f.body)) && !f.attachments.length))) return;
      if (f.to.length === 0) {
        pushToast({ kind: "error", message: t("compose:addRecipient"), durationMs: 3000 });
        return;
      }
      if (waitForOriginal) {
        pushToast({ kind: "info", message: t("thread:loadingMessage"), durationMs: 3000 });
        return;
      }
      if (forwardFilesPreparing || (forwardPendingRef.current > 0 && includeForwardFilesRef.current)) {
        pushToast({ kind: "info", message: t("compose:forwardAttaching"), durationMs: 3000 });
        return;
      }
      if (sendingRef.current || aiPending || proofPending || teamsPending) return;
      sendingRef.current = true;
      setRepliesMenu(null);
      setSending(true);
      // Play the "whoosh" synchronously on the user's send gesture - webviews
      // block audio started later from an async callback (no user activation).
      playSound("send");
      try {
        const id = await saveDraft(f);
        const sendAt = opts.instant ? Date.now() : opts.sendAt;
        const res = await call("queue_send", { args: { draftId: id, sendAt } });
        const reopen: ComposerState = {
          mode: state.mode,
          draftId: id,
          accountId: f.accountId,
          replyTo: original,
          initial: {
            to: f.to,
            cc: f.cc,
            bcc: f.bcc,
            subject: f.subject,
            body: htmlToText(f.body),
            bodyHtml: f.body,
            attachments: f.attachments,
          },
        };
        closeComposer();

        // Show the queued reply (with its body) in the thread right away.
        void queryClient.invalidateQueries({ queryKey: ["threads"] });
        if (state.replyTo) {
          void queryClient.invalidateQueries({ queryKey: ["thread", state.replyTo.threadId] });
        }

        if (opts.instant) {
          pushToast({ kind: "info", message: t("compose:sent"), durationMs: 2500 });
        } else if (opts.sendAt) {
          pushToast({
            kind: "info",
            message: t("compose:scheduled", {
              date: new Date(res.dispatchAt).toLocaleString(undefined, {
                weekday: "short",
                hour: "numeric",
                minute: "2-digit",
              }),
            }),
          });
        } else {
          const durationMs = Math.max(1000, res.dispatchAt - Date.now());
          const toastId = pushToast({
            kind: "info",
            message: t("compose:sendingIn"),
            countdown: true,
            durationMs,
            secondaryLabel: t("compose:sendNow"),
            onSecondary: () => {
              void call("send_now", { actionId: res.actionId });
              useUi.getState().set({ lastUndo: null });
              void queryClient.invalidateQueries({ queryKey: ["threads"] });
            },
            actionLabel: t("compose:undo"),
            onAction: () => buildCommandContext().undo(),
          });
          useUi.getState().set({
            lastUndo: { type: "send", actionId: res.actionId, toastId, reopen },
          });
        }

        if (opts.markDone && state.replyTo) {
          const tid = state.replyTo.sourceThreadId ?? state.replyTo.threadId;
          advanceAfter([tid]);
          void performThreadAction("archive", [tid]);
        }

        // sent/drafts lists changed
        setTimeout(() => {
          void queryClient.invalidateQueries({ queryKey: ["threads"] });
          if (state.replyTo) {
            void queryClient.invalidateQueries({ queryKey: ["thread", state.replyTo.threadId] });
          }
        }, (opts.sendAt || opts.instant ? 0 : res.dispatchAt - Date.now()) + 500);
      } catch (err) {
        pushToast({
          kind: "error",
          message: t("compose:couldntSend", { error: errorMessage(err) }),
        });
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [saveDraft, sender, aiPending, generating, chatReply, proofPending, teamsPending, waitForOriginal, forwardFilesPreparing, original, state.mode, state.replyTo, closeComposer, pushToast, t],
  );

  // Merge picked/dropped paths into the attachment list, skipping dupes.
  const stageAttachmentPaths = (paths: string[]) => {
    if (sendingRef.current) return;
    setAttachments((cur) => [
      ...cur,
      ...paths
        .filter((p) => !cur.some((a) => a.filePath === p))
        .map((p) => ({ filePath: p, filename: p.split(/[\\/]/).pop() || p })),
    ]);
    markDirty();
  };

  // Stage files to attach; the backend reads them from disk at dispatch time.
  const attachFiles = useCallback(async (defaultPath?:string) => {
    if (sendingRef.current) return;
    if (MOCK_MODE) {
      // fake picker: add one mock file chip
      setAttachments((cur) => [
        ...cur,
        {
          filePath: `/tmp/comail-mock/quarterly-report-${cur.length + 1}.pdf`,
          filename: `quarterly-report-${cur.length + 1}.pdf`,
        },
      ]);
      markDirty();
      return;
    }
    try {
      const picked = await openFileDialog({ multiple: true, defaultPath });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      if (paths.length === 0) return;
      stageAttachmentPaths(paths);
    } catch (err) {
      pushToast({
        kind: "error",
        message: t("compose:couldntPickFiles", { error: errorMessage(err) }),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pushToast]);

  // The webview intercepts native OS file drops at the window level (no
  // "over any composer" scoping needed - App.tsx only ever mounts one
  // Composer at a time, full-screen or inline). Skipped in mock/browser dev
  // since there's no real Tauri webview to subscribe to.
  useEffect(() => {
    if (MOCK_MODE) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) return;
        if (event.payload.type !== "leave" && useUi.getState().composer?.passive) {
          const { x, y } = event.payload.position;
          const target = document.elementFromPoint(x / window.devicePixelRatio, y / window.devicePixelRatio);
          if (!target?.closest(".co-composer")) {
            setDragOver(false);
            return;
          }
        }
        if (event.payload.type === "drop") {
          setDragOver(false);
          stageAttachmentPaths(event.payload.paths);
        } else if (event.payload.type === "enter" || event.payload.type === "over") {
          setDragOver(true);
        } else {
          setDragOver(false);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Forward with or without the original's files. */
  const toggleForwardFiles = () => {
    const next = !includeForwardFilesRef.current;
    includeForwardFilesRef.current = next;
    setIncludeForwardFiles(next);
    const files = forwardFilesRef.current;
    const paths = new Set(files.map((f) => f.filePath));
    setAttachments((cur) => {
      const rest = cur.filter((a) => !paths.has(a.filePath));
      return next ? [...rest, ...files] : rest;
    });
    markDirty();
  };

  const removeAttachment = (filePath: string) => {
    setAttachments((cur) => cur.filter((a) => a.filePath !== filePath));
    markDirty();
  };

  // "Write with AI": Enter runs ai_draft, result replaces the body.
  const voiceOn = aiVoice ?? aiSettings?.voiceDrafting ?? false;

  const generateReply = async () => {
    const parent = state.replyTo;
    if (!parent || generating || aiPending || proofPending || sendingRef.current) return;
    const request = ++generation.current;
    const version = revision.current;
    const original = fieldsRef.current.body;
    setGenerating(true);
    try {
      const account = accounts?.find(a => a.id === parent.accountId);
      const signature = (activeSig?.html ?? "").trim();
      const result = (await call("ai_draft", {
        threadId:parent.sourceThreadId ?? parent.threadId, replyToMessageId:parent.id, currentDraft:null,
        instruction:"Draft a concise reply to the selected email, using the latest relevant facts in the thread. Address its questions. Do not invent facts, decisions, promises or completed work. Ask for clarification when needed.",
        senderName:account?.displayName || account?.email || null, voice:voiceOn,
        hasSignature:!!signature,
      })).trim();
      if (!mounted.current || request !== generation.current) return;
      if (version !== revision.current || original !== fieldsRef.current.body) {
        pushToast({kind:"info", message:t("compose:dock.generationChanged")});
        return;
      }
      if (!result) throw new Error(t("compose:dock.emptyGeneration"));
      setAiPrevBody(original);
      setAiLastRun(null);
      setAiActions([]);
      setBody(replaceSignature(textToHtml(signature ? stripTrailingSignoff(result) : result), signature));
      markDirty();
      requestAnimationFrame(() => bodyRef.current?.focus());
    } catch (err) {
      if (mounted.current && request === generation.current) pushToast({kind:"error",message:errorMessage(err)});
    } finally {
      if (mounted.current && request === generation.current) setGenerating(false);
    }
  };

  // With text already in the body the bar edits it ("Edit with AI"): the
  // current draft is sent separately so the model revises it rather than
  // re-expanding. Empty bodies get a fresh draft. Tokens stream straight into
  // the body; once done, a typed follow-up pass may suggest a calendar event.
  const runAiDraft = useCallback(async (rawInstruction: string, baseBody?: string) => {
    const instruction = rawInstruction.trim();
    if (sendingRef.current || generating || proofPending || !instruction || aiPending) return;
    bodyBeforeStream.current = fieldsRef.current.body;
    setAiPending(true);
    setAiActions([]);
    const base = baseBody ?? fieldsRef.current.body;
    const hadPrev = aiPrevBody != null;
    // The signature is re-attached to the draft here (the model is told to
    // skip its own sign-off), so the AI reply carries the account's signature.
    const sigHtml = (activeSig?.html ?? "").trim();
    const requestId = crypto.randomUUID();
    let streamed = "";
    let frame = 0;
    const paint = () => {
      frame = 0;
      setBody(replaceSignature(textToHtml(streamed.trimStart()), sigHtml));
    };
    const unlisten = await subscribeEvent("ai:draft:token", (e) => {
      if (e.requestId !== requestId || !mounted.current) return;
      if (!streamed) {
        // First token: swap the instruction bar for the live result row.
        setAiPrevBody((prev) => prev ?? base);
        setAiOpen(false);
      }
      streamed += e.delta;
      if (!frame) frame = requestAnimationFrame(paint);
    });
    try {
      const current = htmlToText(stripSignature(base)).trim();
      const account = accounts?.find((a) => a.id === fieldsRef.current.accountId);
      const threadId = state.replyTo?.sourceThreadId ?? state.replyTo?.threadId ?? null;
      const text = await call("ai_draft", {
        threadId,
        replyToMessageId: state.replyTo?.id ?? null,
        instruction,
        currentDraft: current || null,
        senderName: account ? (account.displayName ?? account.email) : null,
        voice: voiceOn,
        hasSignature: sigHtml !== "",
        requestId,
      });
      if (frame) cancelAnimationFrame(frame);
      if (!mounted.current) return;
      setAiPrevBody((prev) => prev ?? base);
      setAiLastRun({ instruction, base });
      // The model is told to skip its own sign-off, but strip any stray
      // trailing "Best,"/"Regards," it adds anyway so it never doubles up with
      // the signature block.
      const finalText = sigHtml ? stripTrailingSignoff(text) : text;
      setBody(replaceSignature(textToHtml(finalText), sigHtml));
      markDirty();
      setAiOpen(false);
      setAiInstruction("");
      requestAnimationFrame(() => bodyRef.current?.focus());
      // Typed follow-ups (e.g. "add this meeting to your calendar"); best-effort.
      call("ai_draft_actions", { threadId, draft: finalText })
        .then(setAiActions)
        .catch(() => {});
    } catch (err) {
      if (frame) cancelAnimationFrame(frame);
      // Roll back any partially streamed text.
      if (streamed) {
        setBody(base);
        if (!hadPrev) setAiPrevBody(null);
        setAiOpen(true);
      }
      pushToast({ kind: "error", message: errorMessage(err) });
    } finally {
      unlisten();
      bodyBeforeStream.current = null;
      setAiPending(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiPending, generating, proofPending, aiPrevBody, accounts, state.replyTo, pushToast, voiceOn, activeSig]);

  /** Open the event form prefilled from an AI suggestion, inviting the
   *  draft's recipients. */
  const createSuggestedEvent = (action: AiDraftAction) => {
    const prefill = calendarPrefill(action);
    if (!prefill) return;
    const f = fieldsRef.current;
    useUi.getState().set({
      eventCreate: { prefill: { ...prefill, attendees: [...f.to, ...f.cc] } },
    });
    setAiActions((cur) => cur.filter((a) => a !== action));
  };

  const acceptAiResult = () => {
    setAiPrevBody(null);
    setAiLastRun(null);
    requestAnimationFrame(() => bodyRef.current?.focus());
  };

  // "Proofread": AI copy-edits the current body in place; the existing
  // restore bar undoes it. HTML formatting is preserved by the prompt.
  const runProofread = useCallback(async () => {
    const cur = fieldsRef.current.body;
    if (sendingRef.current || generating || aiPending || isHtmlEmpty(cur) || proofPending) return;
    setProofPending(true);
    try {
      const fixed = (await call("ai_proofread", { body: cur })).trim();
      if (fieldsRef.current.body !== cur) {
        pushToast({kind:"info",message:t("compose:proofreadChanged")});
        return;
      }
      if (fixed && fixed !== cur) {
        setAiPrevBody((prev) => prev ?? cur);
        setAiLastRun(null);
        // Plain-text answers (model stripped the markup) are re-encoded;
        // decode first so entities from the HTML input don't double-escape.
        const parsed = document.createElement("template");
        const source = document.createElement("template");
        parsed.innerHTML = fixed;
        source.innerHTML = cur;
        // The provider may change text only. Reuse the draft's original DOM and
        // attributes whenever its structure matches, otherwise insert plain text.
        const originalNodes = [...source.content.querySelectorAll("*")];
        const revisedNodes = [...parsed.content.querySelectorAll("*")];
        const sameMarkup = originalNodes.length === revisedNodes.length && originalNodes.every((node,i)=>node.cloneNode(false).isEqualNode(revisedNodes[i].cloneNode(false)));
        setBody(sameMarkup && revisedNodes.length ? fixed : textToHtml(htmlToText(fixed)));
        markDirty();
      } else {
        pushToast({ kind: "info", message: t("compose:proofreadClean"), durationMs: 2500 });
      }
    } catch (err) {
      pushToast({ kind: "error", message: errorMessage(err) });
    } finally {
      setProofPending(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiPending, generating, proofPending, pushToast, t]);

  // Teams meetings are a Microsoft-Graph feature: only offer the button on
  // Microsoft accounts.
  const isMicrosoftAccount =
    accounts?.find((acc) => acc.id === accountId)?.provider === "microsoft";

  // "Teams meeting": mint an online meeting via Graph and drop the join link
  // into the body. First use may open the browser for one-time consent.
  const createTeamsMeeting = useCallback(async () => {
    if (sendingRef.current || teamsPending) return;
    setTeamsPending(true);
    try {
      const f = fieldsRef.current;
      const start = Date.now();
      const { joinUrl } = await call("create_teams_meeting", {
        accountId: f.accountId,
        subject: f.subject || t("compose:teamsMeetingTitle"),
        startMs: start,
        endMs: start + 30 * 60 * 1000,
      });
      const block =
        `<p><strong>${escapeHtml(t("compose:teamsMeetingTitle"))}</strong></p>` +
        `<p><a href="${escapeHtml(joinUrl)}">${escapeHtml(t("compose:teamsMeetingJoin"))}</a></p>`;
      markDirty();
      requestAnimationFrame(() => bodyRef.current?.insertHtml(block));
      pushToast({ kind: "info", message: t("compose:teamsMeetingAdded"), durationMs: 2500 });
    } catch (err) {
      pushToast({
        kind: "error",
        message: t("compose:teamsMeetingError", { error: errorMessage(err) }),
      });
    } finally {
      setTeamsPending(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teamsPending, pushToast, t]);

  const restorePreviousBody = () => {
    if (aiPrevBody == null) return;
    setBody(aiPrevBody);
    setAiPrevBody(null);
    setAiLastRun(null);
    setAiActions([]);
    markDirty();
    requestAnimationFrame(() => bodyRef.current?.focus());
  };

  // Keyboard bridge: Cmd+Enter etc. arrive via the shared command registry.
  useEffect(() => {
    return onComposerAction((action, text) => {
      if (sendingRef.current || useUi.getState().composer?.passive) return;
      if (action === "send") void doSend();
      else if (action === "send_done") void doSend({ markDone: true });
      else if (action === "send_later") setSendLaterOpen(true);
      else if (action === "snippet") setSnippetOpen(true);
      else if (action === "instant_send") void doSend({ instant: true });
      else if (action === "attach") void attachFiles();
      else if (action === "share_availability") useUi.getState().set({ availabilityOpen: true });
      else if (action === "proofread") void runProofread();
      else if (action === "discard") set({ composerConfirmOpen: true });
      else if (action === "quote_selection") {
        if (text) {
          markDirty();
          requestAnimationFrame(() => bodyRef.current?.insertHtml(selectionQuoteHtml(text)));
        }
      } else if (action === "ai") {
        setAiOpen(true);
        requestAnimationFrame(() => aiInputRef.current?.focus());
      }
    });
  }, [doSend, attachFiles, runProofread]);

  useEffect(() => {
    if (aiOpen) requestAnimationFrame(() => aiInputRef.current?.focus());
  }, [aiOpen]);

  // Inline snippet expansion: typing ";shortcut " in the editor expands in
  // place (RichBody handles the caret surgery, we resolve the shortcut).
  const expandShortcut = useCallback(
    (name: string): string | null => {
      const snip = snippets?.find((s) => s.shortcut?.toLowerCase() === name.toLowerCase());
      if (!snip) return null;
      void call("use_snippet", { snippetId: snip.id });
      markDirty();
      return snip.bodyText;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snippets],
  );

  // A colleague picked from the body's "@" mention menu is pulled into the
  // recipients so they actually receive the mail: the first mention seeds an
  // empty To field, later ones (or replies with a To already set) go to Cc.
  const addMention = (a: Address) => {
    const email = a.email.toLowerCase();
    const has = (list: Address[]) => list.some((v) => v.email.toLowerCase() === email);
    if (has(to) || has(cc) || has(bcc)) return;
    if (to.length === 0) {
      setTo([a]);
    } else {
      setCc([...cc, a]);
      setShowCc(true);
    }
    markDirty();
  };

  const insertSnippet = (snipId: number) => {
    const snip = snippets?.find((s) => s.id === snipId);
    if (!snip) return;
    if (snip.subject && !subject) setSubject(snip.subject);
    markDirty();
    void call("use_snippet", { snippetId: snip.id });
    setSnippetOpen(false);
    requestAnimationFrame(() => bodyRef.current?.insertText(snip.bodyText));
  };

  const discard = async () => {
    if (draftId != null) {
      try {
        await deleteDrafts([draftId]);
      } catch (err) {
        pushToast({
          kind: "error",
          message: t("compose:discardFailed", { detail: errorMessage(err) }),
        });
        return;
      }
    }
    closeComposer();
  };

  const saveAndClose = async () => {
    if (forwardDraftPreparing) {
      pushToast({ kind: "info", message: t(originalPending ? "thread:loadingMessage" : "compose:forwardAttaching"), durationMs: 3000 });
      return;
    }
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      await saveDraft();
      if (dirtyRef.current) return;
      void queryClient.invalidateQueries({ queryKey: ["threads"] });
      void queryClient.invalidateQueries({ queryKey: ["thread"] });
      closeComposer();
      pushToast({ kind: "info", message: t("compose:draftSaved"), durationMs: 2500 });
    } catch (err) {
      pushToast({ kind: "error", message: errorMessage(err) });
    } finally {
      sendingRef.current = false;
      if (mounted.current) setSending(false);
    }
  };

  const parkReply = async () => {
    const parent = state.replyTo;
    if (!parent || sendingRef.current) return;
    if (!dirtyRef.current && !storedDraftId.current && !state.initial && !saving.current && bodyBeforeStream.current === null) {
      if (useUi.getState().composer === state) closeComposer();
      return;
    }
    sendingRef.current = true;
    const interruptedStream = bodyBeforeStream.current;
    const f = { ...fieldsRef.current, body:interruptedStream ?? fieldsRef.current.body };
    const snapshot: ComposerState = {
      mode:state.mode, accountId:f.accountId, replyTo:original ?? parent, draftId:storedDraftId.current ?? undefined,
      initial:{ to:f.to, cc:f.cc, bcc:f.bcc, subject:f.subject, bodyHtml:f.body, attachments:f.attachments, quoteRemoved:f.quoteRemoved },
    };
    const ui = useUi.getState();
    const threadId = parent.threadId;
    // Detach synchronously. A rapid return can request a reopen while the saved ID
    // and attachment staging paths are in flight, without mounting a second editor.
    ui.set({ minimizedReplies:{...ui.minimizedReplies, [threadId]:{...snapshot, saving:true}},
      ...(ui.composer === state ? {composer:null, composerDirty:false, composerConfirmOpen:false, editingDraftId:null} : {}) });
    let failed = false;
    let attachments = f.attachments;
    try {
      if (saving.current) await saving.current;
      if (dirtyRef.current || interruptedStream !== null) await saveDraft(f);
      const id = storedDraftId.current;
      if (id != null && attachments.length) attachments = (await call("get_draft", { draftId:id })).attachments;
    } catch (err) {
      failed = true;
      pushToast({kind:"error", message:t("compose:dock.saveFailed", {detail:errorMessage(err)})});
    } finally {
      const current = useUi.getState();
      const pending = current.minimizedReplies[threadId];
      if (pending?.saving) {
        const saved = { ...snapshot, draftId:storedDraftId.current ?? undefined, initial:{...snapshot.initial,attachments,unsaved:failed} };
        current.set({ minimizedReplies:{...current.minimizedReplies, [threadId]:saved} });
        if (current.openThreadId === threadId && !current.calendarScreen && !current.composer) {
          if (pending.reopen) current.openComposer(pending.reopen);
        }
      }
    }
  };

  // A sidebar or back action can leave an open reply without first using its fold button.
  // Park it before the reader unmounts so the next thread can open its own composer.
  useLayoutEffect(() => {
    if (!chatReply) return;
    return useUi.subscribe((next, prev) => {
      if (prev.composer === state && prev.openThreadId === state.replyTo?.threadId &&
        (next.openThreadId !== prev.openThreadId || (next.calendarScreen && !prev.calendarScreen))) {
        void parkReply();
      }
    });
  });

  const addressees = [...to, ...cc, ...bcc];
  const activateReply = () => {
    const ui = useUi.getState();
    if (ui.composer?.passive && ui.composer.replyTo?.threadId === state.replyTo?.threadId)
      ui.set({composer:{...ui.composer,passive:false}});
  };
  const toggleTools = () => {
    setToolsOpen(!toolsOpen);
    setRepliesMenu(null);
    setQuoteOpen(false);
  };

  const senderBadge = sender && <MailboxBadge mailbox={{
    email: sender.email, name: accountShortName(sender, aiSettings?.accountShortNames),
    color: accountColor(sender, aiSettings?.accountColors),
  }} />;
  const accountSelect = (
    <label className="mm-compose-from">
      <span>{t("compose:sendingMailbox")}</span>
      <select
      value={sender ? accountId : 0}
      disabled={state.mode !== "new"}
      autoFocus={state.mode === "new" && !sender}
      aria-label={t("compose:sendingMailbox")}
      onChange={(e) => {
        const chosen = accounts?.find(account => account.id === Number(e.target.value));
        if (!chosen) return;
        setAccountId(chosen.id);
        setSelectedEmail(chosen.email);
        if (storedDraftId.current !== null || dirtyRef.current || subject || !bodyEmpty ||
          to.length || cc.length || bcc.length || attachments.length) markDirty();
      }}
      className="mm-sender-select"
    >
      <option value={0} disabled>{t("compose:chooseMailbox")}</option>
      {(accounts ?? []).map((a) => (
        <option key={a.id} value={a.id}>
          {accountShortName(a, aiSettings?.accountShortNames)} · {a.email}
        </option>
      ))}
      </select>
    </label>
  );

  return (
    <div
      ref={composerRef}
      className={
        inline
          ? "co-composer co-fade-in border border-hairline bg-bg1"
          : "co-composer co-fade-in min-h-0 flex-1 overflow-y-auto px-6 pt-6 pb-24"
      }
      style={inline ? { boxShadow: "var(--elev-card)" } : undefined}
      inert={sending}
      data-expanded={chatReply ? toolsOpen : undefined}
      onFocusCapture={chatReply ? activateReply : undefined}
      onClickCapture={chatReply ? activateReply : undefined}
    >
      {/* New messages float as a card on the canvas, matching the inline reply composer. */}
      <div
        className={
          inline
            ? "relative flex w-full flex-col px-5 py-4"
            : "relative mx-auto flex w-full max-w-[860px] flex-col rounded-xl border border-hairline bg-bg1 px-7 pt-5 pb-4"
        }
        style={inline ? undefined : { boxShadow: "var(--elev-card)" }}
      >
        {!inline && (
          <header className="co-hairline-b -mx-7 mb-2 flex items-center justify-between gap-4 px-7 pb-3">
            <button
              className="flex items-center gap-1.5 text-sm text-ink-faint hover:text-ink-muted"
              onClick={() => buildCommandContext().escape()}
            >
              ← {t("compose:close")}
              <kbd className="co-kbd !text-2xs">Esc</kbd>
            </button>
            {accountSelect}
          </header>
        )}

        {/* fields */}
        <div className="flex flex-col">
          {chatReply && state.replyTo && <>
            <div className="mm-dock-heading">
              <button type="button" className="mm-dock-quote" onClick={chatReply.jump} title={t("thread:chat.goParent")}>
                <b>↩ {addressName(state.replyTo.from)}</b><span>{chatReply.excerpt}</span>
              </button>
              <button type="button" className="mm-fold-reply" onClick={toggleTools} aria-expanded={toolsOpen}>
                <Icon name={toolsOpen ? "chevronDown" : "chevronUp"} size={14}/>
                {t(toolsOpen ? "compose:dock.collapse" : "compose:dock.expand")}
              </button>
            </div>
            <div className="mm-dock-route">
              <select aria-label={t("compose:replyMode")} value={state.mode} disabled={aiPending}
                onChange={e => set({composer:{...state, passive:false, mode:e.target.value === "reply_all" ? "reply_all" : "reply"}})}>
                {(["reply","reply_all"] as const).map(mode => <option key={mode} value={mode}>{t("compose:modeTitles."+mode)}</option>)}
              </select>
              {senderBadge}
              <span aria-hidden="true">→</span>
              <button type="button" className="mm-dock-addresses" aria-expanded={addressesOpen}
                title={t("compose:dock.addresses")} onClick={()=>setAddressesOpen(!addressesOpen)}>
                <span>{addressees[0] ? addressName(addressees[0]) : t("compose:addRecipient")}</span>
                {addressees.length > 1 && <b>+{addressees.length - 1}</b>}<Icon name="chevronDown" size={12}/>
              </button>
            </div>
            {addressesOpen && <div className="mm-dock-from">{t("compose:sendingMailbox")} · {sender?.email}</div>}
          </>}
          {inline && !chatReply && (
            <div className="flex items-baseline gap-1.5 pb-1.5">
              {/* Superhuman-style draft header: green "Draft" + muted recipients. */}
              <span className="text-md font-semibold text-ok">{t("compose:draftLabel")}</span>
              {to.length > 0 && (
                <span className="min-w-0 truncate text-md text-ink-muted">
                  {t("compose:draftTo", { names: to.map(addressName).join(", ") })}
                </span>
              )}
              <div className="grow" />
              {accountSelect}
            </div>
          )}
          {(!chatReply || addressesOpen) && <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <RecipientRow
                to={to}
                setTo={(v) => {
                  setTo(v);
                  markDirty();
                }}
                cc={cc}
                setCc={(v) => {
                  setCc(v);
                  markDirty();
                }}
                bcc={bcc}
                setBcc={(v) => {
                  setBcc(v);
                  markDirty();
                }}
                showCc={showCc}
                showBcc={!chatReply || showBcc}
                autoFocusTo={!!sender && (state.mode === "new" || state.mode === "forward")}
                  suggestAccountId={sender?.id}
                  suggestAccountEmail={sender?.email}
              />
            </div>
            {(!showCc || (chatReply && !showBcc)) && (
              <button
                className="mt-2 shrink-0 text-xs text-ink-faint hover:text-accent"
                aria-expanded={showCc && (!chatReply || showBcc)}
                onClick={() => { setShowCc(true); setShowBcc(true); }}
              >
                {t(showCc ? "compose:bcc" : "compose:ccBcc")}
              </button>
            )}
          </div>}

          {/* Replies keep the derived "Re:" subject out of sight (thread title
              already shows it); new messages get the subject as the big title. */}
          {!inline && (
            <input
              value={subject}
              onChange={(e) => {
                setSubject(e.target.value);
                markDirty();
              }}
              placeholder={t("compose:subject")}
              className="co-hairline-b w-full bg-transparent py-3 text-lg font-semibold tracking-tight text-ink outline-none placeholder:font-normal placeholder:text-ink-faint"
              spellCheck={false}
            />
          )}

          {aiOpen && (
            <div data-testid="ai-bar" className="co-fade-in my-2">
              {/* Stacked prompt box (Superhuman "Write a draft"): badge + voice
                  on top, a roomy auto-growing prompt, hints + Generate below. */}
              <AiSurface className="flex flex-col gap-2 px-4 pt-3 pb-2.5 shadow-elev-1">
                <div className="flex items-center justify-between gap-3">
                  <AiBadge
                    className="text-sm"
                    label={
                      bodyEmpty ? t("compose:ai.write") : t("compose:ai.edit")
                    }
                  />
                  <button
                    type="button"
                    onClick={() => setAiVoice(!voiceOn)}
                    title={t("compose:ai.voiceTip")}
                    aria-pressed={voiceOn}
                    className={`shrink-0 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                      voiceOn
                        ? "co-ai-fill border-transparent text-ink"
                        : "border-hairline text-ink-faint hover:text-ink-muted"
                    }`}
                  >
                    {t("compose:aiVoice")}
                  </button>
                </div>
                <textarea
                  ref={aiInputRef}
                  rows={2}
                  value={aiInstruction}
                  onChange={(e) => {
                    setAiInstruction(e.target.value);
                    // Auto-grow up to ~6 lines, then scroll.
                    const el = e.currentTarget;
                    el.style.height = "auto";
                    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void runAiDraft(aiInstruction);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setAiOpen(false);
                      requestAnimationFrame(() => bodyRef.current?.focus());
                    }
                  }}
                  disabled={aiPending}
                  placeholder={t("compose:aiPlaceholder")}
                  className="min-h-[52px] w-full resize-none bg-transparent text-md leading-relaxed text-ink outline-none placeholder:text-ink-faint disabled:opacity-60"
                />
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-ink-faint">{t("compose:ai.hint")}</span>
                  <Button
                    size="sm"
                    variant="ai"
                    busy={aiPending}
                    disabled={!aiInstruction.trim()}
                    onClick={() => void runAiDraft(aiInstruction)}
                  >
                    {aiPending ? t("compose:drafting") : t("compose:ai.generate")}
                  </Button>
                </div>
              </AiSurface>
            </div>
          )}

          {aiPrevBody != null && !aiOpen && (!chatReply || toolsOpen) && (
            <div
              data-testid="ai-result"
              className="co-fade-in flex flex-wrap items-center gap-1.5 py-1.5 text-xs text-ink-faint"
            >
              <AiSparkle size={12} />
              <span className="mr-1">{t("compose:aiDraftInserted")}</span>
              {aiPending ? (
                <span className="co-ai-icon inline-flex items-center gap-1.5">
                  <Spinner />
                  <span className="text-ink-faint">{t("compose:drafting")}</span>
                </span>
              ) : (
                <>
                  <Button size="sm" variant="secondary" icon="check" onClick={acceptAiResult}>
                    {t("compose:ai.accept")}
                  </Button>
                  {aiLastRun && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="repeat"
                      onClick={() => void runAiDraft(aiLastRun.instruction, aiLastRun.base)}
                    >
                      {t("compose:ai.retry")}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => void runAiDraft(AI_REFINE.shorten)}>
                    {t("compose:ai.shorten")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void runAiDraft(AI_REFINE.lengthen)}>
                    {t("compose:ai.lengthen")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void runAiDraft(AI_REFINE.improve)}>
                    {t("compose:ai.improve")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={restorePreviousBody}>
                    {t("compose:restorePrevious")}
                  </Button>
                </>
              )}
            </div>
          )}

          {aiActions.length > 0 && !aiPending && (
            <div data-testid="ai-actions" className="co-fade-in flex flex-wrap items-center gap-1.5 py-1 text-xs">
              {aiActions.map((action, i) => {
                switch (action.kind) {
                  case "create_event": {
                    const prefill = calendarPrefill(action);
                    if (!prefill) return null;
                    const when = new Date(prefill.startsAt).toLocaleString(i18n.language, {
                      weekday: "short",
                      month: "short",
                      day: "numeric",
                      ...(action.allDay ? {} : { hour: "numeric", minute: "2-digit" }),
                    });
                    return (
                      <button
                        key={i}
                        type="button"
                        onClick={() => createSuggestedEvent(action)}
                        title={t("compose:ai.addToCalendarTip")}
                        className="co-ai-fill inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-ink transition-opacity hover:opacity-90"
                      >
                        <Icon name="calendar" size={12} />
                        <span>{t("compose:ai.addToCalendar")}</span>
                        <span className="text-ink-muted">
                          {action.title} · {when}
                        </span>
                      </button>
                    );
                  }
                }
              })}
              <button
                type="button"
                onClick={() => setAiActions([])}
                className="px-1 text-ink-faint hover:text-ink-muted"
              >
                {t("compose:ai.dismiss")}
              </button>
            </div>
          )}

          {(attachments.length > 0 || offerForwardFiles) && (
            <div data-testid="attachment-chips" className="flex flex-wrap items-center gap-2 py-2">
              {offerForwardFiles && (
                <div className="text-xs [&_.text-base]:text-xs [&_.text-base]:text-ink-muted">
                  <Checkbox
                    checked={includeForwardFiles}
                    onChange={toggleForwardFiles}
                    label={t("compose:forwardIncludeFiles", { count: forwardFileCount })}
                  />
                </div>
              )}
              {includeForwardFiles && forwardPending > 0 && (
                <span className="co-chip text-ink-faint">
                  <Icon name="paperclip" size={11} />
                  {t("compose:forwardAttachingCount", { count: forwardPending })}
                </span>
              )}
              {attachments.map((a) => (
                <span key={a.filePath} className="co-chip" title={a.filePath}>
                  <Icon name="paperclip" size={11} />
                  {a.filename}
                  <button
                    className="ml-0.5 rounded px-0.5 text-ink-faint hover:text-danger"
                    onClick={() => removeAttachment(a.filePath)}
                    aria-label={t("compose:removeNamed", { name: a.filename })}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <RichBody
            ref={bodyRef}
            replacement={replacement}
            accountId={sender?.id}
            accountEmail={sender?.email}
            onChange={(html, empty) => {
              latestBody.current = html;
              fieldsRef.current.body = html;
              setBodyEmpty(empty);
              markDirty();
            }}
            placeholder={chatReply ? t("compose:dock.placeholder") : t("compose:bodyPlaceholder", { mod: MOD_LABEL })}
            minHeightClass={chatReply ? "mm-dock-body" : inline ? "min-h-[140px]" : "min-h-[320px]"}
            compactToolbar={!!chatReply && !toolsOpen}
            toolbarExtras={chatReply && toolsOpen && <div className="mm-dock-extras">
              <button type="button" ref={repliesTrigger} aria-haspopup="menu" aria-expanded={!!repliesMenu}
                onClick={e => {
                  const rect=e.currentTarget.getBoundingClientRect();
                  setRepliesMenu(repliesMenu ? null : {x:rect.left,y:rect.bottom+3});
                }}>{t("compose:dock.quick")} <Icon name="chevronDown" size={12}/></button>
              {originalQuote && !quoteRemoved && <button type="button" aria-expanded={quoteOpen} onClick={()=>setQuoteOpen(!quoteOpen)}>
                {t("compose:quotedLabel")} <Icon name="chevronDown" size={12}/></button>}
            </div>}
            expandShortcut={expandShortcut}
            onMention={addMention}
          />

          {chatReply && repliesMenu && createPortal(<div onKeyDown={e=>{
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setRepliesMenu(null); repliesTrigger.current?.focus(); }
          }}>
            <Popover {...repliesMenu} onClose={()=>setRepliesMenu(null)}>
              {(quickReplies ?? [t("compose:quickReply1"),t("compose:quickReply2"),t("compose:quickReply3")]).map((s,i) =>
                <button type="button" role="menuitem" autoFocus={i===0} className="mm-quick-option" key={s}
                  onClick={()=>{
                    if (sendingRef.current) return;
                    setRepliesMenu(null);
                    bodyRef.current?.insertText(s);
                  }}>{s}</button>)}
            </Popover></div>, document.body)}
          {!chatReply && showSuggestions && (state.mode === "reply" || state.mode === "reply_all") &&
            (quickReplies || quickRepliesFallback) && (
              <div
                className="flex flex-wrap items-center gap-2 pb-3"
                data-testid="quick-replies"
              >
                {quickReplies && <AiSparkle size={13} className="co-chip-pop" />}
                {(
                  quickReplies ?? [
                    t("compose:quickReply1"),
                    t("compose:quickReply2"),
                    t("compose:quickReply3"),
                  ]
                ).map((s, i) => (
                  <button
                    key={s}
                    style={{ animationDelay: `${(i + 1) * 60}ms` }}
                    className="co-chip-pop rounded-full border border-hairline bg-bg0 px-3 py-1 text-sm text-ink-muted hover:border-hairline-strong hover:bg-bg2 hover:text-ink"
                    onClick={() => {
                      markDirty();
                      bodyRef.current?.insertText(s);
                    }}
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}

          {(!chatReply || (toolsOpen && quoteOpen)) && originalQuote && !quoteRemoved && (
            <div className="pb-3">
              {!quoteOpen ? (
                <button
                  className="rounded-control border border-hairline bg-bg2 px-2.5 pb-1 text-md leading-[10px] tracking-widest text-ink-faint hover:text-ink"
                  title={t("compose:showQuoted")}
                  aria-label={t("compose:showQuoted")}
                  onClick={() => setQuoteOpen(true)}
                >
                  ⋯
                </button>
              ) : (
                <div className="co-fade-in rounded-control border-l-2 border-hairline-strong bg-bg0/60 px-3 py-2">
                  <div className="mb-1 flex items-center gap-3 text-xs text-ink-faint">
                    <span className="font-semibold tracking-wide uppercase">
                      {t("compose:quotedLabel")}
                    </span>
                    <div className="grow" />
                    <button className="hover:text-ink" onClick={() => setQuoteOpen(false)}>
                      {t("compose:hideQuoted")}
                    </button>
                    <button
                      className="hover:text-danger"
                      onClick={() => {
                        setQuoteRemoved(true);
                        markDirty();
                      }}
                    >
                      {t("compose:removeQuoted")}
                    </button>
                  </div>
                  <pre className="max-h-44 overflow-y-auto font-sans text-sm leading-relaxed whitespace-pre-wrap text-ink-faint">
                    {stripQuoteMarkers(originalQuote)}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>

        {/* footer */}
        <div className="mm-composer-footer mt-1 flex shrink-0 items-center gap-3 border-t border-hairline pt-3">
          <Button variant="primary" className="mm-dock-send px-4" onClick={() => void doSend()}
            disabled={!sender || sending || generating || aiPending || proofPending || teamsPending || (!!chatReply && bodyEmpty && !attachments.length)}>
            {t("compose:send")}
          </Button>
          <Button
            icon="paperclip"
            onClick={() => void attachFiles()}
            title={`${t("compose:attach")} (${MOD_LABEL}⇧A)`}
          >
            {t("compose:attach")}
          </Button>
          <Nextcloud attach={path=>void attachFiles(path)} insert={url=>{
            if (!sendingRef.current) requestAnimationFrame(()=>bodyRef.current?.insertText(url));
          }}/>
          <Button
            variant="ai"
            size="sm"
            onClick={() => void runProofread()}
            busy={proofPending}
            disabled={generating || aiPending || bodyEmpty}
            title={`${t("compose:proofread")} (${MOD_LABEL}⇧P)`}
          >
            {t("compose:proofread")}
          </Button>
          {chatReply && <Button size="sm" variant="ai" busy={generating} disabled={aiPending || proofPending}
            onClick={()=>void generateReply()} title={t("compose:dock.generateHint")}>
            {t(generating ? "compose:dock.generating" : "compose:dock.generate")}
          </Button>}
          {chatReply && !toolsOpen && aiPrevBody != null && <Button size="sm" variant="ghost" onClick={restorePreviousBody}>
            {t("compose:restorePrevious")}
          </Button>}
          {(!chatReply || toolsOpen) && isMicrosoftAccount && (
            <Button
              icon="video"
              onClick={() => void createTeamsMeeting()}
              busy={teamsPending}
              title={t("compose:teamsMeetingTip")}
            >
              {t("compose:teamsMeeting")}
            </Button>
          )}
          {!chatReply && <span
            className="min-w-0 truncate whitespace-nowrap text-xs text-ink-faint"
            title={t("compose:footerHints", { mod: MOD_LABEL })}
          >
            {t("compose:footerHints", { mod: MOD_LABEL })}
          </span>}
          <div className="grow" />
          {(!chatReply || toolsOpen) && <Button
            variant="ghost"
            size="sm"
            icon="trash"
            onClick={() => set({ composerConfirmOpen: true })}
            title={`${t("compose:discardDraft")} (${MOD_LABEL}⇧⌫)`}
          >
            {t("compose:discard")}
          </Button>}
          {(!chatReply || toolsOpen) && (!state.initial || state.previousReplyIdentity) && accountSigs.length > 0 && (
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={signatureMenu != null}
              title={t("compose:signature.label")}
              data-testid="signature-picker"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setSignatureMenu(signatureMenu ? null : { x: r.left, y: r.bottom + 4 });
              }}
              className="flex shrink-0 items-center gap-1 rounded-control px-1.5 py-0.5 text-xs whitespace-nowrap text-ink-faint hover:bg-bg2 hover:text-ink-muted"
            >
              {t("compose:signature.trigger", {
                name: activeSig?.name ?? t("compose:signature.none"),
              })}
              <Icon name="chevronDown" size={12} />
            </button>
          )}
          {signatureMenu && (
            <Popover x={signatureMenu.x} y={signatureMenu.y} onClose={() => setSignatureMenu(null)}>
              {accountSigs.map((s) => (
                <MenuItem
                  key={s.id}
                  label={s.name}
                  active={activeSig?.id === s.id}
                  icon={<SigCheck on={activeSig?.id === s.id} />}
                  onClick={() => {
                    setManualSigId(s.id);
                    setSignatureMenu(null);
                    markDirty();
                  }}
                />
              ))}
              <MenuDivider />
              <MenuItem
                label={t("compose:signature.none")}
                active={!activeSig}
                icon={<SigCheck on={!activeSig} />}
                onClick={() => {
                  setManualSigId(null);
                  setSignatureMenu(null);
                  markDirty();
                }}
              />
            </Popover>
          )}
          <span className="shrink-0 whitespace-nowrap text-xs text-ink-faint">
            {savedAt ? t("compose:draftSaved") : dirtyRef.current ? t("compose:unsaved") : ""}
          </span>
        </div>

        {/* discard / save confirm */}
        {confirmOpen && (
          <div className="co-fade-in absolute inset-0 z-10 flex items-center justify-center rounded-card bg-bg0/70 backdrop-blur-[2px]">
            <div className="flex flex-col items-center gap-3 rounded-card border border-hairline bg-bg1 px-6 py-5 shadow-elev-2">
              <span className="text-base text-ink">{t("compose:keepDraft")}</span>
              <div className="flex gap-2">
                <Button variant="primary" onClick={() => void saveAndClose()}>
                  {t("compose:saveDraftButton")}
                </Button>
                <Button variant="danger" onClick={() => void discard()}>
                  {t("compose:discard")}
                </Button>
                <Button onClick={() => set({ composerConfirmOpen: false })}>
                  {t("compose:keepWriting")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {dragOver && (
          <div className="co-fade-in pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-card border-2 border-dashed border-accent bg-accent/10">
            <span className="rounded-control bg-bg1 px-3.5 py-1.5 text-base font-medium text-accent shadow-elev-2">
              {t("compose:dropToAttach")}
            </span>
          </div>
        )}

      {sendLaterOpen && (
        <TimePopover
          title={t("compose:sendLater")}
          verb={t("compose:send")}
          onClose={() => setSendLaterOpen(false)}
          onPick={(at) => {
            setSendLaterOpen(false);
            void doSend({ sendAt: at });
          }}
        />
      )}

      {snippetOpen && (
        <SnippetPicker
          snippets={snippets ?? []}
          onClose={() => setSnippetOpen(false)}
          onPick={insertSnippet}
        />
      )}

      {availabilityOpen && (
        <AvailabilityPicker
          onClose={() => useUi.getState().set({ availabilityOpen: false })}
          onInsert={(html) => {
            markDirty();
            requestAnimationFrame(() => bodyRef.current?.insertHtml(html));
          }}
        />
      )}
      </div>
    </div>
  );
}

function RecipientRow(props: {
  to: Address[];
  setTo: (v: Address[]) => void;
  cc: Address[];
  setCc: (v: Address[]) => void;
  bcc: Address[];
  setBcc: (v: Address[]) => void;
  showCc: boolean;
  showBcc: boolean;
  autoFocusTo: boolean;
  /** Contact suggestions follow the selected sender. */
  suggestAccountId?: number;
  suggestAccountEmail?: string;
}) {
  const { t } = useTranslation();
  return (
    <>
      <RecipientField label={t("compose:to")} value={props.to} onChange={props.setTo} autoFocus={props.autoFocusTo} accountId={props.suggestAccountId} accountEmail={props.suggestAccountEmail} />
      {props.showCc && (
        <>
          <RecipientField label={t("compose:cc")} value={props.cc} onChange={props.setCc} accountId={props.suggestAccountId} accountEmail={props.suggestAccountEmail} />
          {props.showBcc && <RecipientField label={t("compose:bcc")} value={props.bcc} onChange={props.setBcc} accountId={props.suggestAccountId} accountEmail={props.suggestAccountEmail} />}
        </>
      )}
    </>
  );
}

/** Leading check for the current choice in the signature menu; a same-width
 *  blank keeps the labels aligned. */
function SigCheck({ on }: { on: boolean }) {
  return on ? <Icon name="check" size={13} className="text-accent" /> : <span className="w-[13px]" />;
}

function SnippetPicker({
  snippets,
  onClose,
  onPick,
}: {
  snippets: Snippet[];
  onClose: () => void;
  onPick: (id: number) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const filtered = snippets.filter(
    (s) =>
      s.name.toLowerCase().includes(query.toLowerCase()) ||
      (s.shortcut ?? "").toLowerCase().includes(query.toLowerCase()),
  );

  return (
    <div className="co-overlay flex items-start justify-center pt-[20vh]" onMouseDown={onClose}>
      <div
        className="co-pop-in w-[440px] rounded-card border border-hairline bg-bg1 p-1 shadow-elev-2"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setCursor(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setCursor((c) => Math.min(filtered.length - 1, c + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setCursor((c) => Math.max(0, c - 1));
            } else if (e.key === "Enter" && filtered[cursor]) {
              e.preventDefault();
              onPick(filtered[cursor].id);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
          placeholder={t("compose:insertSnippet")}
          className="co-hairline-b w-full bg-transparent px-3 py-2 text-md text-ink outline-none placeholder:text-ink-faint"
        />
        <div className="max-h-64 overflow-y-auto pt-1">
          {filtered.length === 0 && (
            <p className="px-3 py-4 text-center text-sm text-ink-faint">{t("compose:noSnippets")}</p>
          )}
          {filtered.map((s, i) => (
            <button
              key={s.id}
              className={`flex w-full items-baseline gap-2 rounded-control px-3 py-2 text-left ${
                i === cursor ? "bg-[var(--selected-bg)]" : "hover:bg-bg2"
              }`}
              onMouseMove={() => setCursor(i)}
              onClick={() => onPick(s.id)}
            >
              <span className="text-base text-ink">{s.name}</span>
              {s.shortcut && <span className="font-mono text-xs text-accent">;{s.shortcut}</span>}
              <span className="ml-auto truncate pl-3 text-xs text-ink-faint">
                {s.bodyText.replace(/\s+/g, " ").slice(0, 40)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
