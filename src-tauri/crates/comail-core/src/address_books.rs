//! Read-only address books. The corporate bridge authenticates with the
//! existing per-mailbox credential and its pinned local CA.
use crate::accounts::credentials::{self, Slot};
use crate::db::repo;
use crate::error::{CoreError, Result};
use crate::models::{AccountConfig, Address, AuthKind, Provider};
use crate::{Core, oauth};
use std::time::Duration;

pub(crate) const GOOGLE_CONTACTS_SCOPE: &str = "https://www.googleapis.com/auth/contacts.readonly";

#[derive(serde::Deserialize)]
struct BridgeBook {
    email: String,
    contacts: Vec<Address>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GooglePage {
    #[serde(default)]
    connections: Vec<GooglePerson>,
    next_page_token: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GooglePerson {
    #[serde(default)]
    names: Vec<GoogleName>,
    #[serde(default)]
    email_addresses: Vec<GoogleAddress>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleName {
    display_name: Option<String>,
}

#[derive(serde::Deserialize)]
struct GoogleAddress {
    value: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct ContactGrant {
    email: String,
    refresh_token: String,
}

fn account_identity(db: &rusqlite::Connection, id: i64) -> Result<(AccountConfig, i64)> {
    let account =
        repo::accounts::get_config(db, id)?.ok_or_else(|| CoreError::NotFound("account".into()))?;
    let created_at = db.query_row("SELECT created_at FROM accounts WHERE id=?1", [id], |r| {
        r.get(0)
    })?;
    Ok((account, created_at))
}

fn matches_identity(current: &(AccountConfig, i64), previous: &(AccountConfig, i64)) -> bool {
    current.1 == previous.1
        && current.0.email.eq_ignore_ascii_case(&previous.0.email)
        && current.0.provider == previous.0.provider
        && current.0.auth_kind == previous.0.auth_kind
        && current.0.username == previous.0.username
        && current.0.imap_host == previous.0.imap_host
        && current.0.imap_port == previous.0.imap_port
}

fn http_error(message: &'static str) -> impl FnOnce(reqwest::Error) -> CoreError {
    move |_| CoreError::Other(message.into())
}

async fn bridge_contacts(account: &AccountConfig, query: &str) -> Result<Vec<Address>> {
    let ca = reqwest::Certificate::from_der(&crate::imap::bridge_ca()?)
        .map_err(http_error("MostMail bridge certificate is unavailable"))?;
    let password = credentials::load_async(account.id, Slot::Password).await?;
    let client = reqwest::Client::builder()
        .tls_built_in_root_certs(false)
        .add_root_certificate(ca)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(if query.is_empty() { 60 } else { 6 }))
        .build()
        .map_err(http_error("MostMail address book connection failed"))?;
    let response = client
        .get("https://127.0.0.1:17994/contacts")
        .query(&[("q", query)])
        .basic_auth(&account.username, Some(password))
        .send()
        .await
        .map_err(http_error("MostMail address book connection failed"))?;
    if !response.status().is_success() {
        return Err(CoreError::Other(format!(
            "Exchange address book returned HTTP {}",
            response.status().as_u16()
        )));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(http_error("Exchange address book response failed"))?;
    let book: BridgeBook = serde_json::from_slice(&bytes)?;
    if !book.email.eq_ignore_ascii_case(&account.email) {
        return Err(CoreError::Auth(
            "Exchange address book belongs to a different mailbox".into(),
        ));
    }
    Ok(book.contacts)
}

async fn refresh_google_contacts(account: &AccountConfig) -> Result<String> {
    let secret = credentials::load_async(account.id, Slot::GoogleContactsRefreshToken).await?;
    let grant: ContactGrant = serde_json::from_str(&secret).map_err(|_| CoreError::NeedsReauth)?;
    if !grant.email.eq_ignore_ascii_case(&account.email) {
        return Err(CoreError::NeedsReauth);
    }
    let cfg = oauth::providers::for_provider(Provider::Gmail).expect("Gmail OAuth is configured");
    let (id, secret) = oauth::providers::resolve_credentials(Provider::Gmail)?;
    let mut form = vec![
        ("grant_type".into(), "refresh_token".into()),
        ("client_id".into(), id),
        ("refresh_token".into(), grant.refresh_token),
    ];
    if let Some(secret) = secret {
        form.push(("client_secret".into(), secret));
    }
    let response = oauth::tokens::post_form(cfg.token_url, &form).await?;
    let response: serde_json::Value = serde_json::from_str(&response)?;
    response
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or(CoreError::NeedsReauth)
}

async fn google_contacts(token: &str) -> Result<Vec<Address>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(http_error("Google Contacts connection failed"))?;
    let mut result = Vec::new();
    let mut page_token = String::new();
    for _ in 0..100 {
        let mut request = client
            .get("https://people.googleapis.com/v1/people/me/connections")
            .bearer_auth(token)
            .query(&[
                ("personFields", "names,emailAddresses"),
                ("sources", "READ_SOURCE_TYPE_CONTACT"),
                ("pageSize", "1000"),
            ]);
        if !page_token.is_empty() {
            request = request.query(&[("pageToken", page_token.as_str())]);
        }
        let response = request
            .send()
            .await
            .map_err(http_error("Google Contacts connection failed"))?;
        let status = response.status();
        let body = response
            .bytes()
            .await
            .map_err(http_error("Google Contacts response failed"))?;
        if !status.is_success() {
            if status.as_u16() == 403 && String::from_utf8_lossy(&body).contains("SERVICE_DISABLED")
            {
                return Err(CoreError::Other(
                    "Google People API is disabled in the OAuth project".into(),
                ));
            }
            return Err(CoreError::Other(format!(
                "Google Contacts returned HTTP {}",
                status.as_u16()
            )));
        }
        let pages: GooglePage = serde_json::from_slice(&body)?;
        for person in pages.connections {
            let name = person.names.into_iter().find_map(|n| n.display_name);
            result.extend(person.email_addresses.into_iter().filter_map(|address| {
                Some(Address {
                    email: address.value?,
                    name: name.clone(),
                })
            }));
        }
        match pages.next_page_token {
            Some(token) if !token.is_empty() && token != page_token => page_token = token,
            Some(_) => break,
            None => return Ok(result),
        }
    }
    Err(CoreError::Other(
        "Google Contacts pagination did not complete".into(),
    ))
}

impl Core {
    async fn address_book_account(&self, account_id: i64) -> Result<(AccountConfig, i64)> {
        self.db
            .read(move |db| account_identity(db, account_id))
            .await
    }

    pub async fn sync_address_book(
        &self,
        account_id: i64,
        grant: bool,
        open_url: impl FnOnce(String) + Send,
    ) -> Result<usize> {
        let identity = self.address_book_account(account_id).await?;
        let account = &identity.0;
        let mut new_grant = None;
        let contacts = if account.is_most_bridge() {
            bridge_contacts(&account, "").await?
        } else if account.provider == Provider::Gmail && account.auth_kind == AuthKind::Oauth2 {
            let token = match refresh_google_contacts(account).await {
                Ok(token) => token,
                Err(_) if grant => {
                    let outcome = tokio::select! {
                        outcome = oauth::flow::authorize_google_contacts(&account.email, open_url) => outcome?,
                        _ = self.oauth_cancel.notified() => return Err(CoreError::Auth("sign-in cancelled".into())),
                    };
                    if !outcome.email.eq_ignore_ascii_case(&account.email) {
                        return Err(CoreError::Auth(
                            "Google Contacts consent belongs to a different mailbox".into(),
                        ));
                    }
                    if let Some(refresh) = outcome.refresh_token {
                        new_grant = Some(ContactGrant {
                            email: account.email.clone(),
                            refresh_token: refresh,
                        });
                    }
                    outcome.access_token
                }
                Err(error) => return Err(error),
            };
            google_contacts(&token).await?
        } else {
            return Err(CoreError::Other(
                "Address book is unavailable for this connection".into(),
            ));
        };
        let _commit = self.address_book_commit.lock().await;
        if !matches_identity(&self.address_book_account(account_id).await?, &identity) {
            return Err(CoreError::Auth(
                "Account changed during address book sync".into(),
            ));
        }
        if let Some(grant) = new_grant {
            credentials::store_async(
                account_id,
                Slot::GoogleContactsRefreshToken,
                serde_json::to_string(&grant)?,
            )
            .await?;
        }
        self.db
            .write(move |db| repo::contacts::replace_address_book(db, account_id, contacts))
            .await
    }

    pub async fn search_exchange_directory(
        &self,
        account_id: i64,
        query: String,
    ) -> Result<Vec<Address>> {
        let query = query.trim();
        if !(3..=80).contains(&query.chars().count()) {
            return Ok(Vec::new());
        }
        let identity = self.address_book_account(account_id).await?;
        if !identity.0.is_most_bridge() {
            return Ok(Vec::new());
        }
        let contacts = bridge_contacts(&identity.0, query).await?;
        if !matches_identity(&self.address_book_account(account_id).await?, &identity) {
            return Ok(Vec::new());
        }
        Ok(contacts)
    }
}
