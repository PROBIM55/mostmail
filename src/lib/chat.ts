import type { MessageDetail } from "../ipc/types";
import { splitQuotedHtml, splitQuotedTail } from "./quotes";
import { htmlToText } from "./richtext";

// Require the second header on another line. A sentence that happens to start
// with "From:" is not enough evidence to hide the rest of a message.
const envelope = /^(?:от|от кого|from)\s*:[^\n]*\n(?:[^\n]*\n){0,4}\s*(?:отправлено|кому|дата|тема|sent|to|date|subject)\s*:/im;
const signoff = /^(?:--[ \t]*|с уважением[,!.]?|best regards[,!.]?|kind regards[,!.]?)\s*$/im;

export function chatContent(message: MessageDetail) {
  const html = message.htmlBody || "";
  const text = message.textBody?.trim() || (html && htmlToText(splitQuotedHtml(html)[0])) || message.snippet;
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
  let [fresh, tail] = splitQuotedTail(normalized);
  const header = envelope.exec(fresh);
  if (header) {
    fresh = fresh.slice(0, header.index).replace(/(?:^|\n)\s*[-_]{4,}\s*$/, "");
    tail = normalized.slice(header.index);
  }
  // Signature and quoted content remain accessible in the original email.
  const signature = signoff.exec(fresh);
  if (signature && signature.index > 0) fresh = fresh.slice(0, signature.index);
  const embeddedImages = /\[cid:[^\]\s]+\]/i.test(fresh);
  if (embeddedImages) fresh = fresh.replace(/\[cid:[^\]\s]+\]/gi, "");
  fresh = fresh.trim().replace(/\n(?:[ \t]*\n){2,}/g, "\n\n");
  return { text: fresh, history: Boolean(tail), embeddedImages, hasBody: Boolean(html || message.textBody || message.htmlDeferred) };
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
