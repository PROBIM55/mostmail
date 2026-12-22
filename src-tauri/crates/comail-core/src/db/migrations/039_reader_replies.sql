-- In-Reply-To often arrives with the body, after threads were assigned.
-- Keep the original mailbox actions intact and index the reverse lookup.
CREATE INDEX IF NOT EXISTS idx_messages_reply_parent
    ON messages(account_id, reply_parent_mid) WHERE reply_parent_mid IS NOT NULL;
