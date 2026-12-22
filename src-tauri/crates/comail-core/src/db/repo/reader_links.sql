-- An expanded conversation is a read-only projection. No change to thread IDs,
-- draft ownership, marks, archive or delete targets. Walk explicit In-Reply-To
-- edges in both directions. Never infer a link from a shared subject/sender.
WITH RECURSIVE
eligible(id, account_id, message_id, reply_parent_mid, thread_id) AS NOT MATERIALIZED (
    SELECT m.id, m.account_id, m.message_id, m.reply_parent_mid, m.thread_id
    FROM visible_messages m
    JOIN folders f ON f.id=m.folder_id AND f.account_id=m.account_id
    WHERE m.is_draft=0 AND m.thread_id IS NOT NULL
      AND coalesce(f.role,'') NOT IN ('trash','spam','junk','drafts')
),
linked(id) AS (
    SELECT id FROM eligible WHERE thread_id=?1
    UNION
    SELECT p.id FROM linked l JOIN eligible c ON c.id=l.id
    JOIN eligible p ON p.account_id=c.account_id AND p.message_id=c.reply_parent_mid
    WHERE c.reply_parent_mid <> '' AND p.id<>c.id
      AND NOT EXISTS (SELECT 1 FROM eligible other WHERE other.account_id=p.account_id
          AND other.message_id=p.message_id AND other.id<>p.id)
    UNION
    SELECT c.id FROM linked l JOIN eligible p ON p.id=l.id
    JOIN eligible c ON c.account_id=p.account_id AND c.reply_parent_mid=p.message_id
    WHERE p.message_id <> '' AND p.id<>c.id
      AND NOT EXISTS (SELECT 1 FROM eligible other WHERE other.account_id=p.account_id
          AND other.message_id=p.message_id AND other.id<>p.id)
)
SELECT id FROM linked
UNION SELECT id FROM visible_messages WHERE thread_id=?1
