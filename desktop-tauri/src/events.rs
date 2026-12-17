use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::win_system::process_alive;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum EventTopic {
    Snapshot,
    Clients,
    Accounts,
    Pairing,
    Directory,
    Update,
    Cloudflared,
}

fn is_snapshot_file(name: &str) -> bool {
    if matches!(
        name,
        "config.json"
            | "desktop.json"
            | "gateway-control.json"
            | "network-status.json"
            | "network-adaptation.json"
            | "cloudflare-status.json"
            | "首次登录.txt"
            | "外网地址.txt"
            | "notifications.json"
            | "notification-watches.json"
            | "notification-status.json"
            | "security-notifications.json"
            | "address-notifications.json"
            | "desktop-update-result.json"
            | "cloud-account.json"
            | "cloud-profiles.json"
            | "cloud-entitlement.json"
            | "cloud-status.json"
            | "cloud-status-event.json"
            | "cloud-access.json"
            | "cloud-bindings.json"
            | "cloud-web-access.json"
    ) {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("ssh-status") {
        if rest == ".json" {
            return true;
        }
        if let Some(mid) = rest.strip_prefix('-').and_then(|s| s.strip_suffix(".json")) {
            return !mid.is_empty()
                && mid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        }
    }
    false
}

fn is_directory_file(name: &str) -> bool {
    matches!(
        name,
        "cloud-directory-event.json"
            | "cloud-device-proofs.json"
            | "cloud-account.json"
            | "cloud-profiles.json"
    )
}

fn is_client_file(name: &str) -> bool {
    matches!(name, "settings.json" | "settings.user.json" | "gateway-control.json")
}

struct EventsInner {
    generation: u64,
    pending: BTreeSet<EventTopic>,
    completed: BTreeSet<EventTopic>,
    batch_scheduled: bool,
    completion_scheduled: bool,
    watched_pid: Option<u32>,
    retry_delay_ms: u64,
    retry_scheduled: bool,
    watcher: Option<RecommendedWatcher>,
    deliver: Arc<dyn Fn(Vec<EventTopic>) + Send + Sync>,
}

pub struct DesktopEvents {
    inner: Arc<Mutex<EventsInner>>,
}

impl DesktopEvents {
    pub fn new(deliver: Arc<dyn Fn(Vec<EventTopic>) + Send + Sync>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(EventsInner {
                generation: 0,
                pending: BTreeSet::new(),
                completed: BTreeSet::new(),
                batch_scheduled: false,
                completion_scheduled: false,
                watched_pid: None,
                retry_delay_ms: 1000,
                retry_scheduled: false,
                watcher: None,
                deliver,
            })),
        }
    }

    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.generation += 1;
            guard.watcher.take();
            guard.watched_pid = None;
            guard.pending.clear();
            guard.completed.clear();
            guard.batch_scheduled = false;
            guard.completion_scheduled = false;
            guard.retry_scheduled = false;
            guard.retry_delay_ms = 1000;
        }
    }

    pub fn publish(&self, topics: &[EventTopic]) {
        Self::publish_inner(&self.inner, topics);
    }

    fn publish_inner(inner: &Arc<Mutex<EventsInner>>, topics: &[EventTopic]) {
        let mut guard = match inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        for t in topics {
            guard.pending.insert(t.clone());
        }
        if guard.pending.is_empty() || guard.batch_scheduled {
            return;
        }
        guard.batch_scheduled = true;
        let gen = guard.generation;
        let cloned = Arc::clone(inner);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(75));
            let (deliver, batch) = {
                let mut g = match cloned.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if g.generation != gen || !g.batch_scheduled {
                    return;
                }
                g.batch_scheduled = false;
                let items: Vec<EventTopic> = g.pending.iter().cloned().collect();
                g.pending.clear();
                (Arc::clone(&g.deliver), items)
            };
            if !batch.is_empty() {
                deliver(batch);
            }
        });
    }

    fn publish_completion(inner: &Arc<Mutex<EventsInner>>, topic: EventTopic) {
        let mut guard = match inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        guard.completed.insert(topic);
        if guard.completion_scheduled {
            return;
        }
        guard.completion_scheduled = true;
        let gen = guard.generation;
        let cloned = Arc::clone(inner);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            let (deliver, batch) = {
                let mut g = match cloned.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if g.generation != gen || !g.completion_scheduled {
                    return;
                }
                g.completion_scheduled = false;
                let items: Vec<EventTopic> = g.completed.iter().cloned().collect();
                for item in &items {
                    g.pending.remove(item);
                }
                g.completed.clear();
                (Arc::clone(&g.deliver), items)
            };
            if !batch.is_empty() {
                deliver(batch);
            }
        });
    }

    pub fn snapshot_ready(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.retry_scheduled = false;
            guard.retry_delay_ms = 1000;
        }
    }

    pub fn retry_snapshot(&self) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if guard.retry_scheduled {
            return;
        }
        guard.retry_scheduled = true;
        let delay = guard.retry_delay_ms;
        guard.retry_delay_ms = (delay * 2).min(30_000);
        let gen = guard.generation;
        let cloned = Arc::clone(&self.inner);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(delay));
            {
                let mut g = match cloned.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if g.generation != gen || !g.retry_scheduled {
                    return;
                }
                g.retry_scheduled = false;
            }
            Self::publish_inner(&cloned, &[EventTopic::Snapshot]);
        });
    }

    pub fn monitor(&self, pid: Option<u32>) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let valid = pid.filter(|&p| p > 0);
        if guard.watched_pid == valid {
            return;
        }
        guard.watched_pid = valid;
        let Some(target_pid) = valid else { return };
        let gen = guard.generation;
        let cloned = Arc::clone(&self.inner);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(10));
            let still_watching = {
                let g = match cloned.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                g.generation == gen && g.watched_pid == Some(target_pid)
            };
            if !still_watching {
                return;
            }
            if !process_alive(target_pid) {
                {
                    let mut g = match cloned.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    if g.generation != gen || g.watched_pid != Some(target_pid) {
                        return;
                    }
                    g.watched_pid = None;
                }
                Self::publish_inner(&cloned, &[EventTopic::Snapshot, EventTopic::Clients]);
                return;
            }
        });
    }

    pub fn follow(&self, directory: &Path) {
        self.close();
        let dir = PathBuf::from(directory);
        let _ = std::fs::create_dir_all(&dir);
        let (gen, inner_clone) = {
            let mut guard = match self.inner.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            guard.generation += 1;
            (guard.generation, Arc::clone(&self.inner))
        };

        let watcher_res = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                let Ok(event) = res else { return };
                {
                    let g = match inner_clone.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    if g.generation != gen {
                        return;
                    }
                }
                let mut topics = Vec::new();
                for path in event.paths {
                    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if file_name == "client-status-event.json" {
                        Self::publish_completion(&inner_clone, EventTopic::Clients);
                        continue;
                    }
                    if file_name == "account-status-event.json" {
                        Self::publish_completion(&inner_clone, EventTopic::Accounts);
                        continue;
                    }
                    if is_snapshot_file(file_name) {
                        topics.push(EventTopic::Snapshot);
                    }
                    if is_client_file(file_name) {
                        topics.push(EventTopic::Clients);
                    }
                    if is_directory_file(file_name) {
                        topics.push(EventTopic::Directory);
                    }
                    if file_name == "cloud-device-proofs.json" {
                        topics.push(EventTopic::Pairing);
                    }
                }
                if !topics.is_empty() {
                    Self::publish_inner(&inner_clone, &topics);
                }
            },
            Config::default(),
        );

        if let Ok(mut watcher) = watcher_res {
            if watcher.watch(&dir, RecursiveMode::NonRecursive).is_ok() {
                if let Ok(mut guard) = self.inner.lock() {
                    if guard.generation == gen {
                        guard.watcher = Some(watcher);
                    }
                }
            }
        }
        self.publish(&[EventTopic::Snapshot, EventTopic::Clients]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_snapshot_client_and_directory_files() {
        assert!(is_snapshot_file("config.json"));
        assert!(is_snapshot_file("ssh-status-abc123.json"));
        assert!(!is_snapshot_file("ssh-status-.json"));
        assert!(is_client_file("settings.json"));
        assert!(is_directory_file("cloud-profiles.json"));
    }
}
