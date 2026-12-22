//! Use the official desktop client's existing sync folders. Do not import
//! its credentials, cookies, usernames or device identifiers into MostMail.
use std::{collections::BTreeMap, path::PathBuf};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct SyncRoot {
    server: String,
    path: PathBuf,
}

fn parse(config: &str) -> Vec<SyncRoot> {
    let mut urls = BTreeMap::new();
    let mut folders = Vec::new();
    let mut accounts = false;
    for line in config.trim_start_matches('\u{feff}').lines().map(str::trim) {
        if line.starts_with('[') {
            accounts = line == "[Accounts]";
            continue;
        }
        if !accounts {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let parts = key.split('\\').collect::<Vec<_>>();
        let Some(id) = parts.first().and_then(|value| value.parse::<usize>().ok()) else {
            continue;
        };
        let value = value.trim().trim_matches('"').trim();
        match parts.as_slice() {
            [_, "url"] => {
                let Ok(url) = tauri::Url::parse(value) else {
                    continue;
                };
                if url.scheme() == "https"
                    && url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
                {
                    urls.insert(id, url.as_str().trim_end_matches('/').to_owned());
                }
            }
            [_, "Folders", _, "localPath"] => {
                // Only local absolute folders, never follow a UNC path implicitly.
                if !value.starts_with("//") && !value.starts_with('\\') {
                    let root = PathBuf::from(value);
                    if root.is_absolute() && root.parent().is_some() {
                        folders.push((id, root))
                    }
                }
            }
            _ => (),
        }
    }
    let mut roots = Vec::new();
    for (id, path) in folders {
        if let Some(server) = urls.get(&id) {
            let entry = SyncRoot {
                server: server.clone(),
                path,
            };
            if !roots.contains(&entry) {
                roots.push(entry);
            }
        }
    }
    roots
}

#[tauri::command]
pub async fn nextcloud_roots(app: tauri::AppHandle) -> Vec<SyncRoot> {
    let Ok(config) = app.path().config_dir() else {
        return vec![];
    };
    let path = config.join("Nextcloud").join("nextcloud.cfg");
    tauri::async_runtime::spawn_blocking(move || {
        if !std::fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 2_000_000) {
            return vec![];
        }
        let Ok(data) = std::fs::read_to_string(path) else {
            return vec![];
        };
        parse(&data)
            .into_iter()
            .filter(|root| root.path.is_dir())
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// Save only a plain-text copy. The OS picker owns the destination, and
/// the caller cannot write to a path without the user confirming the file.
#[tauri::command]
pub async fn nextcloud_letter(
    app: tauri::AppHandle,
    root: PathBuf,
    text: String,
) -> Result<bool, String> {
    if text.len() > 16 * 1024 * 1024
        || !nextcloud_roots(app.clone())
            .await
            .iter()
            .any(|r| r.path == root)
    {
        return Err("Sync folder unavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .set_directory(&root)
            .set_file_name("MostMail.txt")
            .add_filter("TXT", &["txt"])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let dest = file.into_path().map_err(|_| "Invalid file")?;
        if !dest
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))
            || !dest
                .file_name()
                .is_some_and(|name| !name.to_string_lossy().contains(':'))
        {
            return Err("Choose a TXT file".to_string());
        }
        std::fs::write(dest, text).map_err(|_| "Cannot save letter".to_string())?;
        Ok(true)
    })
    .await
    .map_err(|_| "Cannot save letter".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_roots_keep_server_and_folder_paired() {
        let folder = if cfg!(windows) {
            "D:/Projects"
        } else {
            "/tmp/Projects"
        };
        let data=format!("[Accounts]\n0\\Folders\\1\\localPath={folder}\n1\\Folders\\1\\localPath={folder}\n2\\Folders\\1\\localPath={folder}\n1\\url=https://owner@example.org/\n2\\url=http://example.net\n0\\url=https://example.org/nc/\n[Other]\n0\\url=https://other.example.org/\n");
        assert_eq!(
            parse(&data),
            vec![SyncRoot {
                server: "https://example.org/nc".into(),
                path: folder.into()
            }]
        );
    }
}
