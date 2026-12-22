//! Own the public Windows helper. Only the native process sees the loopback
//! password. The WebView never receives a stored password or a bridge token.
use crate::AppState;
use comail_core::{
    db::repo::accounts,
    models::{Account, AccountConfig, AddPasswordAccountArgs, MostMailStatus},
    Core,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    io::Write,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::State;

fn valid_key(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit())
}
fn account_key(c: &AccountConfig) -> Option<String> {
    if !c.is_most_bridge() {
        return None;
    }
    c.username
        .strip_prefix("mostmail-")
        .filter(|s| valid_key(s))
        .map(str::to_owned)
}
fn root() -> Result<PathBuf, String> {
    std::env::var_os("LOCALAPPDATA")
        .map(|base| PathBuf::from(base).join("MostMailDesktop/Exchange"))
        .ok_or_else(|| "Exchange requires Windows".to_string())
}
fn command(path: &std::path::Path, mode: &str) -> Command {
    let mut cmd = Command::new(path);
    cmd.arg(mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

type Keys = Arc<Mutex<BTreeSet<String>>>;
// Only a confirmed removal or failed enrollment writes this marker. Retry
// locked files on Windows, including after an interrupted shutdown.
fn reap(dir: &std::path::Path, active: &BTreeSet<String>, pid: Option<u32>) -> bool {
    let Ok(files) = std::fs::read_dir(dir) else {
        return false;
    };
    let mut retry = false;
    for entry in files.flatten() {
        let name = entry.file_name();
        let Some(key) = name.to_str().and_then(|s| s.strip_suffix(".purge")) else {
            continue;
        };
        if !valid_key(key) || active.contains(key) {
            continue;
        }
        let ready = dir.join(format!("{key}.ready"));
        if pid.is_some_and(|p| std::fs::read_to_string(&ready).ok() == Some(p.to_string())) {
            retry = true;
            continue;
        }
        let mut done = true;
        for suffix in [
            ".dpapi",
            ".new",
            ".sqlite3",
            ".sqlite3-wal",
            ".sqlite3-shm",
            ".sqlite3-journal",
            "-status.tmp",
            "-status.json",
            ".ready",
        ] {
            if let Err(e) = std::fs::remove_file(dir.join(format!("{key}{suffix}"))) {
                done &= e.kind() == std::io::ErrorKind::NotFound;
            }
        }
        retry |= !done || std::fs::remove_file(entry.path()).is_err();
    }
    retry
}

pub struct Bridge {
    exe: PathBuf,
    keys: Keys,
    cleanup: Arc<AtomicBool>,
    pause: Arc<AtomicBool>,
    idle: Arc<AtomicBool>,
    // Serialise enrollment to avoid two simultaneous initialisations of TLS.
    enrollment: tokio::sync::Mutex<()>,
}

impl Bridge {
    // Never let NSIS replace a running Exchange helper or interrupt enrollment.
    // On failure, dropping the guard allows the watchdog to restart the helper.
    pub async fn pause_for_update(&self) -> Result<UpdatePause<'_>, String> {
        let enrollment = self.enrollment.try_lock().map_err(|_| "busy")?;
        let guard = UpdatePause {
            bridge: self,
            _enrollment: enrollment,
        };
        self.pause.store(true, Ordering::Release);
        for _ in 0..150 {
            if self.idle.load(Ordering::Acquire) {
                return Ok(guard);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err("busy".into())
    }

    pub async fn start(resources: Option<PathBuf>, core: &Core) -> Self {
        let exe = resources
            .map(|p| p.join("resources/exchange/MostMailExchange/MostMailExchange.exe"))
            .unwrap_or_default();
        let active = core
            .db
            .read(|db| accounts::list_configs(db))
            .await
            .unwrap_or_default();
        let keys: Keys = Arc::new(Mutex::new(active.iter().filter_map(account_key).collect()));
        let cleanup = Arc::new(AtomicBool::new(true));
        let pause = Arc::new(AtomicBool::new(false));
        let idle = Arc::new(AtomicBool::new(true));
        if cfg!(windows) && exe.is_file() {
            idle.store(false, Ordering::Release);
            let (stopping, stopped) = (pause.clone(), idle.clone());
            let pending = cleanup.clone();
            let (path, watch, core) = (exe.clone(), Arc::downgrade(&keys), core.clone());
            tauri::async_runtime::spawn(async move {
                let mut child: Option<Child> = None;
                let mut sent = BTreeSet::new();
                let mut waiting = BTreeSet::new();
                loop {
                    let Some(desired) = watch.upgrade().map(|k| k.lock().unwrap().clone()) else {
                        break;
                    };
                    if stopping.load(Ordering::Acquire) {
                        if let Some(c) = child.as_mut() {
                            drop(c.stdin.take());
                            if let Ok(Some(_)) = c.try_wait() {
                                child = None;
                            }
                        }
                        if child.is_none() {
                            stopped.store(true, Ordering::Release);
                            while stopping.load(Ordering::Acquire) {
                                tokio::time::sleep(Duration::from_millis(100)).await;
                            }
                            stopped.store(false, Ordering::Release);
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                    if let Some(c) = child.as_mut() {
                        if !matches!(c.try_wait(), Ok(None)) {
                            child = None;
                        }
                    }
                    if child.is_none() && !desired.is_empty() {
                        child = command(&path, "serve").spawn().ok();
                        sent.clear();
                        waiting.clear();
                    }
                    if let Some(c) = child.as_mut() {
                        if sent != desired {
                            let line = serde_json::to_string(&desired).unwrap() + "\n";
                            if let Some(stdin) = c.stdin.as_mut() {
                                if stdin.write_all(line.as_bytes()).is_ok() {
                                    waiting.extend(desired.difference(&sent).cloned());
                                    sent = desired.clone();
                                } else {
                                    let _ = c.kill();
                                }
                            }
                        }
                        if let Ok(dir) = root() {
                            let pid = c.id().to_string();
                            let mut sync = Vec::new();
                            waiting.retain(|key| {
                                if !desired.contains(key) {
                                    return false;
                                }
                                if std::fs::read_to_string(dir.join(format!("{key}.ready")))
                                    .ok()
                                    .as_ref()
                                    == Some(&pid)
                                {
                                    sync.push(key.clone());
                                    return false;
                                }
                                true
                            });
                            if !sync.is_empty() {
                                let cfgs = core
                                    .db
                                    .read(|db| accounts::list_configs(db))
                                    .await
                                    .unwrap_or_default();
                                for cfg in cfgs {
                                    if account_key(&cfg).is_some_and(|key| sync.contains(&key)) {
                                        let client = core.clone();
                                        tauri::async_runtime::spawn(async move {
                                            let _ = client.sync_now(Some(cfg.id)).await;
                                        });
                                    }
                                }
                            }
                        }
                    }
                    if pending.swap(false, Ordering::AcqRel) {
                        if let Ok(dir) = root() {
                            let active = watch
                                .upgrade()
                                .map(|k| k.lock().unwrap().clone())
                                .unwrap_or(desired);
                            if reap(&dir, &active, child.as_ref().map(Child::id)) {
                                pending.store(true, Ordering::Release);
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_secs(if child.is_some() { 1 } else { 3 }))
                        .await;
                }
                // Dropping the stdin pipe makes the helper shut down on exit.
            });
        }
        Self {
            exe,
            keys,
            cleanup,
            pause,
            idle,
            enrollment: tokio::sync::Mutex::new(()),
        }
    }

    pub fn forget(&self, key: &str) -> Result<(), String> {
        if !valid_key(key) {
            return Err("Invalid Exchange identifier".into());
        }
        self.keys.lock().unwrap().remove(key);
        let dir = root()?;
        let marked = std::fs::write(dir.join(format!("{key}.purge")), []);
        self.cleanup.store(true, Ordering::Release);
        let path = dir.join(format!("{key}.dpapi"));
        match std::fs::remove_file(path) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err("Не удалось удалить защищённую запись Exchange.".into()),
        }
        marked.map_err(|_| "Не удалось запланировать очистку локальной копии Exchange.".into())
    }
}

pub struct UpdatePause<'a> {
    bridge: &'a Bridge,
    _enrollment: tokio::sync::MutexGuard<'a, ()>,
}

impl Drop for UpdatePause<'_> {
    fn drop(&mut self) {
        self.bridge.pause.store(false, Ordering::Release);
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    email: String,
    display_name: Option<String>,
    username: String,
    password: String,
    protocol: String,
    server: String,
}

#[derive(Deserialize)]
struct Reply {
    key: Option<String>,
    token: Option<String>,
    error: Option<String>,
}

fn enroll(exe: PathBuf, setup: Setup) -> Result<(String, AddPasswordAccountArgs), String> {
    let fail = "Exchange не подтвердил вход. Проверьте протокол, сервер, логин и пароль.";
    let mut child = command(&exe, "configure")
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| fail)?;
    if let Some(mut pipe) = child.stdin.take() {
        serde_json::to_writer(&mut pipe, &setup).map_err(|_| fail)?;
    }
    let start = std::time::Instant::now();
    while child.try_wait().map_err(|_| fail)?.is_none() {
        if start.elapsed() > Duration::from_secs(120) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Сервер Exchange не ответил вовремя.".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let out = child.wait_with_output().map_err(|_| fail)?;
    let response: Reply = serde_json::from_slice(&out.stdout).map_err(|_| fail)?;
    match response.error.as_deref() {
        Some("server") => return Err("Проверьте HTTPS-адрес сервера Exchange.".into()),
        Some("certificate") => return Err("Не удалось проверить сертификат Exchange.".into()),
        Some(_) => return Err(fail.into()),
        None => (),
    }
    let key = response.key.filter(|s| valid_key(s)).ok_or(fail)?;
    let args = AddPasswordAccountArgs {
        email: setup.email,
        display_name: setup.display_name,
        username: format!("mostmail-{key}"),
        password: response.token.ok_or(fail)?,
        imap_host: "127.0.0.1".into(),
        imap_port: comail_core::models::EXCHANGE_IMAP_PORT,
        smtp_host: "127.0.0.1".into(),
        smtp_port: comail_core::models::EXCHANGE_SMTP_PORT,
    };
    Ok((key, args))
}

#[tauri::command]
pub async fn add_exchange_account(
    state: State<'_, AppState>,
    bridge: State<'_, Bridge>,
    args: Setup,
) -> Result<Account, String> {
    let _guard = bridge.enrollment.lock().await;
    if !cfg!(windows) || !bridge.exe.is_file() {
        return Err("В этой сборке отсутствует модуль Exchange для Windows.".into());
    }
    let root = root()?;
    if state
        .core
        .list_accounts()
        .await
        .map_err(|e| e.to_string())?
        .iter()
        .any(|a| a.email.eq_ignore_ascii_case(&args.email))
    {
        return Err("Ящик с этим адресом уже подключён.".into());
    }
    let exe = bridge.exe.clone();
    let (key, credentials) = tauri::async_runtime::spawn_blocking(move || enroll(exe, args))
        .await
        .map_err(|_| "Exchange setup failed")??;
    bridge.keys.lock().unwrap().insert(key.clone());
    let ready = root.join(format!("{key}.ready"));
    let result = async {
        for _ in 0..160 {
            if ready.is_file() {
                return state
                    .core
                    .add_account_password(credentials)
                    .await
                    .map_err(|_| "Не удалось подключить локальный модуль Exchange.".to_string());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Err("Модуль Exchange не запустился. Проверьте доступность локальных портов.".into())
    }
    .await;
    if result.is_err() {
        bridge.forget(&key)?
    }
    result
}

pub async fn remove(core: &Core, bridge: &Bridge, id: i64) -> Result<(), String> {
    let _guard = bridge.enrollment.lock().await;
    let cfg = core
        .db
        .read(move |db| accounts::get_config(db, id))
        .await
        .map_err(|e| e.to_string())?;
    core.remove_account(id).await.map_err(|e| e.to_string())?;
    if let Some(key) = cfg.as_ref().and_then(account_key) {
        bridge.forget(&key)?
    }
    Ok(())
}

#[tauri::command]
pub async fn mostmail_status(state: State<'_, AppState>) -> Result<Vec<MostMailStatus>, String> {
    let Ok(dir) = root() else { return Ok(vec![]) };
    let cfgs = state
        .core
        .db
        .read(|db| accounts::list_configs(db))
        .await
        .map_err(|e| e.to_string())?;
    Ok(cfgs
        .iter()
        .filter_map(|cfg| {
            let key = account_key(cfg)?;
            let mut status = std::fs::read(dir.join(format!("{key}-status.json")))
                .ok()
                .and_then(|s| serde_json::from_slice::<MostMailStatus>(&s).ok())
                .unwrap_or_else(|| MostMailStatus {
                    account: String::new(),
                    ready: false,
                    error: Some("unavailable".into()),
                    checked_at: String::new(),
                    body_delayed: false,
                });
            status.account = cfg.email.clone();
            Some(status)
        })
        .collect())
}
