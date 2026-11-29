use std::process::Command;

use super::process_util::{any_running, stop_processes, wait_until};
use super::quick_launch::{detect_t3code_app, open_shell_uri};

pub const PROCESS_NAMES: &[&str] = &["T3 Code (Beta).exe", "T3 Code.exe", "t3code.exe"];

pub struct T3CodeClientController;

impl T3CodeClientController {
    pub fn new() -> Self {
        Self
    }

    pub fn is_running(&self) -> bool {
        any_running(PROCESS_NAMES)
    }

    pub fn stop(&self, timeout_s: f64) -> Result<bool, String> {
        stop_processes(PROCESS_NAMES, timeout_s, "T3 Code 进程")
    }

    pub fn start(&self, timeout_s: f64) -> Result<(), String> {
        if let Some(exe_path) = detect_t3code_app() {
            Command::new(exe_path)
                .spawn()
                .map_err(|e| format!("启动 T3 Code 失败：{}", e))?;
        } else {
            open_shell_uri("t3code://", "T3 Code")?;
        }
        wait_until(timeout_s, || self.is_running());
        Ok(())
    }
}
