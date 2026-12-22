//! The local Exchange adapter can return text and file descriptors without
//! fetching a single attachment. One paced background lane per mailbox leaves
//! two independent slots for the messages the user actually opens.
use super::*;
use futures::stream::{FuturesUnordered, StreamExt};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

fn enqueue(pending: &mut Vec<i64>, active: &HashSet<i64>, id: i64) {
    if !active.contains(&id) {
        pending.retain(|&previous| previous != id);
        pending.push(id);
    }
}

pub(super) async fn exchange_reader(
    ctx: SyncCtx,
    config: AccountConfig,
    mut rx: mpsc::UnboundedReceiver<i64>,
) {
    let mut running = FuturesUnordered::new();
    let mut active = HashSet::new();
    let mut pending = Vec::new();
    let (ctx, config) = (&ctx, &config);
    loop {
        while let Ok(id) = rx.try_recv() {
            enqueue(&mut pending, &active, id);
        }
        while running.len() < 2 {
            let Some(id) = pending.pop() else { break };
            active.insert(id);
            running.push(async move {
                if let Err(error)=fetch_exchange_body(ctx,config,id).await{
                    tracing::warn!(account_id=config.id, message_id=id,%error,"Exchange body unavailable");
                    record_content_failure(ctx,id,&error).await;
                    reset_bodies_none(ctx,std::iter::once(id)).await;
                }
                id
            });
        }
        tokio::select! {
            value=rx.recv()=>match value{
                Some(id)=>enqueue(&mut pending,&active,id),
                None=>break,
            },
            Some(id)=running.next(), if !running.is_empty()=>{active.remove(&id);}
        }
    }
}

/// Return the next few messages from one folder. Re-evaluate after every
/// small batch so a new inbox delivery can overtake a historical backfill.
fn candidates(
    db: &rusqlite::Connection,
    account: i64,
) -> Result<Option<(Folder, Vec<(i64, u32)>)>> {
    let mut stmt = db.prepare_cached(
        "SELECT m.id,m.uid,m.folder_id FROM visible_messages m
         JOIN folders f ON f.id=m.folder_id AND f.account_id=m.account_id
         WHERE m.account_id=?1 AND m.is_draft=0 AND m.body_state='none'
           AND m.uid BETWEEN 1 AND 4294967295 AND f.uidvalidity IS NOT NULL
           AND coalesce(f.role,'') NOT IN ('trash','spam','junk','drafts','all')
           AND NOT EXISTS(SELECT 1 FROM sync_failures sf WHERE sf.stage='content'
             AND sf.message_id=m.id AND sf.next_retry_at>?2)
         ORDER BY CASE WHEN f.role IN ('inbox','sent') THEN 0 ELSE 1 END,
                  m.date DESC,m.id DESC LIMIT 16",
    )?;
    let mut rows = stmt.query_map(rusqlite::params![account, now_ms()], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, u32>(1)?,
            r.get::<_, i64>(2)?,
        ))
    })?;
    let Some((id, uid, fid)) = rows.next().transpose()? else {
        return Ok(None);
    };
    let Some(folder) = repo::folders::get(db, fid)? else {
        return Ok(None);
    };
    let mut items = vec![(id, uid)];
    for row in rows {
        let (id, uid, f) = row?;
        if f == fid {
            items.push((id, uid));
        }
        if items.len() == 5 {
            break;
        }
    }
    Ok(Some((folder, items)))
}

pub(super) async fn warm_exchange(
    ctx: SyncCtx,
    config: AccountConfig,
    mut rx: mpsc::UnboundedReceiver<()>,
) {
    let account = config.id;
    let mut wait = Duration::from_secs(5);
    loop {
        if matches!(tokio::time::timeout(wait, rx.recv()).await, Ok(None)) {
            return;
        }
        while rx.try_recv().is_ok() {}
        wait = Duration::from_secs(CYCLE_SECS);
        let batch = ctx.db.read(move |db| candidates(db, account)).await;
        let (folder, items) = match batch {
            Ok(Some(v)) => v,
            Ok(None) => continue,
            Err(error) => {
                tracing::warn!(account,%error,"Exchange prefetch query");
                continue;
            }
        };
        let Some(validity) = folder.uidvalidity else {
            continue;
        };
        let mut decoded = Vec::new();
        let mut failed = false;
        let mut bytes = 0;
        for (id, uid) in items {
            if rx.is_closed() {
                return;
            }
            let fid = folder.id;
            if !ctx
                .db
                .read(move |db| {
                    Ok(current_body_row(db, id)?
                        .is_some_and(|v| is_current_background_row(&v, fid, i64::from(uid))))
                })
                .await
                .unwrap_or(false)
            {
                continue;
            }
            // Only /body. Never ask for raw MIME, CID images or attachment data.
            match crate::exchange::body(&config, &folder, uid).await {
                Ok(body) => {
                    bytes += body.body.len();
                    if let Ok(item) = tokio::task::spawn_blocking(move || {
                        decode_exchange_body(body, id, uid, validity)
                    })
                    .await
                    {
                        decoded.push(item)
                    }
                }
                Err(error) => {
                    let _ = record_content_failures_for_location(
                        &ctx,
                        vec![(id, error.to_string())],
                        Some((fid, HashMap::from([(id, i64::from(uid))]))),
                    )
                    .await;
                    failed = true;
                    break;
                }
            }
            if bytes >= MAX_SELECTIVE_BATCH_BYTES as usize {
                break;
            }
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
        if !decoded.is_empty()
            && let Err(error) = persist_selective_batch(
                &ctx,
                account,
                SelectivePersistGuard::Background {
                    folder_id: folder.id,
                },
                decoded,
            )
            .await
        {
            tracing::warn!(account,%error,"Exchange body cache");
            failed = true;
        }
        if failed {
            // Do not hammer a disconnected Exchange server on every sync nudge.
            tokio::time::sleep(Duration::from_secs(15)).await;
        }
        wait = Duration::from_millis(500);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recent_clicks_overtake_old_requests_and_coalesce() {
        let mut q = vec![];
        for id in [3, 4, 5, 3, 6] {
            enqueue(&mut q, &HashSet::from([6]), id)
        }
        assert_eq!(q, vec![4, 5, 3]);
    }
    #[test]
    fn warm_only_missing_text_for_this_account() {
        let db = crate::db::testutil::conn();
        crate::db::testutil::seed_account(&db);
        db.execute("UPDATE folders SET uidvalidity=12 WHERE id=1", [])
            .unwrap();
        let id = crate::db::testutil::seed_message(&db, "example@example.test", "test", false).1;
        assert!(candidates(&db, 99).unwrap().is_none());
        assert_eq!(candidates(&db, 1).unwrap().unwrap().1[0].0, id);
        repo::messages::set_body_state(&db, id, "fetching").unwrap();
        assert!(candidates(&db, 1).unwrap().is_none());
        repo::messages::set_body_state(&db, id, "none").unwrap();
        db.execute("UPDATE folders SET role='trash' WHERE id=1", [])
            .unwrap();
        assert!(candidates(&db, 1).unwrap().is_none());
    }
}
