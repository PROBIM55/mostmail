import type { MessageDetail } from "../ipc/types";
import { splitQuotedHtml, splitQuotedTail } from "./quotes";
import { htmlToText } from "./richtext";

// A heading, signature or blockquote is not proof of a quote. Only collapse
// an exact copy of the explicit parent's text, never an edited inline reply.
const normalizeQuote = (value: string) => value.normalize("NFC")
  .replace(/^[ \t]*>+[ \t]?/gm, "").replace(/\s+/g," ").trim();
const envelope = /^(?:от|от кого|from)\s*:[^\n]*\n(?:[ \t]*(?:отправлено|кому|копия|дата|тема|sent|to|cc|date|subject)\s*:[^\n]*\n){2,5}/im;
function repeated(tail: string, parent?: MessageDetail) {
  const expected = normalizeQuote(parent?.textBody ?? "");
  if (!expected) return false;
  const text = tail.trim().replace(/^(?:[-_]{3,}[ \t]*\n)?(?:On [^\n]+ wrote:|[^\n]{1,180} написал(?:а)?[:：])\s*\n/i, "");
  if (normalizeQuote(text) === expected) return true;
  const header = envelope.exec(text);
  return !!header && !text.slice(0,header.index).replace(/[-_\s]/g, "") &&
    normalizeQuote(text.slice(header.index + header[0].length)) === expected;
}

export function chatHtml(html: string | null | undefined, parent?: MessageDetail) {
  if (!html || !/<img\b/i.test(html) && !html.replace(/<[^>]*>/g,"").replace(/&nbsp;|&#160;|\s|\u200b/g,"")) return { body:"", history:false };
  if (parent?.textBody && html.length <= 1_500_000) {
    const [part, tail] = splitQuotedHtml(html);
    if (tail && !/<(?:img|table|a|video|audio)\b/i.test(tail) && repeated(htmlToText(tail),parent)) {
      return { body:part, history:true };
    }
  }
  return { body:html, history:false };
}

export function chatContent(message: MessageDetail, parent?: MessageDetail) {
  const html = message.htmlBody || "";
  const text = message.textBody?.trim() || (html && htmlToText(html)) || message.snippet;
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  let fresh = normalized;
  if (parent?.textBody) {
    const [lead, tail] = splitQuotedTail(normalized);
    const header = envelope.exec(normalized);
    if (tail && lead.trim() && repeated(tail,parent)) fresh = lead;
    else if (header && normalized.slice(0,header.index).trim() && repeated(normalized.slice(header.index),parent))
      fresh = normalized.slice(0,header.index).replace(/(?:^|\n)\s*[-_]{3,}\s*$/, "").trimEnd() || normalized;
  }
  const embeddedImages = /\[cid:[^\]\s]+\]/i.test(fresh) || /<img\b/i.test(html);
  return { text: fresh, history: fresh !== normalized, embeddedImages, hasBody: Boolean(html || message.textBody || message.htmlDeferred) };
}

export function replyParents(messages: MessageDetail[]) {
  const byId = new Map(messages.map(m => [m.id, m]));
  const byHeader = new Map<string, MessageDetail | null>();
  for (const m of messages) {
    if (m.internetMessageId) byHeader.set(m.internetMessageId, byHeader.has(m.internetMessageId) ? null : m);
  }
  const parents = new Map<number, MessageDetail>();
  for (const m of messages) {
    const parent = m.draftParentId ? byId.get(m.draftParentId) : m.replyParentMid && byHeader.get(m.replyParentMid);
    if (parent && parent !== m && parent.accountId === m.accountId) parents.set(m.id, parent);
  }
  return parents;
}
