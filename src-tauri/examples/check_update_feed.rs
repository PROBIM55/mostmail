//! Run from the release checkout after publication. Do not start the mail
//! engine or install anything. Simulate an older updater-capable client.
use std::{error::Error, time::Duration};
use tauri_plugin_updater::UpdaterExt;

fn main() -> Result<(), Box<dyn Error>> {
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let expected = context.package_info().version.to_string();
    context.package_info_mut().version = "0.0.0".parse()?;
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)?;
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(60))
        .build()?;
    tauri::async_runtime::block_on(async move {
        let mut update = updater.check().await?.ok_or("No update offered")?;
        let url = format!("https://github.com/PROBIM55/mostmail/releases/download/mostmail-v{expected}/MostMail_{expected}_x64-setup.exe");
        if update.version != expected || update.download_url.as_str() != url {
            return Err("Unexpected update version or URL".into());
        }
        update.timeout = Some(Duration::from_secs(600));
        let verified = update.download(|_, _| {}, || {}).await?;
        println!(
            "Updater verified MostMail {expected} ({} bytes)",
            verified.len()
        );
        Ok(())
    })
}
