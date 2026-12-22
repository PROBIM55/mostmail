//! Read the body and descriptors over the existing pinned TLS bridge.
//! An attachment is a separate authenticated request, never an IMAP fallback.
use crate::accounts::credentials::{self, Slot};
use crate::db::{Db, repo, repo::folders::Folder};
use crate::error::{CoreError, Result};
use crate::mime::PlannedAttachment;
use crate::models::AccountConfig;
use std::time::Duration;

#[derive(serde::Deserialize)]
pub(crate) struct Body {
    pub body: String,
    pub html: bool,
    pub parent: Option<String>,
    pub attachments: Vec<PlannedAttachment>,
}

async fn request(
    account: &AccountConfig,
    folder: &Folder,
    uid: i64,
    section: Option<&str>,
) -> Result<Vec<u8>> {
    if !account.is_most_bridge() || folder.account_id != account.id || folder.uidvalidity.is_none()
    {
        return Err(CoreError::NotFound("Exchange mailbox location".into()));
    }
    let (url, timeout, limit) = if section.is_some() {
        ("https://127.0.0.1:27994/attachment", 540, 128 * 1024 * 1024)
    } else {
        ("https://127.0.0.1:27994/body", 48, 32 * 1024 * 1024)
    };
    let failed = |_: reqwest::Error| CoreError::Network("Exchange content unavailable".into());
    let der = crate::imap::bridge_ca()?;
    let password = credentials::load_async(account.id, Slot::Password).await?;
    // Pool loopback connections, not passwords. A renewed CA replaces the
    // entire pool; no certificate from the previous profile remains trusted.
    static POOL: std::sync::Mutex<Option<(Vec<u8>, reqwest::Client)>> = std::sync::Mutex::new(None);
    let client = {
        let mut pool = POOL.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((_, client)) = pool.as_ref().filter(|(key, _)| *key == der) {
            client.clone()
        } else {
            let ca = reqwest::Certificate::from_der(&der).map_err(failed)?;
            let client = reqwest::Client::builder()
                .tls_built_in_root_certs(false)
                .add_root_certificate(ca)
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(failed)?;
            *pool = Some((der, client.clone()));
            client
        }
    };
    let payload = serde_json::json!({
        "email": account.email, "folder": folder.imap_name, "validity": folder.uidvalidity,
        "uid": uid, "section": section,
    });
    let mut response = client
        .post(url)
        .timeout(Duration::from_secs(timeout))
        .basic_auth(&account.username, Some(password))
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&payload)?)
        .send()
        .await
        .map_err(failed)?;
    if !response.status().is_success() {
        return Err(CoreError::Other(format!(
            "Exchange HTTP {}",
            response.status().as_u16()
        )));
    }
    let expected = response
        .content_length()
        .filter(|n| *n <= limit)
        .ok_or_else(|| CoreError::Other("Unexpected Exchange response size".into()))?;
    let mut bytes = Vec::with_capacity(expected as usize);
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        if bytes.len() + chunk.len() > expected as usize {
            return Err(CoreError::Other("Oversized Exchange response".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.len() != expected as usize {
        return Err(CoreError::Other("Incomplete Exchange response".into()));
    }
    Ok(bytes)
}

pub(crate) async fn body(account: &AccountConfig, folder: &Folder, uid: u32) -> Result<Body> {
    let bytes = request(account, folder, i64::from(uid), None).await?;
    let result: Body = serde_json::from_slice(&bytes)?;
    if result
        .attachments
        .iter()
        .any(|a| !a.section.starts_with("exchange:"))
    {
        return Err(CoreError::Other(
            "Invalid Exchange attachment reference".into(),
        ));
    }
    Ok(result)
}

fn attachment_slot(account_id: i64) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex, Weak};
    type Slot = tokio::sync::Mutex<()>;
    static SLOTS: Mutex<BTreeMap<i64, Weak<Slot>>> = Mutex::new(BTreeMap::new());
    let mut slots = SLOTS.lock().unwrap_or_else(|e| e.into_inner());
    slots.retain(|_, slot| slot.strong_count() > 0);
    if let Some(active) = slots.get(&account_id).and_then(Weak::upgrade) {
        return active;
    }
    let slot = Arc::new(Slot::new(()));
    slots.insert(account_id, Arc::downgrade(&slot));
    slot
}

#[test]
fn downloads_share_a_slot_only_within_a_mailbox() {
    let first = attachment_slot(1);
    let _guard = first.try_lock().unwrap();
    assert!(attachment_slot(1).try_lock().is_err());
    assert!(attachment_slot(2).try_lock().is_ok());
}

// Leave the account's priority body worker and polling sessions free while
// preview, save or forward is waiting for a file. Core already coalesces
// simultaneous reads of the same attachment and checks its on-disk cache.
pub(crate) async fn attachment(
    db: &Db,
    message_id: i64,
    attachment_id: i64,
    section: &str,
) -> Result<Vec<u8>> {
    let (account, folder, uid) = db
        .read(move |conn| {
            let row = repo::messages::get_row(conn, message_id)?
                .ok_or_else(|| CoreError::NotFound("message".into()))?;
            let (folder_id, uid) = row
                .folder_id
                .zip(row.uid)
                .ok_or_else(|| CoreError::NotFound("remote attachment location".into()))?;
            let account = repo::accounts::get_config(conn, row.account_id)?
                .ok_or_else(|| CoreError::NotFound("account".into()))?;
            let folder = repo::folders::get(conn, folder_id)?
                .ok_or_else(|| CoreError::NotFound("folder".into()))?;
            Ok((account, folder, uid))
        })
        .await?;
    let slot = attachment_slot(account.id);
    let _permit = slot.lock().await;
    let bytes = request(&account, &folder, uid, Some(section)).await?;
    let section = section.to_string();
    let current: bool = db
        .read(move |conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM attachments a JOIN messages m ON a.message_id=m.id
             JOIN folders f ON f.id=m.folder_id WHERE a.id=?1 AND m.id=?2 AND m.account_id=?3
             AND m.folder_id=?4 AND m.uid=?5 AND f.uidvalidity=?6 AND a.imap_section=?7)",
                rusqlite::params![
                    attachment_id,
                    message_id,
                    account.id,
                    folder.id,
                    uid,
                    folder.uidvalidity,
                    section
                ],
                |r| r.get(0),
            )?)
        })
        .await?;
    if !current {
        return Err(CoreError::NotFound(
            "Exchange attachment location changed".into(),
        ));
    }
    Ok(bytes)
}
