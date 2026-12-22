import { describe, expect, it } from "vitest";
import type { MessageDetail } from "../ipc/types";
import { chatContent, chatHtml, replyParents } from "./chat";

const message = (id: number, extras: Partial<MessageDetail> = {}) =>
  ({id,accountId:1,internetMessageId:String(id),snippet:"",...extras}) as MessageDetail;

describe("chat view", () => {
  it("does not let a blank HTML part hide plain text",()=>{
    expect(chatHtml("<p> &nbsp;<br></p>").body).toBe("");
  });
  it("keeps layout, embedded screenshots, links and manually quoted content", () => {
    const table = '<table><tr><td colspan="2">Смета</td></tr></table>';
    const body=table + '<img src="cid:test"><blockquote>old</blockquote>';
    expect(chatHtml(body)).toEqual({body,history:false});
    expect(chatHtml(body,message(1,{textBody:"edited"})).body).toBe(body);
    expect(chatHtml(body,message(1,{textBody:"old"})).body).toContain("cid:test");
    const forwarded='<b>Итог</b><blockquote>old<img src="cid:image"></blockquote>';
    expect(chatHtml(forwarded,message(1,{textBody:"old"})).body).toBe(forwarded);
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
  it("folds only a verified quote preserving signatures and any additions", () => {
    const textBody="Согласовано.\r\n\r\nС уважением,\r\nОтдел\r\n___\r\nОт: Ирина\r\nОтправлено: 18 ноября\r\nКому: всем\r\nстарый текст";
    const parent=message(2,{textBody:"старый текст"});
    expect(chatContent(message(1,{textBody})).text).toContain("старый текст");
    expect(chatContent(message(1,{textBody}),parent)).toMatchObject({text:"Согласовано.\n\nС уважением,\nОтдел",history:true});
    expect(chatContent(message(1,{textBody:textBody+"\nPS: Другая сумма"}),parent).text).toContain("Другая сумма");
    expect(chatContent(message(1,{textBody:"Текст\n> старый текст"}),parent)).toMatchObject({text:"Текст",history:true});
    expect(chatContent(message(1,{textBody:"Текст\n> 35 кг"}),parent).text).toContain("35 кг");
  });
  it("preserves authored inline answers and a lone header-like sentence", () => {
    expect(chatContent(message(1,{textBody:"От: 10 до 20\n> Вопрос\nМой ответ"})).text).toContain("Мой ответ");
  });
  it("keeps CID placeholders for replacement in place", () => {
    expect(chatContent(message(1,{textBody:"См. схему\n[cid:diagram@local]"}))).toMatchObject({text:"См. схему\n[cid:diagram@local]",embeddedImages:true});
  });
});
