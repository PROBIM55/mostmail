//! Recover original recipients and reply links when an IMAP envelope was sparse.
use crate::{Core, error::Result, mime};
use std::io::{BufRead, BufReader, Read};

fn cached_headers(path: &str) -> Option<mime::ParsedHeaders> {
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file.take(256 * 1024));
    let mut bytes = Vec::new();
    loop {
        let start = bytes.len();
        if reader.read_until(b'\n', &mut bytes).ok()? == 0 {
            return None;
        }
        if matches!(&bytes[start..], b"\r\n" | b"\n") {
            return mime::parse_header_block(&bytes).ok();
        }
    }
}

impl Core {
    pub(crate) async fn recover_conversation_headers(&self, thread_id: i64) -> Result<()> {
        let paths: Vec<(i64, String)> = self.db.read(move |db| {
            let mut query = db.prepare("SELECT id, raw_path FROM visible_messages WHERE thread_id=?1 AND raw_path IS NOT NULL AND chat_headers_cached=0 AND is_draft=0")?;
            Ok(query.query_map([thread_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
        }).await?;
        if paths.is_empty() {
            return Ok(());
        }
        let headers = tokio::task::spawn_blocking(move || {
            paths
                .into_iter()
                .filter_map(|(id, path)| Some((id, cached_headers(&path)?)))
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|e| crate::error::CoreError::Other(e.to_string()))?;
        self.db
            .write(move |db| {
                let tx = db.transaction()?;
                for (id, h) in headers {
                    tx.execute(
                        "UPDATE messages SET
                    reply_parent_mid=COALESCE(?2,reply_parent_mid),
                    to_json=CASE WHEN ?3='[]' THEN to_json ELSE ?3 END,
                    cc_json=CASE WHEN ?4='[]' THEN cc_json ELSE ?4 END,
                    chat_headers_cached=1 WHERE id=?1 AND chat_headers_cached=0",
                        rusqlite::params![
                            id,
                            h.reply_parent_mid,
                            serde_json::to_string(&h.to)?,
                            serde_json::to_string(&h.cc)?
                        ],
                    )?;
                }
                tx.commit()?;
                Ok(())
            })
            .await
    }
}
