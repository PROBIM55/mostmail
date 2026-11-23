//! Authorization-code + PKCE flow over the localhost loopback redirect.
//! The browser is opened by the caller (Tauri layer) via the `open_url`
//! callback so this crate stays UI-free.

use crate::error::{CoreError, Result};
use crate::models::Provider;
use crate::oauth::loopback::LoopbackServer;
use crate::oauth::providers::for_provider;
use crate::oauth::tokens::post_form;
use base64::Engine;
use sha2::Digest;

pub struct OAuthOutcome {
    pub email: String,
    /// The account holder's name from the id_token (`profile` scope), used as
    /// the default sender name. None when the provider leaves it out.
    pub name: Option<String>,
    pub access_token: String,
    pub expires_in: Option<i64>,
    pub refresh_token: Option<String>,
}

fn random_string(len: usize) -> String {
    use rand::Rng;
    let mut rng = rand::rng();
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    (0..len)
        .map(|_| CHARS[rng.random_range(0..CHARS.len())] as char)
        .collect()
}

#[derive(serde::Deserialize)]
struct ExchangeResponse {
    access_token: String,
    scope: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
}

fn id_token_claims(id_token: &str) -> Option<serde_json::Value> {
    let payload = id_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn claim(claims: &serde_json::Value, key: &str) -> Option<String> {
    claims[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub async fn authorize(
    provider: Provider,
    open_url: impl FnOnce(String) + Send,
) -> Result<OAuthOutcome> {
    authorize_with(provider, &[], None, open_url).await
}

/// Like `authorize` but with additional scopes (incremental consent, e.g.
/// Google Calendar) and a login hint so re-consent lands on the right account.
pub async fn authorize_with(
    provider: Provider,
    extra_scopes: &[&str],
    login_hint: Option<&str>,
    open_url: impl FnOnce(String) + Send,
) -> Result<OAuthOutcome> {
    authorize_scopes(provider, extra_scopes, login_hint, false, open_url).await
}

/// Separate contacts grant, so refreshing or revoking it cannot replace the
/// Gmail IMAP grant or drop calendar permissions.
pub async fn authorize_google_contacts(
    email: &str,
    open_url: impl FnOnce(String) + Send,
) -> Result<OAuthOutcome> {
    authorize_scopes(
        Provider::Gmail,
        &[crate::address_books::GOOGLE_CONTACTS_SCOPE],
        Some(email),
        true,
        open_url,
    )
    .await
}

async fn authorize_scopes(
    provider: Provider,
    extra_scopes: &[&str],
    login_hint: Option<&str>,
    contacts_only: bool,
    open_url: impl FnOnce(String) + Send,
) -> Result<OAuthOutcome> {
    let cfg = for_provider(provider)
        .ok_or_else(|| CoreError::Auth("provider does not use oauth".into()))?;
    let (client_id, client_secret) = crate::oauth::providers::resolve_credentials(provider)?;

    let verifier = random_string(64);
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(sha2::Sha256::digest(verifier.as_bytes()));
    let state = random_string(32);

    let server = LoopbackServer::bind().await?;
    // All providers use the same `http://localhost:{port}/` redirect. Using the
    // `localhost` hostname (not the 127.0.0.1 literal) matches the redirect URI
    // registered for desktop OAuth clients and lets Microsoft ignore the random
    // port (a 127.0.0.1 redirect must match the registered URI exactly, port
    // included, so it fails with AADSTS50011). The loopback server listens on
    // both IPv4 and IPv6 loopback so `localhost` reaches it either way.
    let redirect_uri = server.redirect_uri();

    let mut scopes = if contacts_only {
        "openid email".to_string()
    } else {
        cfg.scopes.join(" ")
    };
    for extra in extra_scopes {
        if !scopes.contains(extra) {
            scopes.push(' ');
            scopes.push_str(extra);
        }
    }
    let mut auth_url = format!(
        "{}?response_type=code&client_id={}&redirect_uri={}&scope={}&state={}&code_challenge={}&code_challenge_method=S256",
        cfg.auth_url,
        urlencode(&client_id),
        urlencode(&redirect_uri),
        urlencode(&scopes),
        urlencode(&state),
        urlencode(&challenge),
    );
    if provider == Provider::Gmail {
        auth_url.push_str("&access_type=offline&prompt=consent");
    }
    if let Some(hint) = login_hint {
        auth_url.push_str(&format!("&login_hint={}", urlencode(hint)));
    } else if provider == Provider::Microsoft {
        // Without a hint, an active Microsoft SSO session signs in silently as
        // whoever it belongs to - the user never sees a login page. Force the
        // account picker so signing in is an explicit, visible choice.
        auth_url.push_str("&prompt=select_account");
    }

    tracing::info!(
        ?provider,
        %redirect_uri,
        scopes = %scopes,
        "oauth: opening browser for sign-in"
    );
    open_url(auth_url);

    let code = server
        .wait_for_code(std::time::Duration::from_secs(300))
        .await
        .inspect_err(|e| tracing::warn!(?provider, error = %e, "oauth: no usable callback"))?;
    tracing::info!(?provider, "oauth: authorization code received");
    if code.state.as_deref() != Some(state.as_str()) {
        tracing::warn!(?provider, "oauth: state mismatch on callback");
        return Err(CoreError::Auth("oauth state mismatch".into()));
    }

    let mut form = vec![
        ("grant_type".to_string(), "authorization_code".to_string()),
        ("code".to_string(), code.code),
        ("redirect_uri".to_string(), redirect_uri),
        ("client_id".to_string(), client_id),
        ("code_verifier".to_string(), verifier),
    ];
    if let Some(cs) = client_secret {
        form.push(("client_secret".to_string(), cs));
    }
    // Microsoft issues single-resource access tokens. When the consent spans
    // more than one resource (e.g. the Graph Teams scope added at sign-in
    // alongside the outlook.office.com mail scopes), redeem the code
    // explicitly for the MAIL resource so the returned token's audience is
    // unambiguous. The refresh token stays multi-resource, so the extra
    // consented scopes are redeemed on demand later (see
    // `TokenProvider::access_token_for_scope`). Google has no such constraint
    // and is left to return a token covering every granted scope.
    if provider == Provider::Microsoft && !extra_scopes.is_empty() {
        form.push(("scope".to_string(), cfg.scopes.join(" ")));
    }

    let body = post_form(cfg.token_url, &form).await.inspect_err(
        |e| tracing::warn!(?provider, error = %e, "oauth: token endpoint unreachable"),
    )?;
    let tok: ExchangeResponse = serde_json::from_str(&body).map_err(|_| {
        let reason = crate::oauth::tokens::error_code(&body);
        tracing::warn!(?provider, reason, "oauth: token exchange rejected");
        CoreError::Auth(format!("token exchange failed: {reason}"))
    })?;
    if provider == Provider::Gmail {
        let required = if contacts_only {
            crate::address_books::GOOGLE_CONTACTS_SCOPE
        } else {
            "https://mail.google.com/"
        };
        if tok
            .scope
            .as_deref()
            .is_some_and(|scopes| !scopes.split_whitespace().any(|scope| scope == required))
        {
            return Err(CoreError::Auth(
                if contacts_only {
                    "Google Contacts permission missing"
                } else {
                    "gmail mail permission missing"
                }
                .into(),
            ));
        }
        // Re-consent can reuse an existing refresh token. A newly connected mailbox cannot.
        if (contacts_only || login_hint.is_none())
            && tok.refresh_token.as_deref().unwrap_or("").is_empty()
        {
            return Err(CoreError::Auth("gmail offline permission missing".into()));
        }
    }
    tracing::info!(
        ?provider,
        has_refresh_token = tok.refresh_token.is_some(),
        expires_in = ?tok.expires_in,
        "oauth: token exchange succeeded"
    );

    let claims = tok.id_token.as_deref().and_then(id_token_claims);
    let email = claims
        .as_ref()
        .and_then(|c| claim(c, "email"))
        .ok_or_else(|| CoreError::Auth("could not determine account email".into()))?;
    let name = claims.as_ref().and_then(|c| claim(c, "name"));

    Ok(OAuthOutcome {
        email,
        name,
        access_token: tok.access_token,
        expires_in: tok.expires_in,
        refresh_token: tok.refresh_token,
    })
}

fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn gmail_desktop_registration_starts_sign_in_and_handles_denial() {
        use crate::oauth::providers::set_configured;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // An isolated registration and a loopback callback. No request reaches Google.
        if std::env::var_os("COMAIL_GOOGLE_CLIENT_ID").is_some() {
            return;
        }
        set_configured(
            Provider::Gmail,
            "local-test.apps.googleusercontent.com",
            "test-only",
        );
        let (send, receive) = tokio::sync::oneshot::channel();
        let sign_in = tokio::spawn(authorize(Provider::Gmail, move |url| {
            let _ = send.send(url);
        }));
        let url = url::Url::parse(&receive.await.unwrap()).unwrap();
        assert_eq!(url.host_str(), Some("accounts.google.com"));
        let query: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(query["client_id"], "local-test.apps.googleusercontent.com");
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(query["access_type"], "offline");
        assert!(
            query["scope"]
                .split_whitespace()
                .any(|s| s == "https://mail.google.com/")
        );
        assert!(!query.contains_key("client_secret"));
        let callback = url::Url::parse(&query["redirect_uri"]).unwrap();
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", callback.port().unwrap()))
            .await
            .unwrap();
        let request = format!(
            "GET /?error=access_denied&state={} HTTP/1.1\r\nHost: localhost\r\n\r\n",
            query["state"]
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        let result = sign_in.await.unwrap();
        set_configured(Provider::Gmail, "", "");
        assert!(matches!(result, Err(CoreError::Auth(msg)) if msg.contains("access_denied")));
        assert!(response.contains("charset=utf-8") && response.contains("Вход не завершён"));
    }

    fn id_token(claims: serde_json::Value) -> String {
        let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        format!("h.{}.sig", enc.encode(claims.to_string()))
    }

    #[test]
    fn reads_email_and_name_claims() {
        let c = id_token_claims(&id_token(serde_json::json!({
            "email": "ann@example.com",
            "name": "  Ann Lee - Acme Support ",
        })))
        .unwrap();
        assert_eq!(claim(&c, "email").as_deref(), Some("ann@example.com"));
        assert_eq!(claim(&c, "name").as_deref(), Some("Ann Lee - Acme Support"));
    }

    #[test]
    fn missing_or_blank_name_is_none() {
        let c = id_token_claims(&id_token(
            serde_json::json!({ "email": "a@b.c", "name": " " }),
        ))
        .unwrap();
        assert_eq!(claim(&c, "name"), None);
        let c = id_token_claims(&id_token(serde_json::json!({ "email": "a@b.c" }))).unwrap();
        assert_eq!(claim(&c, "name"), None);
        assert!(id_token_claims("not-a-jwt").is_none());
    }
}
