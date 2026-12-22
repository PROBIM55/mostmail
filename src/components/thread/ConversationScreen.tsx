import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { calendarPrefill } from "../../lib/calendarSuggestion";
import { call } from "../../ipc/commands";
import { errorMessage } from "../../ipc/errors";
import { deleteDrafts, performThreadAction } from "../../queries/actions";
import { prefetchThread, useAccounts, useSettings, useThread } from "../../queries/hooks";
import { MailboxBadge } from "../common/MailboxBadge";
import { Nextcloud } from "../common/Nextcloud";
import { useUi } from "../../stores/ui";

import { MOD_LABEL, accountColor, accountShortName, addressName, longDate, longTime, relativeTime } from "../../lib/format";
import { latestUnsubscribeMessage, unsubscribeFromMessage } from "../../lib/unsubscribe";
import { Composer } from "../compose/Composer";
import { AiBadge, AiSurface } from "../ui/Ai";
import { Button, IconButton } from "../ui/Button";
import { SectionLabel } from "../ui/Field";
import { Spinner } from "../ui/Spinner";
import { MessageCard } from "./MessageCard";
import { ChatMessage } from "./ChatMessage";
import { chatContent, replyParents } from "../../lib/chat";

/** Any of these means the user took over scrolling, ending the on-open
 *  auto-align (wheel/trackpad, touch, keyboard nav, scrollbar drag). */
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "mousedown"] as const;

export function ConversationScreen({ threadId }: { threadId: number }) {
  const { t } = useTranslation();
  const { data, isLoading, isError } = useThread(threadId);
  const { data: accounts } = useAccounts();
  const { data: settings } = useSettings();
  const focusedMessageId = useUi((s) => s.focusedMessageId);
  const visibleThreadIds = useUi((s) => s.visibleThreadIds);
  const openThread = useUi((s) => s.openThread);
  const openComposer = useUi((s) => s.openComposer);
  const set = useUi((s) => s.set);
  const hasSummary = useUi((s) => s.aiSummaries[threadId] != null);
  // Pointer selection (hover / click) makes a message the reply target without
  // scrolling the view - only keyboard nav (N/P) scrolls the cursor into view.
  const selectMessage = (id: number) => {
    if (useUi.getState().focusedMessageId !== id)
      set({ focusedMessageId: id, messageCursorSource: "pointer" });
  };
  const composer = useUi((s) => s.composer);
  const composerSession = useUi(s => s.composerSession);
  const minimized = useUi((s) => s.minimizedReplies[threadId]);
  const inlineComposer = composer != null && composer.replyTo?.threadId === threadId;
  const [sendingReply,setSendingReply] = useState(false);
  const docked = inlineComposer && (composer.mode === "reply" || composer.mode === "reply_all");

  // Explicit expand/collapse overrides (id -> expanded)
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  const [chatView, setChatView] = useState(true);
  const [returnPoint, setReturnPoint] = useState<{thread: number; id: number} | null>(null);
  useEffect(() => setOverrides({}), [threadId]);
  const initialUnread = useRef<{ thread: number; id?: number } | null>(null);

  // Keyboard message nav (N/P) expands the message it lands on and keeps it
  // open. Pointer selection (hover/click) never triggers this, so moving the
  // mouse to pick a reply target doesn't expand or collapse anything.
  useEffect(() => {
    if (focusedMessageId != null && useUi.getState().messageCursorSource === "keyboard") {
      setOverrides((o) => ({ ...o, [focusedMessageId]: true }));
      const anchor = document.getElementById(`mm-message-${focusedMessageId}`);
      if (anchor?.querySelector(".mm-chat-line")) anchor.scrollIntoView({block:"nearest"});
    }
  }, [focusedMessageId]);

  // Ref on the newest (last) message so the count header can jump to it on long
  // threads. We walk up from it to find the actual scroll container (the
  // overflow-y-auto wrapper isn't reliably the scroller at runtime) and scroll
  // that fully to the bottom - guaranteed to land on the latest message.
  const lastMsgRef = useRef<HTMLDivElement>(null);
  const scrollToLatest = () => {
    const target = lastMsgRef.current;
    if (!target) return;
    // Belt-and-suspenders, because the real scroll container differs between
    // the Tauri webview and the browser, and native `behavior:"smooth"` is
    // unreliable there:
    //   1. scrollIntoView lets the engine find and scroll the right container.
    //   2. Then force every overflowing ancestor + the document to the bottom
    //      (instant assignment; harmless no-op on non-scrollers).
    target.scrollIntoView({ block: "end" });
    for (let el: HTMLElement | null = target.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 1) el.scrollTop = el.scrollHeight;
    }
    const doc = document.scrollingElement as HTMLElement | null;
    if (doc) doc.scrollTop = doc.scrollHeight;
  };

  // On open, bring the message that matters (first unread, else the latest)
  // to the middle of the view. Without this, long threads open pinned to the
  // top and the new mail sits below the fold. Runs once per thread; keyboard
  // and pointer scrolling afterwards are untouched.
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const autoScrolledFor = useRef<number | null>(null);
  // Whether the on-open anchor is the very first message (nothing read above
  // it). Set in render below; read by the auto-center effect.
  const anchorIsFirstRef = useRef(false);

  // A freshly opened thread must start at the top. App keeps a single
  // ConversationScreen mounted (no key), so the scroll container is reused and
  // its scrollTop otherwise carries over from the previous email - most visible
  // at small window sizes, where the thread actually overflows. Reset it as a
  // layout effect so the top lands before the browser paints the new thread,
  // once per thread (never on later `data` changes like auto-mark-read, which
  // would yank a reader back to the top). The real scroller differs between the
  // Tauri webview and the browser, so clear the wrapper, any overflowing
  // ancestor, and the document - the reverse of scrollToLatest.
  const scrollerRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [titleOffscreen,setTitleOffscreen] = useState(false);
  useEffect(() => {
    const title = titleRef.current;
    if (!title || !scrollerRef.current) return;
    const observer = new IntersectionObserver(([entry]) => setTitleOffscreen(!entry.isIntersecting), {root:scrollerRef.current});
    observer.observe(title);
    return () => observer.disconnect();
  }, [threadId,isLoading,isError]);
  const scrollResetFor = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!data || scrollResetFor.current === threadId) return;
    const el = scrollerRef.current;
    if (!el) return;
    scrollResetFor.current = threadId;
    el.scrollTop = 0;
    for (let a: HTMLElement | null = el.parentElement; a; a = a.parentElement)
      if (a.scrollHeight > a.clientHeight + 1) a.scrollTop = 0;
    const doc = document.scrollingElement as HTMLElement | null;
    if (doc) doc.scrollTop = 0;
  }, [data, threadId]);

  useEffect(() => {
    if (!data || autoScrolledFor.current === threadId) return;
    autoScrolledFor.current = threadId;
    // The first unread IS the first message: the layout effect already parked us
    // at the top, which is where new mail should start. Only threads with read
    // history above the new mail need centering to pull it above the fold.
    if (anchorIsFirstRef.current) return;

    // A message that (nearly) fills the viewport aligns to its top so its body
    // occupies the screen; a short one centers so the surrounding thread stays
    // visible for context.
    const align = () => {
      const el = anchorRef.current;
      if (!el) return;
      let scroller: HTMLElement | null = el.parentElement;
      while (scroller && scroller.scrollHeight <= scroller.clientHeight + 1)
        scroller = scroller.parentElement;
      const viewH = scroller?.clientHeight ?? window.innerHeight;
      el.scrollIntoView({ block: el.offsetHeight > viewH * 0.6 ? "start" : "center" });
    };

    // Message bodies render into sandboxed iframes that are measured and grow
    // well after first paint (body fetch, remote images, the height
    // transition), so a one-shot scroll lands short: at scroll time the anchor
    // is a small skeleton at the very end of the content, the scroller clamps
    // at its bottom, and once the iframe grows the message header is left
    // pinned at the bottom edge with the whole body below the fold. Instead,
    // re-align on every content resize during a settle window - and stop the
    // moment the user scrolls on their own.
    let done = false;
    const ro = new ResizeObserver(align);
    const stop = () => {
      if (done) return;
      done = true;
      ro.disconnect();
      for (const ev of USER_SCROLL_EVENTS) window.removeEventListener(ev, stop, true);
      window.clearTimeout(settle);
    };
    const content = scrollerRef.current?.firstElementChild;
    if (content) ro.observe(content);
    for (const ev of USER_SCROLL_EVENTS) window.addEventListener(ev, stop, true);
    const settle = window.setTimeout(stop, 2000);
    const raf = requestAnimationFrame(align);
    return () => {
      cancelAnimationFrame(raf);
      stop();
    };
  }, [data, threadId]);

  // Hide the draft that's open in the inline composer so it isn't double-rendered.
  const editingDraftId = useUi((s) => s.editingDraftId);
  const hiddenDraftId = inlineComposer ? editingDraftId : minimized?.draftId;
  const messages = useMemo(
    () => [...(data?.messages ?? []), ...(data?.linkedMessages ?? [])]
      .filter(m => m.id !== hiddenDraftId).sort((a,b)=>a.date-b.date || a.id-b.id),
    [data, hiddenDraftId],
  );
  const latestReplyTarget = useMemo(() => {
    const recent = [...messages].reverse().filter(m => !m.isDraft && m.sourceThreadId == null);
    return recent.find(m => !m.isOutgoing) ?? recent[0];
  }, [messages]);
  useEffect(() => {
    if (!latestReplyTarget || !accounts?.length || composer || minimized?.saving) return;
    // Paint the conversation before initializing the passive reply editor.
    const timer = setTimeout(() => {
      const ui = useUi.getState();
      if (ui.composer || ui.openThreadId !== threadId || ui.calendarScreen) return;
      const parent = messages.find(m => m.id === minimized?.replyTo?.id) ?? latestReplyTarget;
      openComposer({mode:minimized?.mode === "reply_all" ? "reply_all" : "reply",
        replyTo:parent, accountId:parent.accountId, passive:true});
    }, 120);
    return () => clearTimeout(timer);
  }, [accounts, composer, latestReplyTarget, messages, minimized, openComposer, threadId]);

  // Auto mark read shortly after opening.
  const chat = chatView && messages.length > 1;
  const myReplies = useMemo(() => messages.filter(m => m.isOutgoing && !m.isDraft), [messages]);
  const parents = useMemo(() => replyParents(chat ? messages : []), [chat, messages]);
  const contents = useMemo(() => new Map(chat ? messages.map(m => [m.id, chatContent(m, parents.get(m.id))] as const) : []), [chat, messages, parents]);

  const unreadCount = data?.thread.unreadCount;
  const lastMessageAt = data?.thread.lastMessageAt;
  useEffect(() => {
    if (!unreadCount) return;
    const t = setTimeout(() => {
      void performThreadAction("mark_read", [threadId]);
    }, 500);
    return () => clearTimeout(t);
  }, [unreadCount, lastMessageAt, threadId]);

  const position = visibleThreadIds.indexOf(threadId);
  const neighbourId = position >= 0 ? visibleThreadIds[position + 1] ?? visibleThreadIds[position - 1] : undefined;
  useEffect(() => {
    if (!data || neighbourId == null) return;
    const timer = setTimeout(() => prefetchThread(neighbourId), 300);
    return () => clearTimeout(timer);
  }, [data?.thread.id, neighbourId]);

  if (isLoading) {
    return <div className="flex flex-1 items-center justify-center text-[13px] text-ink-faint">{t("common:loading")}</div>;
  }
  if (isError || !data) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-[13px] text-ink-faint">
        {t("thread:couldntLoad")}
        <button className="text-accent" onClick={() => openThread(null)}>
          {t("thread:backToList")}
        </button>
      </div>
    );
  }

  const lastId = messages[messages.length - 1]?.id;
  const mailbox = accounts?.find((a) => a.id === data.thread.accountId);
  const identity = mailbox && { email: mailbox.email, name: accountShortName(mailbox, settings?.accountShortNames), color: accountColor(mailbox, settings?.accountColors) };
  const participants = new Map(messages.flatMap((m) => [m.from, ...m.to, ...m.cc])
    .filter((a) => a.email).map((a) => [a.email.toLowerCase(), a]));
  const jumpTo = (id: number) => {
    selectMessage(id);
    setOverrides((previous) => ({ ...previous, [id]: true }));
    requestAnimationFrame(() => {
      const target = document.getElementById(`mm-message-${id}`);
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:"center"});
    });
  };
  // Where the on-open auto-scroll lands: the first unread message (start of
  // what's new), falling back to the newest one.
  if (initialUnread.current?.thread !== threadId) {
    initialUnread.current = {thread: threadId, id: messages.find((m) => !m.isRead && !m.isDraft && m.sourceThreadId == null)?.id};
  }
  const anchorId = initialUnread.current.id ?? lastId;
  anchorIsFirstRef.current = anchorId === messages[0]?.id;
  // The message a reply will target, mirrored as a highlight so it's always
  // clear which one is selected. Defaults (nothing hovered/navigated yet) to
  // the latest incoming message - matching the keyboard `compose` fallback - so
  // the highlight and the reply target never disagree.
  const nonDraft = messages.filter((m) => !m.isDraft && m.sourceThreadId == null);
  const defaultTargetId =
    [...nonDraft].reverse().find((m) => !m.isOutgoing)?.id ??
    nonDraft[nonDraft.length - 1]?.id ??
    null;
  const selectedId = focusedMessageId ?? defaultTargetId;
  // Same message the U shortcut targets, so button and key never disagree.
  const unsubMsg = latestUnsubscribeMessage(data.messages);

  // Seed a reply composer with the AI's proposed answer, targeting the same
  // message a manual reply would (the highlighted one), quote and recipients
  // included - the user reviews and sends.
  const useProposedReply = (text: string) => {
    const target =
      nonDraft.find((m) => m.id === selectedId) ??
      [...nonDraft].reverse().find((m) => !m.isOutgoing) ??
      nonDraft[nonDraft.length - 1];
    if (!target) return;
    openComposer({
      mode: "reply",
      replyTo: target,
      accountId: target.accountId,
      initial: {
        to: target.isOutgoing ? target.to : [target.from],
        subject: /^re:/i.test(target.subject)
          ? target.subject
          : t("compose:replyPrefix", { subject: target.subject }),
        body: text,
      },
    });
  };

  const editDraft = async (draftId: number) => {
    try {
      const draft = await call("get_draft", { draftId });
      const mode =
        draft.mode === "reply" ||
        draft.mode === "reply_all" ||
        draft.mode === "forward"
          ? draft.mode
          : "new";
      const replyTo =
        draft.inReplyToMessageId == null
          ? undefined
          : data.messages.find((m) => m.id === draft.inReplyToMessageId);
      openComposer({
        mode,
        draftId,
        accountId: draft.accountId,
        replyTo,
        initial: {
          to: draft.to,
          cc: draft.cc,
          bcc: draft.bcc,
          subject: draft.subject,
          body: draft.bodyText,
          bodyHtml: draft.bodyHtml ?? undefined,
          attachments: draft.attachments,
        },
      });
    } catch (err) {
      useUi.getState().pushToast({
        kind: "error",
        message: t("thread:draftOpenFailed", { detail: errorMessage(err) }),
      });
    }
  };

  const deleteDraft = async (draftId: number) => {
    const ui = useUi.getState();
    try {
      await deleteDrafts([draftId]);
      if (ui.editingDraftId === draftId) ui.closeComposer();
      ui.pushToast({ kind: "info", message: t("thread:draftDeleted"), durationMs: 2500 });
    } catch (err) {
      ui.pushToast({
        kind: "error",
        message: t("compose:discardFailed", { detail: errorMessage(err) }),
      });
    }
  };
  // Expansion follows explicit toggles, the last message, and unread state -   // NOT the selection, so hovering to pick a reply target never expands or
  // collapses a message. Keyboard nav (N/P) expands its target via the effect
  // below ("expand next/previous").
  const isExpanded = (id: number, isRead: boolean) => {
    if (overrides[id] !== undefined) return overrides[id];
    if (id === lastId || id === initialUnread.current?.id) return true;
    return !isRead && (messages.length <= 5 || id === anchorId);
  };
  const replyToMessage = (message: typeof messages[number], mode: "reply" | "reply_all") => {
    if (sendingReply) return;
    selectMessage(message.id);
    if (docked && composer) {
      set({composer:{...composer,mode,replyTo:message,passive:false}});
      document.querySelector<HTMLElement>(".mm-dock-body")?.focus({preventScroll:true});
    }
    else if (!composer) openComposer({mode,replyTo:message,accountId:message.accountId});
  };

  return (
    <div className="co-fade-in flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Keyed by thread so switching conversations (auto-advance after
          archive/delete included) replaces the scroll container outright -
          a fresh node is born at scrollTop 0, independent of how the engine
          times scroll clamping while async iframe bodies grow in. */}
      <div key={threadId} ref={scrollerRef} className="min-w-0 flex-1 overflow-y-auto">
      <div className="mm-conversation mx-auto flex max-w-[920px] flex-col gap-4 px-6 pt-6 pb-3">
        <header className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <button
              className="mb-2 flex items-center gap-1.5 text-[12px] text-ink-faint hover:text-ink-muted"
              onClick={() => openThread(null)}
            >
              ← {t("thread:back")}
              <kbd className="co-kbd !text-[10px]">Esc</kbd>
            </button>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
              {messages.length <= 1 && identity && <MailboxBadge mailbox={identity} />}
              <span>{data.thread.accountEmail}</span>
              {selectedId!=null && messages.some(m=>m.id===selectedId&&!m.isDraft) &&
                <Nextcloud letter={messages.find(m=>m.id===selectedId)} />}
            </div>
            <h1 ref={titleRef} className="break-words text-[23px] leading-tight font-semibold tracking-tight text-ink">
              {data.thread.subject || t("thread:noSubject")}
              {data.thread.isStarred && <span className="ml-2 align-middle text-[16px] text-star">★</span>}
            </h1>
            <p className="mt-1 text-[12px] text-ink-faint">
              <button
                type="button"
                className="rounded-sm hover:text-ink-muted hover:underline"
                title={t("thread:jumpToLatest")}
                onClick={scrollToLatest}
              >
                {t("thread:messages", { count: messages.length })}
              </button>{" "}
              · {relativeTime(data.thread.lastMessageAt)}
              {unsubMsg && (
                <>
                  {" · "}
                  <button
                    type="button"
                    className="rounded-sm hover:text-ink-muted hover:underline"
                    title={t("thread:unsubscribeTitle")}
                    onClick={() => void unsubscribeFromMessage(unsubMsg)}
                  >
                    {t("thread:unsubscribe")}
                  </button>
                </>
              )}
              {data.thread.snoozedUntil && data.thread.snoozedUntil > Date.now() && (
                <span className="ml-2 text-accent">{t("thread:snoozedBadge")}</span>
              )}
            </p>
          </div>
          {position >= 0 && (
            <span className="mt-1 shrink-0 text-[11.5px] whitespace-nowrap text-ink-faint tabular-nums">
              {t("thread:positionOf", { pos: position + 1, total: visibleThreadIds.length })}
            </span>
          )}
        </header>

        {hasSummary && <AiThreadSummary key={threadId} threadId={threadId} onUseReply={useProposedReply} />}

        {messages.length > 1 && <nav className="mm-thread-tools" aria-label={t("thread:navigation")}>
          {identity && <MailboxBadge mailbox={identity} />}
          <div className="mm-reader-modes" role="group" aria-label={t("thread:chat.view")}>
            <button aria-pressed={chatView} onClick={()=>setChatView(true)}>{t("thread:chat.title")}</button>
            <button aria-pressed={!chatView} onClick={()=>setChatView(false)}>{t("thread:chat.letters")}</button>
          </div>
          {myReplies.length>0 && <button type="button" className="mm-my-replies"
            onClick={() => {
              const index = myReplies.findIndex(m => m.id === focusedMessageId);
              jumpTo(myReplies[index > 0 ? index-1 : myReplies.length-1].id);
            }} title={t("thread:chat.myHint")}>
            {t("thread:chat.myReplies", { total: myReplies.length })}
          </button>}
          <select aria-label={t("thread:jumpMessage")} value=""
            onChange={(event) => jumpTo(Number(event.target.value))}>
            <option disabled value="">{t("thread:jumpMessage")}</option>
            {messages.map((m, idx) => <option key={m.id} value={m.id}>{idx + 1} · {addressName(m.from)} · {longTime(m.date)}</option>)}
          </select>
          {!chat && <button type="button" onClick={() => {
            const expand = messages.some((m) => !isExpanded(m.id, m.isRead));
            setOverrides(Object.fromEntries(messages.map((m) => [m.id, expand])));
          }}>{messages.some((m) => !isExpanded(m.id, m.isRead)) ? t("thread:expandAll") : t("thread:collapseAll")}</button>}
          {chat && returnPoint?.thread===threadId && <button onClick={() => { jumpTo(returnPoint.id); setReturnPoint(null); }}>{t("thread:chat.backReply")}</button>}
          {titleOffscreen && <span className="mm-nav-subject" title={data.thread.subject}>{data.thread.subject}</span>}
          <details className="mm-roster"><summary>{t("thread:participants")} · {participants.size}</summary>
            <ul>{[...participants.values()].map((p) => <li key={p.email}><strong>{addressName(p)}</strong><small>{p.email}</small></li>)}</ul>
          </details>
        </nav>}
        <div className={chat ? "mm-chat-log" : "flex flex-col gap-2"}>
          {messages.map((m, idx) => (
            <div
              key={m.id}
              ref={(el) => {
                if (m.id === lastId) lastMsgRef.current = el;
                if (m.id === anchorId) anchorRef.current = el;
              }}
              id={`mm-message-${m.id}`}
              tabIndex={-1}
              className="mm-message-anchor"
            >
              {(idx === 0 || new Date(messages[idx - 1].date).toDateString() !== new Date(m.date).toDateString()) &&
                <div className="mm-day">{longDate(m.date)}</div>}
              {m.id === initialUnread.current?.id && <div className="mm-new-messages">
                {t("thread:newMessages")}
              </div>}
              {chat && !m.isDraft ? <ChatMessage message={m} content={contents.get(m.id)!}
                mailboxEmail={data.thread.accountEmail.toLowerCase()} mine={m.isOutgoing || m.from.email.toLowerCase() === data.thread.accountEmail.toLowerCase()}
                focused={focusedMessageId === m.id} parent={parents.get(m.id)}
                parentPreview={contents.get(parents.get(m.id)?.id ?? -1)?.text}
                jump={(id) => { setReturnPoint({thread:threadId,id:m.id}); jumpTo(id); }}
                reply={(!composer || docked) ? mode=>replyToMessage(m,mode) : undefined} replyLocked={sendingReply}
              /> : <MessageCard
                message={m}
                focused={selectedId === m.id}
                expanded={isExpanded(m.id, m.isRead)}
                onReply={!m.isDraft && (!composer || docked) ? mode=>replyToMessage(m,mode) : undefined} replyLocked={sendingReply}
                onEditDraft={m.isDraft ? () => void editDraft(m.id) : undefined}
                onDeleteDraft={m.isDraft ? () => void deleteDraft(m.id) : undefined}
                onToggle={() => {
                  selectMessage(m.id);
                  setOverrides((o) => ({ ...o, [m.id]: !isExpanded(m.id, m.isRead) }));
                }}
              />}
            </div>
          ))}
        </div>

        {inlineComposer && composer && !docked && (
          <InlineComposerAnchor>
            {chat && composer.replyTo && <div className="mm-compose-context">
              <button onClick={()=>jumpTo(composer.replyTo!.id)}>↩ {t("thread:chat.replyTo",{name:addressName(composer.replyTo.from)})}</button>
              <span>{contents.get(composer.replyTo.id)?.text.slice(0,120)}</span>
            </div>}
            <Composer
              key={`${composer.mode}-${composer.replyTo?.id ?? "new"}-${composer.draftId ?? 0}`}
              state={composer}
              inline
            />
          </InlineComposerAnchor>
        )}

      </div>
      </div>
      {docked && composer.replyTo && <section className="mm-reply-dock" aria-label={t("compose:replyMode")}>
        <div className="mm-reply-dock-inner">
            <Composer key={`chat-${threadId}-${composerSession}`} state={composer} inline
              chatReply={{excerpt:(contents.get(composer.replyTo.id) ?? chatContent(composer.replyTo)).text, jump:()=>jumpTo(composer.replyTo!.id)}}
              onSendingChange={setSendingReply}/>
        </div>
      </section>}
    </div>
  );
}

/** Scrolls the inline reply into view when it appears. */
function InlineComposerAnchor({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, []);
  return <div ref={ref}>{children}</div>;
}

/** A titled group inside the thread summary. */
function SummarySection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col">
      <SectionLabel>{title}</SectionLabel>
      {children}
    </section>
  );
}

/**
 * The structured AI thread read, a collapsible block at the top of the
 * conversation (opened with Cmd/Ctrl+J). Key points, the one next action, a
 * timeline, and a proposed reply the user can drop straight into the composer.
 */
function AiThreadSummary({
  threadId,
  onUseReply,
}: {
  threadId: number;
  onUseReply: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const entry = useUi((s) => s.aiSummaries[threadId]);
  const set = useUi((s) => s.set);
  const [collapsed, setCollapsed] = useState(false);
  if (!entry) return null;

  const dismiss = () => {
    const cur = { ...useUi.getState().aiSummaries };
    delete cur[threadId];
    set({ aiSummaries: cur });
  };

  const s = entry.summary;
  const suggestedEvent = s?.calendarSuggestion ?? null;
  const eventPrefill = suggestedEvent ? calendarPrefill(suggestedEvent) : null;

  const toggleLabel = collapsed ? t("thread:aiSummary.expand") : t("thread:aiSummary.collapse");

  return (
    <div data-testid="ai-summary" className="co-fade-in">
      <AiSurface as="section" className="overflow-hidden">
        <div className="flex items-center gap-1 py-1.5 pr-1.5 pl-3.5">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 py-0.5 text-left"
            onClick={() => setCollapsed((c) => !c)}
            aria-expanded={!collapsed}
            title={t("thread:aiSummary.shortcutHint", { kbd: `${MOD_LABEL}J` })}
          >
            <AiBadge label={t("thread:aiSummary.title")} className="text-sm" />
            {entry.pending && <Spinner className="co-ai-icon" />}
          </button>
          <IconButton
            icon={collapsed ? "chevronDown" : "chevronUp"}
            label={toggleLabel}
            size="xs"
            onClick={() => setCollapsed((c) => !c)}
          />
          <IconButton icon="close" label={t("thread:aiSummary.dismiss")} size="xs" onClick={dismiss} />
        </div>

        {collapsed ? null : entry.pending && !s ? (
          <div className="px-3.5 pt-1 pb-3.5 text-base text-ink-faint italic">{t("thread:aiSummary.pending")}</div>
        ) : !s ? (
          <div className="px-3.5 pt-1 pb-3.5 text-base text-ink-faint">{t("thread:aiSummary.empty")}</div>
        ) : (
        <div className="flex flex-col gap-4 px-3.5 pt-1 pb-3.5">
          {s.keyPoints.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {s.keyPoints.map((p, i) => (
                <li key={i} className="flex gap-2 text-base leading-snug text-ink">
                  <span className="mt-[0.5em] size-1 shrink-0 rounded-full bg-ink-faint" />
                  <span>{p}</span>
                </li>
              ))}
            </ul>
          )}

          {s.nextAction && (
            <SummarySection title={t("thread:aiSummary.nextAction")}>
              <p className="co-ai-fill rounded-control px-3 py-2 text-sm leading-snug text-ink">{s.nextAction}</p>
            </SummarySection>
          )}

          {s.timeline.length > 0 && (
            <SummarySection title={t("thread:aiSummary.timeline")}>
              <ol className="flex flex-col gap-2.5">
                {s.timeline.map((e, i) => (
                  <li key={i} className="relative flex gap-2.5 pl-1">
                    <span className="mt-1 flex flex-col items-center">
                      <span className="size-1.5 shrink-0 rounded-full bg-accent" />
                      {i < s.timeline.length - 1 && <span className="mt-1 w-px flex-1 bg-hairline" />}
                    </span>
                    <p className="text-sm leading-snug text-ink-muted">
                      <span className="font-medium text-ink">{e.actor}</span> {e.event}
                    </p>
                  </li>
                ))}
              </ol>
            </SummarySection>
          )}

          {suggestedEvent && eventPrefill && (
            <SummarySection title={t("thread:aiSummary.calendarSuggestion")}>
              <div className="rounded-control border border-hairline bg-bg0 px-3 py-2.5">
                <p className="text-sm font-medium text-ink">{suggestedEvent.title}</p>
                <p className="mt-1 text-xs leading-snug text-ink-muted">
                  {new Date(eventPrefill.startsAt).toLocaleString(i18n.language, {
                    dateStyle: "medium",
                    ...(suggestedEvent.allDay ? {} : { timeStyle: "short" as const }),
                  })}
                </p>
                {suggestedEvent.location && (
                  <p className="mt-0.5 text-xs text-ink-faint">{suggestedEvent.location}</p>
                )}
                <Button
                  size="sm"
                  icon="plus"
                  className="mt-2"
                  onClick={() => set({ eventCreate: { prefill: eventPrefill } })}
                >
                  {t("thread:aiSummary.createEvent")}
                </Button>
              </div>
            </SummarySection>
          )}

          {s.proposedReply && (
            <SummarySection title={t("thread:aiSummary.proposedReply")}>
              <p className="rounded-control border border-hairline bg-bg0 px-3 py-2 text-sm leading-relaxed whitespace-pre-wrap text-ink-muted">
                {s.proposedReply}
              </p>
              <Button
                variant="primary"
                size="sm"
                className="mt-2 self-start"
                onClick={() => onUseReply(s.proposedReply!)}
              >
                {t("thread:aiSummary.useReply")}
              </Button>
            </SummarySection>
          )}
        </div>
        )}
      </AiSurface>
    </div>
  );
}
