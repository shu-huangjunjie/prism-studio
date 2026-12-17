//! Native Windows real-time directory watcher (`ReadDirectoryChangesW` + Overlapped I/O)
//! for PrismStudio workspaces. Automatically notifies the frontend when files or folders
//! are created, moved, renamed, or deleted externally (e.g. in Windows Explorer or CLI).

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, WebviewWindow};

use super::paths::normalize_windows_path;

pub const WORKSPACE_FS_CHANGED_EVENT: &str = "workspace-fs-changed";
pub const WORKSPACE_FILE_MODIFIED_EVENT: &str = "workspace-file-modified";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFsChangedEvent {
    pub root_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileModifiedEvent {
    pub root_path: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Default)]
struct WatchBatch {
    tree_changed: bool,
    modified_paths: Vec<String>,
}

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(260);
const MAX_COALESCE_WINDOW: Duration = Duration::from_millis(800);
const MAX_WATCHED_ROOTS: usize = 16;

/// Returns true when a relative path inside a watched workspace should trigger
/// a file-tree refresh. Filters out high-churn build/VCS/dependency caches.
pub fn should_notify_relative_path(rel_path: &str) -> bool {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return true;
    }
    let segments: Vec<&str> = trimmed
        .split(['\\', '/'])
        .filter(|s| !s.is_empty())
        .collect();
    for (idx, segment) in segments.iter().enumerate() {
        let is_last = idx + 1 == segments.len();
        let lower = segment.to_ascii_lowercase();
        if is_last && segment.starts_with("~$") {
            return false;
        }
        if segment.starts_with('.') {
            if !is_last
                || matches!(
                    lower.as_str(),
                    ".git" | ".venv" | ".idea" | ".vscode" | ".cargo" | ".playwright-mcp"
                )
            {
                return false;
            }
        }
        if matches!(
            lower.as_str(),
            "node_modules"
                | "target"
                | "dist"
                | "build"
                | "__pycache__"
                | "venv"
                | "releases"
                | "vcpkg_installed"
                | "site-packages"
        ) {
            return false;
        }
    }
    true
}

#[derive(Clone, Default)]
pub struct WorkspaceWatcherManager {
    active: Arc<Mutex<HashMap<String, ActiveWatch>>>,
}

struct ActiveWatch {
    #[cfg(windows)]
    signal: Arc<win_impl::StopSignal>,
    #[cfg(not(windows))]
    _stub: (),
}

impl ActiveWatch {
    fn stop(&self) {
        #[cfg(windows)]
        self.signal.trigger();
    }
}

impl Drop for ActiveWatch {
    fn drop(&mut self) {
        self.stop();
    }
}

impl WorkspaceWatcherManager {
    /// Synchronizes the watched workspace root set with the given paths.
    /// Removes stale watchers and spawns lightweight OS watchers for new roots.
    pub fn set_watched_roots(&self, window: WebviewWindow, roots: Vec<String>) -> Result<usize, String> {
        let mut desired: Vec<(String, String)> = Vec::new();
        let mut seen_keys = HashSet::new();

        for raw in roots {
            let cleaned = normalize_windows_path(&raw);
            if cleaned.is_empty() {
                continue;
            }
            let key = cleaned.to_ascii_lowercase();
            if seen_keys.contains(&key) {
                continue;
            }
            if !Path::new(&cleaned).is_dir() {
                continue;
            }
            seen_keys.insert(key.clone());
            desired.push((key, cleaned));
            if desired.len() >= MAX_WATCHED_ROOTS {
                break;
            }
        }

        let desired_keys: HashSet<String> = desired.iter().map(|(k, _)| k.clone()).collect();

        let mut guard = self
            .active
            .lock()
            .map_err(|_| "目录监听管理器锁定失败".to_string())?;

        // Drop watchers for roots that are no longer mounted.
        guard.retain(|k, _| desired_keys.contains(k));

        // Spawn watchers for newly mounted roots.
        for (key, root_path) in desired {
            if guard.contains_key(&key) {
                continue;
            }
            let emit_window = window.clone();
            let emit_root = root_path.clone();
            if let Ok(watch) = start_watch_thread(
                root_path,
                Arc::new(move |batch: WatchBatch| {
                    if batch.tree_changed {
                        let _ = emit_window.emit(
                            WORKSPACE_FS_CHANGED_EVENT,
                            WorkspaceFsChangedEvent {
                                root_path: emit_root.clone(),
                            },
                        );
                    }
                    if !batch.modified_paths.is_empty() || batch.tree_changed {
                        let _ = emit_window.emit(
                            WORKSPACE_FILE_MODIFIED_EVENT,
                            WorkspaceFileModifiedEvent {
                                root_path: emit_root.clone(),
                                paths: batch.modified_paths,
                            },
                        );
                    }
                }),
            ) {
                guard.insert(key, watch);
            }
        }

        Ok(guard.len())
    }

    pub fn stop_all(&self) {
        if let Ok(mut guard) = self.active.lock() {
            guard.clear();
        }
    }
}

fn start_watch_thread(
    root_path: String,
    on_change: Arc<dyn Fn(WatchBatch) + Send + Sync + 'static>,
) -> Result<ActiveWatch, String> {
    #[cfg(windows)]
    {
        let signal = win_impl::spawn_windows_watcher(root_path, on_change)?;
        Ok(ActiveWatch { signal })
    }
    #[cfg(not(windows))]
    {
        let _ = (root_path, on_change);
        Ok(ActiveWatch { _stub: () })
    }
}

#[cfg(windows)]
mod win_impl {
    use super::{
        normalize_windows_path, should_notify_relative_path, WatchBatch, DEBOUNCE_WINDOW,
        MAX_COALESCE_WINDOW,
    };
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Instant;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, HANDLE,
        INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadDirectoryChangesW, FILE_ACTION_ADDED, FILE_ACTION_MODIFIED,
        FILE_ACTION_REMOVED, FILE_ACTION_RENAMED_NEW_NAME, FILE_ACTION_RENAMED_OLD_NAME,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY,
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
        FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
    use windows::Win32::System::Threading::{
        CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects, INFINITE,
    };

    pub struct StopSignal {
        stopped: AtomicBool,
        event_raw: isize,
    }

    impl StopSignal {
        fn new() -> Result<Self, String> {
            let h = unsafe { CreateEventW(None, true, false, None) }
                .map_err(|e| format!("创建停止事件句柄失败：{e}"))?;
            Ok(Self {
                stopped: AtomicBool::new(false),
                event_raw: h.0 as isize,
            })
        }

        fn handle(&self) -> HANDLE {
            HANDLE(self.event_raw as *mut c_void)
        }

        pub fn is_stopped(&self) -> bool {
            self.stopped.load(Ordering::SeqCst)
        }

        pub fn trigger(&self) {
            if !self.stopped.swap(true, Ordering::SeqCst) {
                unsafe {
                    let _ = SetEvent(self.handle());
                }
            }
        }
    }

    impl Drop for StopSignal {
        fn drop(&mut self) {
            self.trigger();
            if self.event_raw != 0 {
                unsafe {
                    let _ = CloseHandle(self.handle());
                }
                self.event_raw = 0;
            }
        }
    }

    pub fn spawn_windows_watcher(
        root_path: String,
        on_change: Arc<dyn Fn(WatchBatch) + Send + Sync + 'static>,
    ) -> Result<Arc<StopSignal>, String> {
        let signal = Arc::new(StopSignal::new()?);
        let thread_signal = Arc::clone(&signal);

        std::thread::Builder::new()
            .name(format!("prism-watch-{}", root_path.len()))
            .spawn(move || {
                run_watch_loop(&root_path, &thread_signal, &on_change);
            })
            .map_err(|e| format!("无法启动目录监听线程：{e}"))?;

        Ok(signal)
    }

    fn parse_batch_changes(
        root_path: &str,
        buf: &[u32],
        bytes_transferred: u32,
        tree_changed: &mut bool,
        modified_paths: &mut HashSet<String>,
    ) -> bool {
        // 0 bytes means the kernel notification buffer overflowed (e.g. massive move/copy);
        // always trigger a full refresh in that case.
        if bytes_transferred == 0 {
            *tree_changed = true;
            return true;
        }
        let total = (bytes_transferred as usize).min(buf.len() * std::mem::size_of::<u32>());
        let base = buf.as_ptr() as *const u8;
        let header_size = std::mem::size_of::<FILE_NOTIFY_INFORMATION>();
        let filename_offset = std::mem::offset_of!(FILE_NOTIFY_INFORMATION, FileName);
        let mut offset = 0usize;
        let mut any_relevant = false;
        let trimmed_root = root_path.trim_end_matches('\\');

        while offset + header_size <= total {
            let info = unsafe { &*(base.add(offset) as *const FILE_NOTIFY_INFORMATION) };
            let name_bytes = info.FileNameLength as usize;
            if offset + filename_offset + name_bytes <= total {
                let name_u16_len = name_bytes / 2;
                let name_ptr = unsafe { base.add(offset + filename_offset) as *const u16 };
                let name_slice = unsafe { std::slice::from_raw_parts(name_ptr, name_u16_len) };
                let rel = String::from_utf16_lossy(name_slice);
                if should_notify_relative_path(&rel) {
                    any_relevant = true;
                    let action = info.Action;
                    let is_structure_event = matches!(
                        action,
                        FILE_ACTION_ADDED
                            | FILE_ACTION_REMOVED
                            | FILE_ACTION_RENAMED_OLD_NAME
                            | FILE_ACTION_RENAMED_NEW_NAME
                    );
                    if is_structure_event {
                        *tree_changed = true;
                    }
                    let is_content_event = matches!(
                        action,
                        FILE_ACTION_MODIFIED | FILE_ACTION_ADDED | FILE_ACTION_RENAMED_NEW_NAME
                    );
                    if is_content_event && modified_paths.len() < 64 {
                        let rel_clean = rel.trim_start_matches(['\\', '/']);
                        if !rel_clean.is_empty() {
                            let full = normalize_windows_path(&format!(
                                r"{}\{}",
                                trimmed_root, rel_clean
                            ));
                            modified_paths.insert(full);
                        }
                    }
                }
            } else {
                *tree_changed = true;
                any_relevant = true;
                break;
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            offset = offset.saturating_add(info.NextEntryOffset as usize);
        }
        any_relevant
    }

    fn issue_read(
        dir_handle: HANDLE,
        buf: &mut [u32],
        overlapped: &mut OVERLAPPED,
        io_event: HANDLE,
    ) -> Result<(), u32> {
        unsafe {
            let _ = ResetEvent(io_event);
            *overlapped = OVERLAPPED::default();
            overlapped.hEvent = io_event;

            let filter = FILE_NOTIFY_CHANGE_FILE_NAME
                | FILE_NOTIFY_CHANGE_DIR_NAME
                | FILE_NOTIFY_CHANGE_LAST_WRITE
                | FILE_NOTIFY_CHANGE_SIZE;
            let res = ReadDirectoryChangesW(
                dir_handle,
                buf.as_mut_ptr() as *mut c_void,
                (buf.len() * std::mem::size_of::<u32>()) as u32,
                true,
                filter,
                None,
                Some(overlapped as *mut OVERLAPPED),
                None,
            );
            match res {
                Ok(()) => Ok(()),
                Err(_) => {
                    let err = GetLastError();
                    if err == ERROR_IO_PENDING {
                        Ok(())
                    } else {
                        Err(err.0)
                    }
                }
            }
        }
    }

    fn run_watch_loop(
        root_path: &str,
        signal: &StopSignal,
        on_change: &Arc<dyn Fn(WatchBatch) + Send + Sync + 'static>,
    ) {
        let wide_path: Vec<u16> = Path::new(root_path)
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let dir_handle = match unsafe {
            CreateFileW(
                PCWSTR(wide_path.as_ptr()),
                FILE_LIST_DIRECTORY.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                None,
            )
        } {
            Ok(h) if h != INVALID_HANDLE_VALUE => h,
            _ => return,
        };

        let io_event = match unsafe { CreateEventW(None, true, false, None) } {
            Ok(h) => h,
            Err(_) => {
                unsafe {
                    let _ = CloseHandle(dir_handle);
                }
                return;
            }
        };

        // 64 KB aligned buffer (u32 ensures 4-byte alignment required by FILE_NOTIFY_INFORMATION)
        let mut buf = vec![0u32; 16 * 1024];
        let mut overlapped = OVERLAPPED::default();
        let mut io_pending = false;

        let mut pending_first: Option<Instant> = None;
        let mut pending_last: Option<Instant> = None;
        let mut pending_tree_changed = false;
        let mut pending_modified: HashSet<String> = HashSet::new();

        let flush_pending = |first: &mut Option<Instant>,
                             last: &mut Option<Instant>,
                             tree_changed: &mut bool,
                             modified: &mut HashSet<String>| {
            if first.is_some() {
                *first = None;
                *last = None;
                let batch = WatchBatch {
                    tree_changed: *tree_changed,
                    modified_paths: modified.drain().collect(),
                };
                *tree_changed = false;
                on_change(batch);
            }
        };

        if issue_read(dir_handle, &mut buf, &mut overlapped, io_event).is_ok() {
            io_pending = true;
        }

        let handles = [signal.handle(), io_event];

        while io_pending && !signal.is_stopped() {
            let timeout_ms: u32 = match (pending_first, pending_last) {
                (Some(first), Some(last)) => {
                    let now = Instant::now();
                    let debounce_rem = DEBOUNCE_WINDOW.saturating_sub(now.saturating_duration_since(last));
                    let max_rem = MAX_COALESCE_WINDOW.saturating_sub(now.saturating_duration_since(first));
                    let rem = debounce_rem.min(max_rem);
                    rem.as_millis().min(u32::MAX as u128) as u32
                }
                _ => INFINITE,
            };

            let wait_res = unsafe { WaitForMultipleObjects(&handles, false, timeout_ms) };

            if wait_res == WAIT_OBJECT_0 {
                // Stop requested
                break;
            }

            if wait_res == WAIT_TIMEOUT {
                flush_pending(
                    &mut pending_first,
                    &mut pending_last,
                    &mut pending_tree_changed,
                    &mut pending_modified,
                );
                continue;
            }

            if wait_res.0 == WAIT_OBJECT_0.0 + 1 {
                let mut bytes_transferred: u32 = 0;
                let ok = unsafe {
                    GetOverlappedResult(dir_handle, &overlapped, &mut bytes_transferred, false)
                };
                io_pending = false;

                match ok {
                    Ok(()) => {
                        if parse_batch_changes(
                            root_path,
                            &buf,
                            bytes_transferred,
                            &mut pending_tree_changed,
                            &mut pending_modified,
                        ) {
                            let now = Instant::now();
                            if pending_first.is_none() {
                                pending_first = Some(now);
                            }
                            pending_last = Some(now);
                        }
                        if signal.is_stopped() {
                            break;
                        }
                        if issue_read(dir_handle, &mut buf, &mut overlapped, io_event).is_ok() {
                            io_pending = true;
                        }
                        if let Some(first) = pending_first {
                            if first.elapsed() >= MAX_COALESCE_WINDOW {
                                flush_pending(
                                    &mut pending_first,
                                    &mut pending_last,
                                    &mut pending_tree_changed,
                                    &mut pending_modified,
                                );
                            }
                        }
                    }
                    Err(_) => {
                        let err = unsafe { GetLastError() };
                        if err == ERROR_OPERATION_ABORTED || signal.is_stopped() {
                            break;
                        }
                        // Root folder may have been moved/removed; notify once and exit cleanly.
                        on_change(WatchBatch {
                            tree_changed: true,
                            modified_paths: Vec::new(),
                        });
                        break;
                    }
                }
            } else {
                break;
            }
        }

        if io_pending {
            unsafe {
                let _ = CancelIoEx(dir_handle, Some(&overlapped as *const OVERLAPPED));
                let mut dummy: u32 = 0;
                let _ = GetOverlappedResult(dir_handle, &overlapped, &mut dummy, true);
            }
        }

        unsafe {
            let _ = CloseHandle(io_event);
            let _ = CloseHandle(dir_handle);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;

    #[test]
    fn filters_noisy_build_and_vcs_paths() {
        assert!(!should_notify_relative_path(r".git\index.lock"));
        assert!(!should_notify_relative_path(r"node_modules\react\index.js"));
        assert!(!should_notify_relative_path(r"src-tauri\target\debug\app.exe"));
        assert!(!should_notify_relative_path(r"backend\__pycache__\core.pyc"));
        assert!(!should_notify_relative_path(r"libs\vcpkg_installed\x64\a.dll"));

        assert!(should_notify_relative_path(r"legacy_archive"));
        assert!(should_notify_relative_path(r"legacy_archive\paper\fig1.png"));
        assert!(should_notify_relative_path(r"tundish_design_v2\run.py"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_watcher_detects_folder_reorganization_and_stops_cleanly() {
        let tmp_root = std::env::temp_dir().join(format!(
            "prism_watch_test_{}",
            uuid::Uuid::new_v4()
        ));
        let src_dir = tmp_root.join("paper");
        let dst_parent = tmp_root.join("legacy_archive");
        let git_dir = tmp_root.join(".git");
        std::fs::create_dir_all(&src_dir).expect("create src_dir");
        std::fs::create_dir_all(&git_dir).expect("create git_dir");

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_cb = Arc::clone(&hits);

        let watch = start_watch_thread(
            tmp_root.to_string_lossy().to_string(),
            Arc::new(move |batch: WatchBatch| {
                if batch.tree_changed {
                    hits_cb.fetch_add(1, Ordering::SeqCst);
                }
            }),
        )
        .expect("start watcher");

        // Give the watcher thread a brief moment to register ReadDirectoryChangesW
        std::thread::sleep(Duration::from_millis(80));

        // 1. Noise inside .git must be ignored
        std::fs::write(git_dir.join("index.lock"), b"lock").unwrap();
        std::thread::sleep(Duration::from_millis(420));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "changes strictly under .git must not trigger refresh"
        );

        // 2. Reorganizing folders (moving paper -> legacy_archive/paper) must trigger refresh
        std::fs::create_dir_all(&dst_parent).unwrap();
        std::fs::rename(&src_dir, dst_parent.join("paper")).unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        while hits.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(40));
        }
        assert!(
            hits.load(Ordering::SeqCst) >= 1,
            "folder reorganization must trigger workspace-fs-changed callback"
        );

        // 3. Stopping the watcher must release directory handles so temp dir removes cleanly
        drop(watch);
        std::thread::sleep(Duration::from_millis(80));
        std::fs::remove_dir_all(&tmp_root).expect("cleanup temp dir after watcher stopped");
    }

    #[cfg(windows)]
    #[test]
    fn windows_watcher_detects_in_place_markdown_edit_without_tree_rescan() {
        let tmp_root = std::env::temp_dir().join(format!(
            "prism_watch_md_edit_{}",
            uuid::Uuid::new_v4()
        ));
        let docs = tmp_root.join("docs");
        std::fs::create_dir_all(&docs).expect("create docs");
        let md_path = docs.join("notes.md");
        std::fs::write(&md_path, "# v1\ninitial").expect("seed md");

        let batches: Arc<Mutex<Vec<WatchBatch>>> = Arc::new(Mutex::new(Vec::new()));
        let batches_cb = Arc::clone(&batches);

        let watch = start_watch_thread(
            tmp_root.to_string_lossy().to_string(),
            Arc::new(move |batch: WatchBatch| {
                if let Ok(mut g) = batches_cb.lock() {
                    g.push(batch);
                }
            }),
        )
        .expect("start watcher");

        std::thread::sleep(Duration::from_millis(120));

        // Simulate an Agent modifying an existing .md file in-place
        std::fs::write(&md_path, "# v2\nupdated by agent").expect("edit md in place");

        let expected = normalize_windows_path(&md_path.to_string_lossy());
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut saw_modified = false;
        let mut saw_tree_rescan = false;
        while Instant::now() < deadline {
            if let Ok(g) = batches.lock() {
                for b in g.iter() {
                    if b.tree_changed {
                        saw_tree_rescan = true;
                    }
                    if b.modified_paths
                        .iter()
                        .any(|p| p.eq_ignore_ascii_case(&expected))
                    {
                        saw_modified = true;
                    }
                }
            }
            if saw_modified {
                break;
            }
            std::thread::sleep(Duration::from_millis(40));
        }

        assert!(
            saw_modified,
            "in-place edit of an existing Markdown file must emit workspace-file-modified with its exact path"
        );
        assert!(
            !saw_tree_rescan,
            "in-place content edit should not trigger unnecessary full directory tree rescans"
        );

        drop(watch);
        std::thread::sleep(Duration::from_millis(80));
        std::fs::remove_dir_all(&tmp_root).expect("cleanup temp dir");
    }
}
