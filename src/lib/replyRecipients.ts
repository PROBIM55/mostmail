import type { Address, MessageDetail } from "../ipc/types";

export function replyRecipients(message: MessageDetail, mode: "reply" | "reply_all", self: ReadonlySet<string>) {
  const primary = message.isOutgoing ? message.to : [message.from];
  const seen = new Set<string>(mode === "reply_all" ? self : []);
  function unique(addresses: Address[]) {
    return addresses.filter(address => {
      const email = address.email.trim().toLowerCase();
      if (!email || seen.has(email)) return false;
      seen.add(email);
      return true;
    });
  }
  const to = unique(mode === "reply" ? primary : [...primary, ...message.to]);
  const cc = mode === "reply_all" ? unique(message.cc) : [];
  if (to.length === 0 && cc.length) to.push(cc.shift()!);
  if (!to.length && !cc.length && primary.length) return {to: primary, cc};
  return {to, cc};
}
