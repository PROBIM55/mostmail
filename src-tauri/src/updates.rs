//! The WebView can request a check, download or install, but never supplies a
//! download location, public key, command-line arguments or installer bytes.
use crate::exchange_bridge::Bridge;
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

struct Offer {
    update: Update,
    verified: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Offer>>);

fn expected_release(version: &str, url: &str) -> bool {
    version.split('.').count() == 3
        && version.split('.').all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
        && url == format!("https://github.com/PROBIM55/mostmail/releases/download/mostmail-v{version}/MostMail_{version}_x64-setup.exe")
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<String>, String> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err("unsupported".into());
    }
    let mut slot = pending.0.try_lock().map_err(|_| "busy")?;
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(25))
        .header("Cache-Control", "no-cache")
        .map_err(|_| "configuration")?
        .build()
        .map_err(|_| "configuration")?;
    let result = updater.check().await.map_err(|_| "check")?;
    let Some(mut update) = result else {
        *slot = None;
        return Ok(None);
    };
    if !expected_release(&update.version, update.download_url.as_str())
        || update.signature.is_empty()
    {
        return Err("manifest".into());
    }
    update.timeout = Some(Duration::from_secs(600));
    let version = update.version.clone();
    *slot = Some(Offer {
        update,
        verified: None,
    });
    Ok(Some(version))
}

#[tauri::command]
pub async fn download_update(
    pending: State<'_, PendingUpdate>,
    version: String,
    progress: Channel<u8>,
) -> Result<(), String> {
    let mut slot = pending.0.try_lock().map_err(|_| "busy")?;
    let offer = slot
        .as_mut()
        .filter(|o| o.update.version == version)
        .ok_or("stale")?;
    if offer.verified.is_some() {
        return Ok(());
    }
    let mut received = 0_u64;
    let mut previous = 0;
    // Tauri verifies the signature against the public key embedded at build
    // time before returning the downloaded file. Never accept JS-provided bytes.
    let bytes = offer
        .update
        .download(
            |chunk, total| {
                received += chunk as u64;
                if let Some(total) = total.filter(|n| *n > 0) {
                    let percent = (received.saturating_mul(100) / total).min(99) as u8;
                    if percent > previous {
                        let _ = progress.send(percent);
                        previous = percent;
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|_| "download")?;
    offer.verified = Some(bytes);
    Ok(())
}

#[tauri::command]
pub async fn install_update(
    pending: State<'_, PendingUpdate>,
    bridge: State<'_, Bridge>,
    version: String,
) -> Result<(), String> {
    let slot = pending.0.try_lock().map_err(|_| "busy")?;
    let offer = slot
        .as_ref()
        .filter(|o| o.update.version == version)
        .ok_or("stale")?;
    let package = offer.verified.as_deref().ok_or("stale")?;
    let _delivery = comail_core::queue::pause_for_update().ok_or("busy")?;
    let _pause = bridge.pause_for_update().await?;
    // Windows passive NSIS mode starts the installer and relaunches the app.
    offer.update.install(package).map_err(|_| "install".into())
}

#[cfg(test)]
mod tests {
    use super::expected_release;
    #[test]
    fn accepts_only_matching_stable_windows_packages() {
        let url = "https://github.com/PROBIM55/mostmail/releases/download/mostmail-v0.2.48/MostMail_0.2.48_x64-setup.exe";
        assert!(expected_release("0.2.48", url));
        assert!(!expected_release("0.2.47", url));
        assert!(!expected_release(
            "0.2.48",
            &url.replace("github.com", "example.org")
        ));
        assert!(!expected_release(
            "0.2.48-beta",
            &url.replace("0.2.48", "0.2.48-beta")
        ));
    }
}
