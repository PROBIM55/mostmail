import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Address, MessageDetail } from "../../ipc/types";
import { addressName, formatSize, longTime, shortTime } from "../../lib/format";
import { chatHtml, chatContent } from "../../lib/chat";
import { plainWithImages, raster } from "../../lib/embeddedImages";
import { useReaderBody, useChatHtml } from "../../queries/hooks";
import { useUi } from "../../stores/ui";
import { Avatar } from "../inbox/Avatar";
import { Icon } from "../ui/Icon";
import { HtmlBody, MessageCard } from "./MessageCard";
import { useNearViewport } from "./useNearViewport";

type ChatContent = ReturnType<typeof chatContent>;
export function ChatMessage({ message, content: initialContent, parent, parentPreview, mine, mailboxEmail, focused, jump, reply, replyLocked }: {
  message: MessageDetail; content: ChatContent; parent?: MessageDetail; parentPreview?: string;
  mine: boolean; mailboxEmail: string; focused: boolean; jump: (id: number) => void;
  reply?: (mode: "reply" | "reply_all") => void;
  replyLocked?: boolean;
}) {
  const { t } = useTranslation();
  const [original, setOriginal] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [addressesOpen, setAddressesOpen] = useState(false);
  const missing = message.bodyState === "none" || message.bodyState === "fetching";
  const { ref, near } = useNearViewport(missing || !!message.htmlDeferred);
  const pendingBody = useReaderBody(message, (near || focused) && missing);
  const fresh = missing && pendingBody.data?.bodyState === "cached" ? pendingBody.data : undefined;
  const m = fresh ?? message;
  const content = useMemo(() => fresh ? chatContent(fresh,parent) : initialContent, [fresh, initialContent, parent]);
  const pending = missing && !fresh;
  const cached = useChatHtml(m, near && !pending && !!m.htmlDeferred);
  const html = m.htmlBody ?? cached.data;
  const fragment = useMemo(() => chatHtml(html, parent), [html,parent]);
  const text = showHistory && content.history ? m.textBody ?? content.text : content.text;
  const rich = (showHistory ? html : fragment.body) || plainWithImages(text,m.attachments);
  const history = html ? fragment.history : content.history;
  const images = m.attachments.filter(a=>a.isInline && raster.test(a.mimeType??""));
  const files = m.attachments.filter(a => !a.isInline);
  const name = (addr: Address) => addr.email.toLowerCase() === mailboxEmail ? t("thread:chat.me") : addressName(addr);
  return <article className={'mm-chat-line ' + (mine ? 'mm-mine' : 'mm-theirs')} data-chat-id={m.id}
    aria-label={name(m.from)} data-selected={focused || undefined}>
    {!mine && <Avatar address={m.from} size={30} />}
    <div className={rich ? "mm-chat-bubble mm-chat-formatted" : "mm-chat-bubble"} ref={ref}>
      <header className="mm-chat-meta">
        <strong title={m.from.email}>{mine ? t("thread:chat.me") : addressName(m.from)}</strong>
        {message.sourceThreadId != null && <span className="text-xs text-ink-muted" title={t("thread:chat.linkedHint")}>
          {t("thread:chat.linked")}
        </span>}
        <time dateTime={new Date(m.date).toISOString()} title={longTime(m.date)}>
          {shortTime(m.date)}
        </time>
      </header>
      <details className="mm-chat-addresses" onToggle={(event) => setAddressesOpen(event.currentTarget.open)}>
        <summary>
          {m.to.length ? t("thread:msgTo") + " · " + m.to.slice(0,2).map(name).join(", ") + (m.to.length > 2 ? " +" + (m.to.length - 2) : "") : t("thread:chat.addresses")}
          {m.cc.length > 0 && <span> · {t("thread:msgCc")} {m.cc.length}</span>}
        </summary>
        {addressesOpen && <dl>{([[t("thread:details.from"),[m.from]],[t("thread:msgTo"),m.to],[t("thread:msgCc"),m.cc]] as [string, Address[]][]).filter(([,list])=>list.length).map(([label,list])=>
          <div key={label}><dt>{label}</dt><dd>{list.map(a=><span key={a.email}>{addressName(a)} &lt;{a.email}&gt;</span>)}</dd></div>)}</dl>}
      </details>
      {parent ? <button className="mm-parent" onClick={()=>jump(parent.id)} title={t("thread:chat.goParent")}>
        <strong>↩ {t("thread:chat.replyTo", {name:name(parent.from)})}</strong>
        <span>{parentPreview || t("thread:chat.original")}</span>
      </button> : (m.replyParentMid || m.draftParentId) && <div className="mm-parent-missing">↩ {t("thread:chat.missing")}</div>}
      {rich ? <div className="mm-rich-fragment"><HtmlBody html={rich} messageId={m.id} files={m.attachments} complete /></div> :
        <div className="mm-chat-text">{text || (pending ? t("thread:loadingMessage") : content.hasBody ? t("thread:chat.rich") : "")}</div>}
      {history && <button className="mm-read-more" aria-expanded={showHistory} onClick={()=>setShowHistory(v=>!v)}>
        {t(showHistory ? "thread:chat.foldCopy" : "thread:chat.showCopy")}</button>}
      {images.length>0 && <button className="mm-chat-media" onClick={()=>useUi.getState().set({
        attachmentPreview:{items:images,index:0,from:m.from,date:m.date,subject:m.subject}})}>
        <Icon name="paperclip" size={13}/>{t("thread:chat.allImages",{total:images.length})}</button>}
      {files.length > 0 && <div className="mm-chat-files">{files.map((file,index)=>
        <button key={file.id} onClick={()=>useUi.getState().set({attachmentPreview:{items:files,index,from:m.from,date:m.date,subject:m.subject}})}>
          <Icon name="paperclip" size={13}/>{file.filename || t("thread:attachment.fallbackName")}
          {!!file.size && <span className="text-ink-muted">{formatSize(file.size)}</span>}
        </button>)}</div>}
      <footer className="mm-chat-actions">
        {reply && <button disabled={replyLocked} onClick={()=>reply("reply")}>↩ {t("compose:modeTitles.reply")}</button>}
        {reply && <button disabled={replyLocked} onClick={()=>reply("reply_all")}>{t("compose:modeTitles.reply_all")}</button>}
        <button className="mm-open-original" aria-expanded={original} onClick={()=>setOriginal(!original)}>{t(original ? "thread:chat.closeOriginal" : "thread:chat.original")}</button>
      </footer>
      {original && <MessageCard message={m} expanded focused={false} onToggle={()=>setOriginal(false)} />}
    </div>
  </article>;
}
