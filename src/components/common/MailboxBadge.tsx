import type { CSSProperties } from "react";

export type MailboxIdentity = { name: string; color: string; email: string };

export function MailboxBadge({ mailbox }: { mailbox: MailboxIdentity }) {
  return (
    <span className="mm-mailbox" style={{ "--mailbox-color": mailbox.color } as CSSProperties}
      title={mailbox.email}>
      <span>{mailbox.name}</span>
    </span>
  );
}
