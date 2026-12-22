import { describe, expect, it } from "vitest";
import type { MessageDetail } from "../ipc/types";
import { chatContent, chatHtmlFragment, replyParents } from "./chat";

const message = (id: number, extras: Partial<MessageDetail> = {}) =>
  ({id,accountId:1,internetMessageId:String(id),snippet:"",...extras}) as MessageDetail;

describe("chat view", () => {
  it("shows only the new formatted reply and defers inline images", () => {
    const table = '<table><tr><td colspan="2">Смета</td></tr></table>';
    expect(chatHtmlFragment(table + '<img src="cid:test"><blockquote>old</blockquote>', true)).toBe(table);
    expect(chatHtmlFragment(table, false)).toBe(table);
    expect(chatHtmlFragment("<p>Текст</p><blockquote>" + table + "</blockquote>", true)).toBe("");
    expect(chatHtmlFragment('<table role="presentation"><tr><td>Layout</td></tr></table>', false)).toBe("");
    expect(chatHtmlFragment("<b>Итог</b>", true)).toBe("<b>Итог</b>");
  });
  it("links both branches to their explicit parent, even when another reply is closer", () => {
    const messages = [message(1),message(2,{replyParentMid:"1"}),message(3,{replyParentMid:"1"}),message(4,{replyParentMid:"unavailable"})];
    expect([...replyParents(messages)].map(([child,parent])=>[child,parent.id])).toEqual([[2,1],[3,1]]);
  });
  it("does not pick ambiguous or cross-account parents", () => {
    expect(replyParents([message(1),message(2,{internetMessageId:"1"}),message(3,{replyParentMid:"1"})]).size).toBe(0);
    expect(replyParents([message(1),message(2,{accountId:2,replyParentMid:"1"})]).size).toBe(0);
  });
  it("keeps the draft attached to its selected message", () => {
    expect(replyParents([message(1),message(2,{draftParentId:1})]).get(2)?.id).toBe(1);
  });
  it("renders literal escapes and malformed entities from HTML mail", () => {
    expect(chatContent(message(1,{htmlBody:"<p>&amp;#x110000; &#x110000;</p>"})).text).toBe("&#x110000; \uFFFD");
  });
  it("removes a complete Russian Outlook trail and signature from the chat only", () => {
    const textBody="Согласовано.\r\n\r\nС уважением,\r\nОтдел\r\n___\r\nОт: Ирина\r\nОтправлено: 18 ноября\r\nКому: всем\r\nстарый текст";
    expect(chatContent(message(1,{textBody}))).toEqual({text:"Согласовано.",history:true,hasBody:true,embeddedImages:false});
  });
  it("preserves authored inline answers and a lone header-like sentence", () => {
    expect(chatContent(message(1,{textBody:"От: 10 до 20\n> Вопрос\nМой ответ"})).text).toContain("Мой ответ");
  });
  it("opens embedded screenshots through the original and hides CID placeholders", () => {
    expect(chatContent(message(1,{textBody:"См. схему\n[cid:diagram@local]"}))).toMatchObject({text:"См. схему",embeddedImages:true});
  });
});
