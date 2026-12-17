use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{broadcast, oneshot, Mutex as AsyncMutex};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerOptions {
    pub executable: String,
    pub prefix: Vec<String>,
    pub data_dir: PathBuf,
}

#[derive(Clone, Debug)]
pub struct WorkerError {
    pub message: String,
    pub validation: Option<Value>,
}

impl fmt::Display for WorkerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl WorkerError {
    pub fn plain(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            validation: None,
        }
    }
}

#[derive(Deserialize)]
struct WorkerReply {
    ok: bool,
    result: Option<Value>,
    error: Option<String>,
    validation: Option<Value>,
}

pub fn worker_for(
    is_packaged: bool,
    resources_dir: &Path,
    root_dir: &Path,
    data_dir: &Path,
) -> WorkerOptions {
    if is_packaged {
        let exe = resources_dir
            .join("gateway")
            .join("codex-mobile-gateway.exe");
        WorkerOptions {
            executable: exe.to_string_lossy().into_owned(),
            prefix: Vec::new(),
            data_dir: data_dir.to_path_buf(),
        }
    } else {
        let exe = std::env::var("CMB_PYTHON")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "python".to_string());
        let desktop_py = root_dir.join("desktop.py");
        WorkerOptions {
            executable: exe,
            prefix: vec!["-B".to_string(), desktop_py.to_string_lossy().into_owned()],
            data_dir: data_dir.to_path_buf(),
        }
    }
}

pub fn allowed_action(action: &str) -> bool {
    matches!(
        action,
        "tailscale-setup"
            | "read-credentials"
            | "server-setup"
            | "connection-credentials"
            | "snapshot"
            | "cloud-status"
            | "save"
            | "start"
            | "stop"
            | "logs"
            | "test-notification"
            | "webhook-endpoint"
            | "network-settings"
            | "network-adaptation"
            | "deployment"
            | "export-deployment"
            | "check-entry"
            | "devices"
            | "pairing"
            | "account"
            | "accounts"
            | "cli-access"
            | "harness"
            | "desktop-sessions"
            | "auth-settings"
            | "startup-settings"
            | "notification-settings"
            | "notification-watches"
            | "transfer-settings"
            | "update-preflight"
            | "update-stop-blockers"
            | "update-prepare"
            | "update-backup"
    )
}

fn action_timeout(action: &str) -> Duration {
    let secs = match action {
        "server-setup" => 300,
        "update-prepare" => 180,
        "cloud" | "network-settings" | "account" | "accounts" | "cli-access" | "harness"
        | "desktop-sessions" => 150,
        "connection-credentials" | "update-stop-blockers" => 60,
        "notification-watches" => 45,
        _ => 25,
    };
    Duration::from_secs(secs)
}

fn spawn_gateway_command(
    options: &WorkerOptions,
    subcommand: &str,
) -> Result<Child, WorkerError> {
    let mut cmd = Command::new(&options.executable);
    for arg in &options.prefix {
        cmd.arg(arg);
    }
    cmd.arg(subcommand)
        .arg("--data-dir")
        .arg(&options.data_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);
    cmd.spawn()
        .map_err(|e| WorkerError::plain(format!("无法启动网关运行时：{}", e)))
}

fn parse_worker_line(line: &str) -> Result<Value, WorkerError> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err(WorkerError::plain(
            "网关运行时未返回结果，请检查日志或重新安装应用",
        ));
    }
    let reply: WorkerReply = serde_json::from_str(trimmed)
        .map_err(|_| WorkerError::plain(trimmed.to_string()))?;
    if reply.ok {
        Ok(reply.result.unwrap_or(Value::Null))
    } else {
        Err(WorkerError {
            message: reply
                .error
                .unwrap_or_else(|| "未知错误".to_string()),
            validation: reply.validation,
        })
    }
}

pub async fn run_worker(
    options: &WorkerOptions,
    action: &str,
    payload: Option<Value>,
) -> Result<Value, WorkerError> {
    if !allowed_action(action) {
        return Err(WorkerError::plain("未知操作"));
    }
    let opts = options.clone();
    let act = action.to_string();
    let timeout = action_timeout(action);
    let stdin_bytes = match payload {
        None | Some(Value::Null) => String::new(),
        Some(v) => serde_json::to_string(&v).map_err(|e| WorkerError::plain(e.to_string()))?,
    };

    let mut child = spawn_gateway_command(&opts, &act)?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_bytes.as_bytes());
        let _ = stdin.flush();
    }

    let (tx, rx) = oneshot::channel();
    let child_arc = Arc::new(StdMutex::new(Some(child)));
    let wait_arc = Arc::clone(&child_arc);
    std::thread::spawn(move || {
        let took = wait_arc.lock().ok().and_then(|mut guard| guard.take());
        let res = match took {
            Some(c) => c.wait_with_output(),
            None => Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "worker missing",
            )),
        };
        let _ = tx.send(res);
    });

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(Ok(out))) => {
            let text = String::from_utf8_lossy(&out.stdout);
            parse_worker_line(&text)
        }
        Ok(Ok(Err(e))) => Err(WorkerError::plain(format!("无法启动网关运行时：{}", e))),
        Ok(Err(_)) => Err(WorkerError::plain(
            "网关运行时未返回结果，请检查日志或重新安装应用",
        )),
        Err(_) => {
            if let Ok(mut guard) = child_arc.lock() {
                if let Some(ref mut c) = *guard {
                    let _ = c.kill();
                }
            }
            Err(WorkerError::plain("本地操作超时，请检查运行日志"))
        }
    }
}

// ============================================================================
// Persistent SnapshotWorker (`snapshot-stream`)
// ============================================================================

#[derive(Deserialize)]
struct StreamReply {
    action: Option<String>,
    ok: Option<bool>,
    result: Option<Value>,
    error: Option<String>,
    validation: Option<Value>,
}

type PendingSnapshotMap =
    Arc<StdMutex<HashMap<String, Vec<oneshot::Sender<Result<Value, WorkerError>>>>>>;

struct SnapshotProcess {
    key: WorkerOptions,
    stdin: ChildStdin,
    child: Arc<StdMutex<Option<Child>>>,
    pending: PendingSnapshotMap,
    alive: Arc<std::sync::atomic::AtomicBool>,
}

impl SnapshotProcess {
    fn kill(&self, reason: &str) {
        self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut c) = guard.take() {
                let _ = c.kill();
            }
        }
        if let Ok(mut map) = self.pending.lock() {
            for (_, waiters) in map.drain() {
                for tx in waiters {
                    let _ = tx.send(Err(WorkerError::plain(reason)));
                }
            }
        }
    }
}

pub struct SnapshotWorker {
    inner: StdMutex<Option<SnapshotProcess>>,
}

impl SnapshotWorker {
    pub fn new() -> Self {
        Self {
            inner: StdMutex::new(None),
        }
    }

    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(proc) = guard.take() {
                proc.kill("状态查询已关闭");
            }
        }
    }

    pub fn prepare(&self, options: &WorkerOptions) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Some(ref existing) = *guard {
            if existing.key == *options
                && existing.alive.load(std::sync::atomic::Ordering::SeqCst)
            {
                return;
            }
        }
        if let Some(old) = guard.take() {
            old.kill("状态查询已关闭");
        }
        if let Ok(proc) = Self::spawn_process(options) {
            *guard = Some(proc);
        }
    }

    fn spawn_process(options: &WorkerOptions) -> Result<SnapshotProcess, WorkerError> {
        let mut child = spawn_gateway_command(options, "snapshot-stream")?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| WorkerError::plain("snapshot stdin missing"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| WorkerError::plain("snapshot stdout missing"))?;
        let _stderr = child.stderr.take();

        let pending: PendingSnapshotMap = Arc::new(StdMutex::new(HashMap::new()));
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let child_arc = Arc::new(StdMutex::new(Some(child)));

        let pending_reader = Arc::clone(&pending);
        let alive_reader = Arc::clone(&alive);
        let child_reader = Arc::clone(&child_arc);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let parsed: Result<StreamReply, _> = serde_json::from_str(line.trim());
                        match parsed {
                            Ok(reply) => {
                                let action = match reply.action {
                                    Some(a) => a,
                                    None => {
                                        break;
                                    }
                                };
                                let waiters = pending_reader
                                    .lock()
                                    .ok()
                                    .and_then(|mut m| m.remove(&action));
                                if let Some(list) = waiters {
                                    let outcome = if reply.ok == Some(true) {
                                        Ok(reply.result.unwrap_or(Value::Null))
                                    } else {
                                        Err(WorkerError {
                                            message: reply
                                                .error
                                                .unwrap_or_else(|| "状态查询失败".to_string()),
                                            validation: reply.validation,
                                        })
                                    };
                                    for tx in list {
                                        let _ = tx.send(outcome.clone());
                                    }
                                }
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
            alive_reader.store(false, std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut guard) = child_reader.lock() {
                if let Some(mut c) = guard.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
            if let Ok(mut map) = pending_reader.lock() {
                for (_, waiters) in map.drain() {
                    for tx in waiters {
                        let _ = tx.send(Err(WorkerError::plain("状态查询进程已退出")));
                    }
                }
            }
        });

        Ok(SnapshotProcess {
            key: options.clone(),
            stdin,
            child: child_arc,
            pending,
            alive,
        })
    }

    pub async fn read(
        &self,
        options: &WorkerOptions,
        action: &str,
    ) -> Result<Value, WorkerError> {
        let rx = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| WorkerError::plain("状态查询锁不可用"))?;
            let need_spawn = match *guard {
                Some(ref p) => {
                    p.key != *options || !p.alive.load(std::sync::atomic::Ordering::SeqCst)
                }
                None => true,
            };
            if need_spawn {
                if let Some(old) = guard.take() {
                    old.kill("状态查询已关闭");
                }
                *guard = Some(Self::spawn_process(options)?);
            }
            let proc = guard.as_mut().unwrap();
            let (tx, rx) = oneshot::channel();
            let mut send_req = false;
            if let Ok(mut map) = proc.pending.lock() {
                let entry = map.entry(action.to_string()).or_default();
                if entry.is_empty() {
                    send_req = true;
                }
                entry.push(tx);
            }
            if send_req {
                let line = format!("{}\n", json!({ "action": action }));
                if proc.stdin.write_all(line.as_bytes()).is_err() || proc.stdin.flush().is_err() {
                    let broken = guard.take();
                    if let Some(b) = broken {
                        b.kill("状态查询进程已退出");
                    }
                    return Err(WorkerError::plain("状态查询进程已退出"));
                }
            }
            rx
        };

        match tokio::time::timeout(Duration::from_secs(25), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(WorkerError::plain("状态查询进程已退出")),
            Err(_) => {
                self.close();
                Err(WorkerError::plain("状态查询超时"))
            }
        }
    }
}

// ============================================================================
// Persistent ManagementWorker (`management-stream`)
// ============================================================================

struct ManagementProcess {
    key: WorkerOptions,
    stdin: Option<ChildStdin>,
    pending: Arc<StdMutex<Option<oneshot::Sender<Result<Value, WorkerError>>>>>,
    alive: Arc<std::sync::atomic::AtomicBool>,
    exit_tx: broadcast::Sender<()>,
}

impl ManagementProcess {
    fn retire(&mut self) {
        // Dropping stdin closes the pipe cleanly so Python finishes any accepted in-flight mutation.
        self.stdin.take();
    }
}

pub struct ManagementWorker {
    queue_lock: AsyncMutex<()>,
    inner: StdMutex<Option<ManagementProcess>>,
    generation: std::sync::atomic::AtomicU64,
}

impl ManagementWorker {
    pub fn new() -> Self {
        Self {
            queue_lock: AsyncMutex::new(()),
            inner: StdMutex::new(None),
            generation: std::sync::atomic::AtomicU64::new(0),
        }
    }

    pub fn close(&self) {
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(ref mut proc) = *guard {
                if let Ok(mut p) = proc.pending.lock() {
                    if let Some(tx) = p.take() {
                        let _ = tx.send(Err(WorkerError::plain("本机管理已关闭")));
                    }
                }
                proc.retire();
            }
        }
    }

    pub fn prepare(&self, options: &WorkerOptions) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Some(ref proc) = *guard {
            if proc.key == *options
                && proc.stdin.is_some()
                && proc.alive.load(std::sync::atomic::Ordering::SeqCst)
            {
                return;
            }
        }
        if guard.is_none() || !guard.as_ref().unwrap().alive.load(std::sync::atomic::Ordering::SeqCst) {
            if let Ok(proc) = Self::spawn_process(options) {
                *guard = Some(proc);
            }
        }
    }

    fn spawn_process(options: &WorkerOptions) -> Result<ManagementProcess, WorkerError> {
        let mut child = spawn_gateway_command(options, "management-stream")?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| WorkerError::plain("management stdin missing"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| WorkerError::plain("management stdout missing"))?;
        let _stderr = child.stderr.take();

        let pending: Arc<StdMutex<Option<oneshot::Sender<Result<Value, WorkerError>>>>> =
            Arc::new(StdMutex::new(None));
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let (exit_tx, _) = broadcast::channel(4);

        let pending_reader = Arc::clone(&pending);
        let alive_reader = Arc::clone(&alive);
        let exit_reader = exit_tx.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let outcome = parse_worker_line(&line);
                        if let Ok(mut slot) = pending_reader.lock() {
                            if let Some(tx) = slot.take() {
                                let _ = tx.send(outcome);
                            }
                        }
                    }
                }
            }
            alive_reader.store(false, std::sync::atomic::Ordering::SeqCst);
            let _ = child.wait();
            if let Ok(mut slot) = pending_reader.lock() {
                if let Some(tx) = slot.take() {
                    let _ = tx.send(Err(WorkerError::plain("本机管理进程已退出")));
                }
            }
            let _ = exit_reader.send(());
        });

        Ok(ManagementProcess {
            key: options.clone(),
            stdin: Some(stdin),
            pending,
            alive,
            exit_tx,
        })
    }

    pub async fn call(
        &self,
        options: &WorkerOptions,
        action: &str,
        payload: Option<Value>,
    ) -> Result<Value, WorkerError> {
        let epoch = self.generation.load(std::sync::atomic::Ordering::SeqCst);
        // Queue guard serializes all mutations matching controller.cjs `queue.then(...)`.
        let _queue_guard = self.queue_lock.lock().await;

        loop {
            if self.generation.load(std::sync::atomic::Ordering::SeqCst) != epoch {
                return Err(WorkerError::plain("本机管理已关闭"));
            }
            let wait_rx = {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| WorkerError::plain("本机管理锁不可用"))?;
                if let Some(ref mut proc) = *guard {
                    if !proc.alive.load(std::sync::atomic::Ordering::SeqCst) {
                        *guard = None;
                        None
                    } else if proc.key != *options || proc.stdin.is_none() {
                        proc.retire();
                        Some(proc.exit_tx.subscribe())
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(mut rx) = wait_rx {
                let _ = rx.recv().await;
                continue;
            }
            break;
        }

        if self.generation.load(std::sync::atomic::Ordering::SeqCst) != epoch {
            return Err(WorkerError::plain("本机管理已关闭"));
        }

        let rx = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| WorkerError::plain("本机管理锁不可用"))?;
            if guard.is_none() {
                *guard = Some(Self::spawn_process(options)?);
            }
            let proc = guard.as_mut().unwrap();
            let (tx, rx) = oneshot::channel();
            if let Ok(mut slot) = proc.pending.lock() {
                *slot = Some(tx);
            }
            let req = match payload {
                None | Some(Value::Null) => json!({ "action": action }),
                Some(v) => json!({ "action": action, "payload": v }),
            };
            let line = format!("{req}\n");
            let write_ok = match proc.stdin.as_mut() {
                Some(s) => s.write_all(line.as_bytes()).is_ok() && s.flush().is_ok(),
                None => false,
            };
            if !write_ok {
                if let Ok(mut slot) = proc.pending.lock() {
                    slot.take();
                }
                proc.retire();
                return Err(WorkerError::plain("本机管理进程已退出"));
            }
            rx
        };

        // Keep queue_lock held until either response arrives OR 150s timeout elapses (never replay).
        match tokio::time::timeout(Duration::from_secs(150), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(WorkerError::plain("本机管理进程已退出")),
            Err(_) => {
                if let Ok(guard) = self.inner.lock() {
                    if let Some(ref proc) = *guard {
                        if let Ok(mut slot) = proc.pending.lock() {
                            slot.take();
                        }
                    }
                }
                Err(WorkerError::plain("本机操作超时，请刷新状态确认结果"))
            }
        }
    }
}

#[allow(dead_code)]
#[derive(Clone, Serialize)]
pub struct PendingSummary {
    pub queued: usize,
    pub _dummy: VecDeque<()>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_for_resolves_packaged_and_dev_paths() {
        let packaged = worker_for(
            true,
            Path::new(r"C:\Program Files\Codex Mobile Bridge\resources"),
            Path::new(r"E:\repo"),
            Path::new(r"C:\data"),
        );
        assert_eq!(
            packaged.executable,
            r"C:\Program Files\Codex Mobile Bridge\resources\gateway\codex-mobile-gateway.exe"
        );
        assert!(packaged.prefix.is_empty());

        let dev = worker_for(false, Path::new(""), Path::new(r"E:\repo"), Path::new(r"E:\data"));
        assert_eq!(dev.prefix, vec!["-B", r"E:\repo\desktop.py"]);
    }

    #[test]
    fn allowed_action_rejects_arbitrary_commands() {
        assert!(allowed_action("snapshot"));
        assert!(allowed_action("update-prepare"));
        assert!(!allowed_action("shell"));
        assert!(!allowed_action("cmd"));
    }
}
