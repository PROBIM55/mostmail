ALTER TABLE messages ADD COLUMN reply_parent_mid TEXT;
ALTER TABLE messages ADD COLUMN chat_headers_cached INTEGER NOT NULL DEFAULT 0;
