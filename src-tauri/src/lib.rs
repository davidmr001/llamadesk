use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct ServerConfig {
    pub binary: String,
    pub model: String,
    pub model_alias: String,
    pub mmproj: String,
    pub draft_model: String,
    pub spec_type: String,
    pub spec_draft_n_max: u32,
    pub ctx_size: u32,
    pub n_gpu_layers: i32,
    pub flash_attn: String,
    pub cache_type_k: String,
    pub cache_type_v: String,
    pub host: String,
    pub port: u16,
    pub api_key: String,
    pub parallel: u32,
    pub jinja: bool,
    pub reasoning_effort: String,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub top_k: Option<i32>,
    pub extra_args: String,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            binary: String::new(),
            model: String::new(),
            model_alias: String::new(),
            mmproj: String::new(),
            draft_model: String::new(),
            spec_type: "none".to_string(),
            spec_draft_n_max: 15,
            ctx_size: 32768,
            n_gpu_layers: 99,
            flash_attn: "on".to_string(),
            cache_type_k: "q8_0".to_string(),
            cache_type_v: "q8_0".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            api_key: String::new(),
            parallel: 1,
            jinja: true,
            reasoning_effort: "default".to_string(),
            temperature: None,
            top_p: None,
            top_k: None,
            extra_args: String::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    pub name: String,
    pub config: ServerConfig,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AppStateFile {
    pub config: Option<ServerConfig>,
    pub presets: Vec<Preset>,
    pub model_dir: Option<String>,
    pub repo_endpoint: Option<String>,
    pub download_dir: Option<String>,
    pub theme: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub id: u64,
    pub stream: String,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExitPayload {
    pub code: Option<i32>,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub pid: u32,
    pub url: String,
    pub command: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub running: bool,
    pub pid: Option<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommandPreview {
    pub program: String,
    pub args: Vec<String>,
    pub command: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BinaryCandidate {
    pub path: String,
    pub version: String,
    pub source: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub chip: String,
    pub memory_gb: u64,
    pub cpu_cores: u32,
    pub arch: String,
    pub os_version: String,
    pub hostname: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiskInfo {
    pub available_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub ok: bool,
    pub detail: String,
}

#[derive(Default)]
pub struct ManagerState {
    child: Mutex<Option<Child>>,
    logs: Mutex<VecDeque<LogLine>>,
    counter: AtomicU64,
}

const MAX_LOGS: usize = 4000;

fn split_args(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has = false;
    for ch in input.chars() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                } else {
                    cur.push(ch);
                }
            }
            None => {
                if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    has = true;
                } else if ch.is_whitespace() {
                    if has || !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                        has = false;
                    }
                } else {
                    cur.push(ch);
                }
            }
        }
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn shell_quote(s: &str) -> String {
    if !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./=:@%+,".contains(c))
    {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

fn format_command(program: &str, args: &[String]) -> String {
    let mut parts = vec![shell_quote(program)];
    parts.extend(args.iter().map(|a| shell_quote(a)));
    parts.join(" ")
}

fn build_args(cfg: &ServerConfig) -> Vec<String> {
    let mut a: Vec<String> = Vec::new();

    a.push("-m".into());
    a.push(cfg.model.clone());

    let alias = cfg.model_alias.trim();
    if !alias.is_empty() {
        a.push("--alias".into());
        a.push(alias.to_string());
    }

    if !cfg.mmproj.trim().is_empty() {
        a.push("--mmproj".into());
        a.push(cfg.mmproj.clone());
    }

    if cfg.spec_type != "none" && !cfg.draft_model.trim().is_empty() {
        a.push("-md".into());
        a.push(cfg.draft_model.clone());
        a.push("--spec-type".into());
        a.push(cfg.spec_type.clone());
        if cfg.spec_draft_n_max > 0 {
            a.push("--spec-draft-n-max".into());
            a.push(cfg.spec_draft_n_max.to_string());
        }
    }

    a.push("-c".into());
    a.push(cfg.ctx_size.to_string());

    a.push("-ngl".into());
    a.push(cfg.n_gpu_layers.to_string());

    a.push("-fa".into());
    a.push(cfg.flash_attn.clone());

    a.push("-ctk".into());
    a.push(cfg.cache_type_k.clone());
    a.push("-ctv".into());
    a.push(cfg.cache_type_v.clone());

    a.push("--host".into());
    a.push(cfg.host.clone());
    a.push("--port".into());
    a.push(cfg.port.to_string());

    let api_key = cfg.api_key.trim();
    if !api_key.is_empty() {
        a.push("--api-key".into());
        a.push(api_key.to_string());
    }

    if cfg.parallel > 0 {
        a.push("-np".into());
        a.push(cfg.parallel.to_string());
    }

    if cfg.jinja {
        a.push("--jinja".into());
    }

    let effort = cfg.reasoning_effort.trim();
    if !effort.is_empty() && effort != "default" {
        a.push("--reasoning-effort".into());
        a.push(effort.to_string());
    }

    if let Some(t) = cfg.temperature {
        a.push("--temp".into());
        a.push(format!("{t}"));
    }
    if let Some(p) = cfg.top_p {
        a.push("--top-p".into());
        a.push(format!("{p}"));
    }
    if let Some(k) = cfg.top_k {
        a.push("--top-k".into());
        a.push(k.to_string());
    }

    if !cfg.extra_args.trim().is_empty() {
        a.extend(split_args(&cfg.extra_args));
    }

    a
}

fn server_url(cfg: &ServerConfig) -> String {
    let host = if cfg.host.is_empty() || cfg.host == "0.0.0.0" {
        "127.0.0.1"
    } else {
        cfg.host.as_str()
    };
    format!("http://{host}:{}", cfg.port)
}

fn expand_tilde(path: &str) -> PathBuf {
    let p = path.trim();
    if p == "~" || p.starts_with("~/") {
        let home = std::env::var("HOME")
            .ok()
            .or_else(|| std::env::var("USERPROFILE").ok());
        if let Some(home) = home {
            let rest = p.trim_start_matches('~').trim_start_matches('/');
            return Path::new(&home).join(rest);
        }
    }
    PathBuf::from(p)
}

fn sysctl(name: &str) -> String {
    Command::new("sysctl")
        .args(["-n", name])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

fn binary_version(path: &str) -> String {
    let output = Command::new(path).arg("--version").output();
    match output {
        Ok(o) => {
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr)
            );
            for line in text.lines() {
                let l = line.trim();
                if l.to_lowercase().contains("version") {
                    return l.to_string();
                }
            }
            text.lines()
                .map(|l| l.trim())
                .find(|l| !l.is_empty())
                .unwrap_or("")
                .to_string()
        }
        Err(_) => String::new(),
    }
}

fn run_capture(program: &str, args: &[&str]) -> String {
    Command::new(program)
        .args(args)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

#[tauri::command]
fn system_info() -> SystemInfo {
    let mem_bytes: u64 = sysctl("hw.memsize").parse().unwrap_or(0);
    let mut memory_gb = (mem_bytes as f64 / 1024.0 / 1024.0 / 1024.0).round() as u64;
    let mut chip = sysctl("machdep.cpu.brand_string");
    let mut cpu_cores: u32 = sysctl("hw.ncpu").parse().unwrap_or(0);
    let mut os_version = format!(
        "{} {}",
        run_capture("sw_vers", &["-productName"]),
        run_capture("sw_vers", &["-productVersion"])
    )
    .trim()
    .to_string();

    if chip.is_empty() && cfg!(target_os = "linux") {
        if let Ok(text) = std::fs::read_to_string("/proc/cpuinfo") {
            if let Some(line) = text.lines().find(|l| l.starts_with("model name")) {
                chip = line.split(':').nth(1).unwrap_or("").trim().to_string();
            }
        }
    }
    if chip.is_empty() && cfg!(target_os = "windows") {
        chip = std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_default();
    }
    if memory_gb == 0 && cfg!(target_os = "linux") {
        if let Ok(text) = std::fs::read_to_string("/proc/meminfo") {
            if let Some(line) = text.lines().find(|l| l.starts_with("MemTotal:")) {
                let kb: u64 = line
                    .split_whitespace()
                    .nth(1)
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                memory_gb = ((kb as f64) / 1024.0 / 1024.0).round() as u64;
            }
        }
    }
    if memory_gb == 0 && cfg!(target_os = "windows") {
        let out = run_capture(
            "powershell",
            &[
                "-NoProfile",
                "-Command",
                "[math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB)",
            ],
        );
        memory_gb = out.trim().parse().unwrap_or(0);
    }
    if cpu_cores == 0 {
        cpu_cores = std::thread::available_parallelism()
            .map(|n| n.get() as u32)
            .unwrap_or(0);
    }
    if os_version.is_empty() && cfg!(target_os = "linux") {
        if let Ok(text) = std::fs::read_to_string("/etc/os-release") {
            if let Some(line) = text.lines().find(|l| l.starts_with("PRETTY_NAME=")) {
                os_version = line
                    .trim_start_matches("PRETTY_NAME=")
                    .trim_matches('"')
                    .to_string();
            }
        }
    }
    if os_version.is_empty() && cfg!(target_os = "windows") {
        os_version = run_capture("cmd", &["/C", "ver"]);
    }

    SystemInfo {
        chip,
        memory_gb,
        cpu_cores,
        arch: std::env::consts::ARCH.to_string(),
        os_version,
        hostname: run_capture("hostname", &[]),
    }
}

fn parse_df_k(output: &str) -> Option<(u64, u64)> {
    let line = output.lines().rev().find(|l| !l.trim().is_empty())?;
    let cols: Vec<&str> = line.split_whitespace().collect();
    if cols.len() < 4 {
        return None;
    }
    let total = cols[1].parse::<u64>().ok()?;
    let avail = cols[3].parse::<u64>().ok()?;
    Some((total.saturating_mul(1024), avail.saturating_mul(1024)))
}

#[tauri::command]
fn disk_info(path: String) -> Option<DiskInfo> {
    let target = expand_tilde(&path);
    let probe = if target.exists() {
        target
    } else {
        let mut cur: Option<&Path> = Some(target.as_path());
        let mut found: Option<PathBuf> = None;
        while let Some(p) = cur {
            if p.exists() {
                found = Some(p.to_path_buf());
                break;
            }
            cur = p.parent();
        }
        found?
    };
    let output = Command::new("df")
        .args(["-k"])
        .arg(&probe)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let (total, avail) = parse_df_k(&text)?;
    Some(DiskInfo {
        available_bytes: avail,
        total_bytes: total,
    })
}

#[tauri::command]
fn detect_llama_server() -> Vec<BinaryCandidate> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        if p.is_file() && !candidates.contains(&p) {
            candidates.push(p);
        }
    };

    if let Ok(path_env) = std::env::var("PATH") {
        let sep = if cfg!(target_os = "windows") { ';' } else { ':' };
        for dir in path_env.split(sep) {
            if !dir.is_empty() {
                push(Path::new(dir).join("llama-server"));
                if cfg!(target_os = "windows") {
                    push(Path::new(dir).join("llama-server.exe"));
                }
            }
        }
    }
    for fixed in [
        "/opt/homebrew/bin/llama-server",
        "/usr/local/bin/llama-server",
        "/opt/local/bin/llama-server",
    ] {
        push(PathBuf::from(fixed));
    }
    if let Ok(home) = std::env::var("HOME") {
        for rel in [
            "llama.cpp/build/bin/llama-server",
            "dev/llama.cpp/build/bin/llama-server",
            "projects/llama.cpp/build/bin/llama-server",
            "src/llama.cpp/build/bin/llama-server",
            ".local/bin/llama-server",
            "bin/llama-server",
        ] {
            push(Path::new(&home).join(rel));
        }
    }

    candidates
        .into_iter()
        .map(|p| {
            let path = p.to_string_lossy().to_string();
            let version = binary_version(&path);
            let source = if path.contains("homebrew") || path.contains("/Cellar/") {
                "Homebrew".to_string()
            } else {
                "本地路径".to_string()
            };
            BinaryCandidate {
                path,
                version,
                source,
            }
        })
        .collect()
}

#[tauri::command]
fn validate_binary(path: String) -> Result<String, String> {
    let p = expand_tilde(&path);
    if !p.is_file() {
        return Err(format!("找不到可执行文件：{}", p.display()));
    }
    let version = binary_version(&p.to_string_lossy());
    Ok(version)
}

fn classify(name: &str) -> &'static str {
    let n = name.to_lowercase();
    if n.contains("mmproj") {
        "mmproj"
    } else if n.contains("dflash") || n.contains("draft") {
        "draft"
    } else {
        "model"
    }
}

fn walk_models(dir: &Path, depth: usize, out: &mut Vec<ModelFile>) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.is_dir() {
            if depth > 0 {
                walk_models(&path, depth - 1, out);
            }
        } else if name.to_lowercase().ends_with(".gguf") {
            out.push(ModelFile {
                path: path.to_string_lossy().to_string(),
                kind: classify(&name).to_string(),
                name,
                size: meta.len(),
            });
        }
    }
}

#[tauri::command]
fn scan_models(dir: String) -> Result<Vec<ModelFile>, String> {
    let p = expand_tilde(&dir);
    if !p.is_dir() {
        return Err(format!("目录不存在：{}", p.display()));
    }
    let mut out = Vec::new();
    walk_models(&p, 2, &mut out);
    out.sort_by(|a, b| b.size.cmp(&a.size));
    Ok(out)
}

#[tauri::command]
fn model_siblings(model_path: String) -> Vec<ModelFile> {
    let p = expand_tilde(&model_path);
    let mut out = Vec::new();
    if let Some(parent) = p.parent() {
        walk_models(parent, 0, &mut out);
    }
    out.sort_by(|a, b| {
        let rank = |k: &str| match k {
            "model" => 0,
            "mmproj" => 1,
            _ => 2,
        };
        rank(&a.kind)
            .cmp(&rank(&b.kind))
            .then(b.size.cmp(&a.size))
    });
    out
}

#[tauri::command]
fn preview_command(config: ServerConfig) -> CommandPreview {
    let args = build_args(&config);
    CommandPreview {
        program: config.binary.clone(),
        command: format_command(&config.binary, &args),
        args,
    }
}

fn push_log(app: &AppHandle, stream: &str, text: String) {
    let state = app.state::<ManagerState>();
    let id = state.counter.fetch_add(1, Ordering::SeqCst);
    let line = LogLine {
        id,
        stream: stream.to_string(),
        text,
    };
    {
        let mut logs = state.logs.lock().unwrap();
        logs.push_back(line.clone());
        while logs.len() > MAX_LOGS {
            logs.pop_front();
        }
    }
    let _ = app.emit("server-log", line);
}

fn spawn_reader<R: Read + Send + 'static>(app: AppHandle, stream: &'static str, reader: R) {
    thread::spawn(move || {
        let reader = BufReader::new(reader);
        for line in reader.lines() {
            match line {
                Ok(text) => push_log(&app, stream, text),
                Err(_) => break,
            }
        }
    });
}

fn spawn_waiter(app: AppHandle) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(150));
        let state = app.state::<ManagerState>();
        let mut guard = state.child.lock().unwrap();
        match guard.as_mut() {
            Some(child) => match child.try_wait() {
                Ok(Some(status)) => {
                    *guard = None;
                    drop(guard);
                    let _ = app.emit(
                        "server-exit",
                        ExitPayload {
                            code: status.code(),
                            reason: "exited".to_string(),
                        },
                    );
                    break;
                }
                Ok(None) => {}
                Err(_) => {
                    *guard = None;
                    break;
                }
            },
            None => break,
        }
    });
}

#[tauri::command]
fn start_server(
    app: AppHandle,
    state: State<'_, ManagerState>,
    config: ServerConfig,
) -> Result<Started, String> {
    if config.model.trim().is_empty() {
        return Err("请选择模型文件 (.gguf)".to_string());
    }
    if !Path::new(&config.model).is_file() {
        return Err(format!("找不到模型文件：{}", config.model));
    }
    let binary = if config.binary.trim().is_empty() {
        return Err("请先选择 llama-server 可执行文件".to_string());
    } else {
        config.binary.clone()
    };
    if !Path::new(&binary).is_file() {
        return Err(format!("找不到 llama-server：{binary}"));
    }
    if !config.mmproj.trim().is_empty() && !Path::new(&config.mmproj).is_file() {
        return Err(format!("找不到视觉投影文件：{}", config.mmproj));
    }
    if config.spec_type != "none"
        && !config.draft_model.trim().is_empty()
        && !Path::new(&config.draft_model).is_file()
    {
        return Err(format!("找不到草稿模型：{}", config.draft_model));
    }

    {
        let mut guard = state.child.lock().unwrap();
        if let Some(child) = guard.as_mut() {
            match child.try_wait() {
                Ok(Some(_)) => *guard = None,
                Ok(None) => return Err("服务器已在运行，请先停止".to_string()),
                Err(_) => *guard = None,
            }
        }
    }

    let args = build_args(&config);
    let mut cmd = Command::new(&binary);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = Path::new(&binary).parent() {
        cmd.current_dir(dir);
    }

    state.logs.lock().unwrap().clear();
    let _ = app.emit("server-log-cleared", ());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 llama-server：{e}"))?;
    let pid = child.id();

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    if let Some(out) = stdout {
        spawn_reader(app.clone(), "stdout", out);
    }
    if let Some(err) = stderr {
        spawn_reader(app.clone(), "stderr", err);
    }

    *state.child.lock().unwrap() = Some(child);
    spawn_waiter(app.clone());

    Ok(Started {
        pid,
        url: server_url(&config),
        command: format_command(&binary, &args),
    })
}

#[tauri::command]
fn stop_server(app: AppHandle, state: State<'_, ManagerState>) -> Result<(), String> {
    let mut guard = state.child.lock().unwrap();
    match guard.take() {
        Some(mut child) => {
            let _ = child.kill();
            let _ = child.wait();
            drop(guard);
            let _ = app.emit(
                "server-exit",
                ExitPayload {
                    code: None,
                    reason: "stopped".to_string(),
                },
            );
            Ok(())
        }
        None => Ok(()),
    }
}

#[tauri::command]
fn server_status(state: State<'_, ManagerState>) -> ServerStatus {
    let mut guard = state.child.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(Some(_)) => {
                *guard = None;
                return ServerStatus {
                    running: false,
                    pid: None,
                };
            }
            Ok(None) => {
                return ServerStatus {
                    running: true,
                    pid: Some(child.id()),
                };
            }
            Err(_) => {
                *guard = None;
            }
        }
    }
    ServerStatus {
        running: false,
        pid: None,
    }
}

#[tauri::command]
fn quit_app(app: AppHandle, state: State<'_, ManagerState>) {
    if let Some(mut child) = state.child.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    ALLOW_EXIT.store(true, Ordering::SeqCst);
    app.exit(0);
}

#[tauri::command]
fn get_logs(state: State<'_, ManagerState>) -> Vec<LogLine> {
    state.logs.lock().unwrap().iter().cloned().collect()
}

#[tauri::command]
fn check_health(host: String, port: u16) -> Health {
    let host = if host.is_empty() || host == "0.0.0.0" {
        "127.0.0.1".to_string()
    } else {
        host
    };
    let addr_str = format!("{host}:{port}");
    let addr = match addr_str.to_socket_addrs().ok().and_then(|mut it| it.next()) {
        Some(a) => a,
        None => {
            return Health {
                ok: false,
                detail: "无法解析地址".to_string(),
            }
        }
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(800)) {
        Ok(s) => s,
        Err(_) => {
            return Health {
                ok: false,
                detail: "尚未监听".to_string(),
            }
        }
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
    let req = format!("GET /health HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return Health {
            ok: false,
            detail: "请求失败".to_string(),
        };
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    let status_line = buf.lines().next().unwrap_or("").to_string();
    let body = buf
        .split("\r\n\r\n")
        .nth(1)
        .unwrap_or("")
        .trim()
        .to_string();
    let ok = status_line.contains("200") && body.contains("\"ok\"");
    Health {
        ok,
        detail: if ok {
            "模型已就绪".to_string()
        } else if status_line.contains("503") {
            "模型加载中".to_string()
        } else if status_line.is_empty() {
            "尚未监听".to_string()
        } else {
            status_line
        },
    }
}


#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFile {
    pub path: String,
    pub size: u64,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    pub endpoint: String,
    pub repo: String,
    pub files: Vec<RemoteFile>,
    pub target_dir: String,
    pub token: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub file: String,
    pub index: usize,
    pub total_files: usize,
    pub downloaded: u64,
    pub total: u64,
    pub overall_downloaded: u64,
    pub overall_total: u64,
    pub status: String,
    pub message: String,
}

#[derive(Default)]
pub struct DownloadState {
    cancel: Mutex<Option<Arc<AtomicBool>>>,
    pause: Mutex<Option<Arc<AtomicBool>>>,
    busy: AtomicBool,
}

#[derive(Deserialize)]
struct TreeEntry {
    #[serde(rename = "type")]
    kind: String,
    path: String,
    size: Option<u64>,
}

fn encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        let keep = b.is_ascii_alphanumeric() || b"-._~/".contains(&b);
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn http_client(timeout_secs: Option<u64>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent("LlamaDesk/0.1")
        .connect_timeout(Duration::from_secs(20));
    if let Some(t) = timeout_secs {
        builder = builder.timeout(Duration::from_secs(t));
    }
    builder
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))
}

#[derive(Deserialize)]
struct ModelSearchItem {
    id: Option<String>,
    #[serde(default)]
    downloads: Option<u64>,
    #[serde(default)]
    likes: Option<u64>,
    #[serde(default)]
    pipeline_tag: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RepoModelItem {
    pub id: String,
    pub downloads: u64,
    pub likes: u64,
    pub pipeline_tag: String,
}

#[tauri::command]
async fn search_repo_models(
    endpoint: String,
    query: String,
    token: Option<String>,
) -> Result<Vec<RepoModelItem>, String> {
    let endpoint = endpoint.trim().trim_end_matches('/').to_string();
    if endpoint.is_empty() {
        return Err("请填写模型仓库地址，例如 https://hf-mirror.com".to_string());
    }
    let q = query.trim();
    let search = if q.is_empty() { "gguf" } else { q };
    let url = format!(
        "{endpoint}/api/models?search={}&limit=20&sort=downloads&direction=-1&filter=gguf",
        encode_path(search)
    );
    let client = http_client(Some(20))?;
    let mut req = client.get(&url);
    if let Some(t) = token.as_deref() {
        let t = t.trim();
        if !t.is_empty() {
            req = req.bearer_auth(t);
        }
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("搜索失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("搜索失败（HTTP {}）", status.as_u16()));
    }
    let items: Vec<ModelSearchItem> = resp
        .json()
        .await
        .map_err(|e| format!("解析搜索结果失败：{e}"))?;
    Ok(items
        .into_iter()
        .filter_map(|m| {
            m.id.map(|id| RepoModelItem {
                id,
                downloads: m.downloads.unwrap_or(0),
                likes: m.likes.unwrap_or(0),
                pipeline_tag: m.pipeline_tag.unwrap_or_default(),
            })
        })
        .collect())
}

#[tauri::command]
async fn list_repo_files(
    endpoint: String,
    repo: String,
    token: Option<String>,
) -> Result<Vec<RemoteFile>, String> {
    let endpoint = endpoint.trim().trim_end_matches('/').to_string();
    let repo = repo.trim().trim_matches('/').to_string();
    if endpoint.is_empty() {
        return Err("请填写模型仓库地址，例如 https://hf-mirror.com".to_string());
    }
    if repo.is_empty() || !repo.contains('/') {
        return Err("仓库 ID 格式应为 owner/repo，例如 meta-models/Muse-Glimmer-1.5-30B-GGUF".to_string());
    }
    let url = format!("{endpoint}/api/models/{repo}/tree/main?recursive=true");
    let client = http_client(Some(30))?;
    let mut last_err = String::new();
    for attempt in 0..3u32 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(900 * attempt as u64)).await;
        }
        let mut req = client.get(&url);
        if let Some(t) = token.as_deref() {
            let t = t.trim();
            if !t.is_empty() {
                req = req.bearer_auth(t);
            }
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = e.to_string();
                continue;
            }
        };
        let status = resp.status();
        if status.is_server_error() {
            last_err = format!("HTTP {}", status.as_u16());
            continue;
        }
        if !status.is_success() {
            let code = status.as_u16();
            let hint = match code {
                401 | 403 => "该仓库需要访问令牌（HF Token）或需先同意许可协议",
                404 => "仓库不存在或仓库 ID 写错",
                _ => "仓库返回异常状态",
            };
            return Err(format!("加载文件列表失败（HTTP {code}）：{hint}"));
        }
        let entries: Vec<TreeEntry> = resp
            .json()
            .await
            .map_err(|e| format!("解析仓库文件列表失败：{e}"))?;
        let mut files: Vec<RemoteFile> = entries
            .into_iter()
            .filter(|e| e.kind == "file")
            .map(|e| RemoteFile {
                path: e.path,
                size: e.size.unwrap_or(0),
            })
            .collect();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        return Ok(files);
    }
    Err(format!("无法连接仓库 {endpoint}：{last_err}"))
}

async fn get_with_retry(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
) -> Result<reqwest::Response, String> {
    get_with_retry_range(client, url, token, None).await
}

async fn get_with_retry_range(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    range_from: Option<u64>,
) -> Result<reqwest::Response, String> {
    let mut last_err = String::new();
    for attempt in 0..3u32 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(1000 * attempt as u64)).await;
        }
        let mut req = client.get(url);
        if let Some(t) = token {
            let t = t.trim();
            if !t.is_empty() {
                req = req.bearer_auth(t);
            }
        }
        if let Some(from) = range_from {
            if from > 0 {
                req = req.header(reqwest::header::RANGE, format!("bytes={from}-"));
            }
        }
        match req.send().await {
            Ok(resp) => {
                if resp.status().is_server_error() {
                    last_err = format!("HTTP {}", resp.status().as_u16());
                    continue;
                }
                return Ok(resp);
            }
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(last_err)
}

fn emit_progress(app: &AppHandle, payload: DownloadProgress) {
    let _ = app.emit("download-progress", payload);
}

async fn run_downloads(
    app: &AppHandle,
    req: &DownloadRequest,
    target: &Path,
    cancel: &Arc<AtomicBool>,
    pause: &Arc<AtomicBool>,
) -> Result<(), String> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    let endpoint = req.endpoint.trim().trim_end_matches('/').to_string();
    let repo = req.repo.trim().trim_matches('/').to_string();
    let client = http_client(None)?;
    let total_files = req.files.len();
    let overall_total: u64 = req.files.iter().map(|f| f.size).sum();
    let mut overall_done: u64 = 0;

    for (idx, f) in req.files.iter().enumerate() {
        let rel = f.path.trim_start_matches('/').to_string();
        let dest = target.join(&rel);
        if let Some(parent) = dest.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("无法创建目录 {}：{e}", parent.display()))?;
        }

        if let Ok(meta) = tokio::fs::metadata(&dest).await {
            if f.size == 0 || meta.len() == f.size {
                overall_done += f.size;
                emit_progress(
                    app,
                    DownloadProgress {
                        file: rel.clone(),
                        index: idx + 1,
                        total_files,
                        downloaded: meta.len(),
                        total: meta.len(),
                        overall_downloaded: overall_done,
                        overall_total,
                        status: "skipped".to_string(),
                        message: "已存在且大小一致，跳过".to_string(),
                    },
                );
                continue;
            }
        }

        let partial = PathBuf::from(format!("{}.part", dest.display()));
        let url = format!("{endpoint}/{repo}/resolve/main/{}", encode_path(&rel));
        let mut downloaded: u64 = tokio::fs::metadata(&partial).await.map(|m| m.len()).unwrap_or(0);

        loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = tokio::fs::remove_file(&partial).await;
                emit_progress(
                    app,
                    DownloadProgress {
                        file: rel.clone(),
                        index: idx + 1,
                        total_files,
                        downloaded: 0,
                        total: f.size,
                        overall_downloaded: overall_done,
                        overall_total,
                        status: "cancelled".to_string(),
                        message: "已取消，已删除未完成的临时文件".to_string(),
                    },
                );
                return Ok(());
            }

            if pause.load(Ordering::Relaxed) {
                emit_progress(
                    app,
                    DownloadProgress {
                        file: rel.clone(),
                        index: idx + 1,
                        total_files,
                        downloaded,
                        total: if f.size > 0 { f.size } else { downloaded },
                        overall_downloaded: overall_done + downloaded,
                        overall_total,
                        status: "paused".to_string(),
                        message: "已暂停，继续时从已下载部分续传".to_string(),
                    },
                );
                while pause.load(Ordering::Relaxed) {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                continue;
            }

            let range_from = if downloaded > 0 { Some(downloaded) } else { None };
            let resp = get_with_retry_range(&client, &url, req.token.as_deref(), range_from)
                .await
                .map_err(|e| format!("下载 {rel} 失败：{e}"))?;
            let status = resp.status();
            if status.as_u16() == 416 && downloaded > 0 {
                let _ = tokio::fs::remove_file(&partial).await;
                downloaded = 0;
                continue;
            }
            if !status.is_success() {
                let code = status.as_u16();
                let msg = match code {
                    401 | 403 => format!("{rel}：HTTP {code}，该仓库需要访问令牌（HF Token）或需先同意许可协议"),
                    404 => format!("{rel}：HTTP 404，文件不存在"),
                    _ => format!("{rel}：HTTP {code}"),
                };
                emit_progress(
                    app,
                    DownloadProgress {
                        file: rel.clone(),
                        index: idx + 1,
                        total_files,
                        downloaded,
                        total: f.size,
                        overall_downloaded: overall_done + downloaded,
                        overall_total,
                        status: "error".to_string(),
                        message: msg.clone(),
                    },
                );
                return Err(msg);
            }
            let resumed = status.as_u16() == 206 && downloaded > 0;
            if !resumed {
                downloaded = 0;
            }
            let total = if resumed {
                resp.headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.rsplit('/').next())
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .unwrap_or(if f.size > 0 { f.size } else { downloaded })
            } else {
                resp.content_length().unwrap_or(f.size)
            };
            let mut file = if resumed {
                tokio::fs::OpenOptions::new()
                    .append(true)
                    .open(&partial)
                    .await
                    .map_err(|e| format!("无法写入 {}：{e}", partial.display()))?
            } else {
                tokio::fs::File::create(&partial)
                    .await
                    .map_err(|e| format!("无法写入 {}：{e}", partial.display()))?
            };

            let mut stream = resp.bytes_stream();
            let mut last_emit = std::time::Instant::now();
            let mut interrupted: Option<String> = None;
            while let Some(chunk) = stream.next().await {
                if cancel.load(Ordering::Relaxed) || pause.load(Ordering::Relaxed) {
                    break;
                }
                match chunk {
                    Ok(c) => {
                        file.write_all(&c)
                            .await
                            .map_err(|e| format!("写入 {} 失败：{e}", dest.display()))?;
                        downloaded += c.len() as u64;
                        if last_emit.elapsed() >= Duration::from_millis(120) || downloaded >= total {
                            last_emit = std::time::Instant::now();
                            emit_progress(
                                app,
                                DownloadProgress {
                                    file: rel.clone(),
                                    index: idx + 1,
                                    total_files,
                                    downloaded,
                                    total,
                                    overall_downloaded: overall_done + downloaded,
                                    overall_total,
                                    status: "downloading".to_string(),
                                    message: String::new(),
                                },
                            );
                        }
                    }
                    Err(e) => {
                        interrupted = Some(e.to_string());
                        break;
                    }
                }
            }
            let _ = file.flush().await;
            drop(file);

            if let Some(e) = interrupted {
                let msg = format!(
                    "{rel} 下载中断：{e}（已保留 {:.1} MB 临时文件，重新开始下载会续传）",
                    downloaded as f64 / 1_048_576.0
                );
                emit_progress(
                    app,
                    DownloadProgress {
                        file: rel.clone(),
                        index: idx + 1,
                        total_files,
                        downloaded,
                        total,
                        overall_downloaded: overall_done + downloaded,
                        overall_total,
                        status: "error".to_string(),
                        message: msg.clone(),
                    },
                );
                return Err(msg);
            }

            if cancel.load(Ordering::Relaxed) || pause.load(Ordering::Relaxed) {
                continue;
            }

            tokio::fs::rename(&partial, &dest)
                .await
                .map_err(|e| format!("重命名 {} 失败：{e}", dest.display()))?;
            overall_done += downloaded;
            emit_progress(
                app,
                DownloadProgress {
                    file: rel.clone(),
                    index: idx + 1,
                    total_files,
                    downloaded,
                    total,
                    overall_downloaded: overall_done,
                    overall_total,
                    status: "done".to_string(),
                    message: "下载完成".to_string(),
                },
            );
            break;
        }
    }

    let _ = app.emit("download-finished", overall_done);
    Ok(())
}

#[tauri::command]
fn start_download(
    app: AppHandle,
    state: State<'_, DownloadState>,
    request: DownloadRequest,
) -> Result<String, String> {
    if request.files.is_empty() {
        return Err("请先选择要下载的文件".to_string());
    }
    if request.repo.trim().is_empty() {
        return Err("请先加载仓库文件列表".to_string());
    }
    let target = expand_tilde(&request.target_dir);
    if request.target_dir.trim().is_empty() {
        return Err("请填写保存目录".to_string());
    }
    std::fs::create_dir_all(&target).map_err(|e| format!("无法创建目录 {}：{e}", target.display()))?;
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("已有下载任务在进行中".to_string());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    let pause = Arc::new(AtomicBool::new(false));
    *state.cancel.lock().unwrap() = Some(cancel.clone());
    *state.pause.lock().unwrap() = Some(pause.clone());

    let resolved = target.to_string_lossy().to_string();
    let req = request.clone();
    tauri::async_runtime::spawn(async move {
        let result = run_downloads(&app, &req, &target, &cancel, &pause).await;
        {
            let st = app.state::<DownloadState>();
            st.busy.store(false, Ordering::SeqCst);
            *st.cancel.lock().unwrap() = None;
            *st.pause.lock().unwrap() = None;
        }
        if let Err(e) = result {
            let _ = app.emit("download-error", e);
        }
    });
    Ok(resolved)
}

#[tauri::command]
fn cancel_download(state: State<'_, DownloadState>) {
    if let Some(flag) = state.cancel.lock().unwrap().clone() {
        flag.store(true, Ordering::SeqCst);
    }
}

#[tauri::command]
fn delete_download_files(
    state: State<'_, DownloadState>,
    target_dir: String,
    files: Vec<String>,
) -> Result<Vec<String>, String> {
    if state.busy.load(Ordering::SeqCst) {
        return Err("下载任务进行中，请先暂停或取消下载再删除文件".to_string());
    }
    let target = expand_tilde(&target_dir);
    let mut deleted = Vec::new();
    for f in files {
        let rel = f.trim().trim_start_matches('/');
        if rel.is_empty() || rel.split(['/', '\\']).any(|p| p == "..") {
            return Err(format!("非法文件路径：{f}"));
        }
        let dest = target.join(rel);
        for p in [
            dest.clone(),
            PathBuf::from(format!("{}.part", dest.display())),
        ] {
            if p.exists() {
                std::fs::remove_file(&p)
                    .map_err(|e| format!("删除 {} 失败：{e}", p.display()))?;
            }
        }
        deleted.push(f);
    }
    Ok(deleted)
}

#[tauri::command]
fn pause_download(state: State<'_, DownloadState>) {
    if let Some(flag) = state.pause.lock().unwrap().clone() {
        flag.store(true, Ordering::SeqCst);
    }
}

#[tauri::command]
fn resume_download(state: State<'_, DownloadState>) {
    if let Some(flag) = state.pause.lock().unwrap().clone() {
        flag.store(false, Ordering::SeqCst);
    }
}

fn state_path(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_config_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    let _ = std::fs::create_dir_all(&dir);
    dir.join("state.json")
}

#[tauri::command]
fn load_state(app: AppHandle) -> AppStateFile {
    let path = state_path(&app);
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<AppStateFile>(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
fn save_state(app: AppHandle, state: AppStateFile) -> Result<(), String> {
    let path = state_path(&app);
    let json = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(ManagerState::default())
        .manage(DownloadState::default())
        .invoke_handler(tauri::generate_handler![
            system_info,
            disk_info,
            detect_llama_server,
            validate_binary,
            scan_models,
            model_siblings,
            preview_command,
            start_server,
            stop_server,
            server_status,
            get_logs,
            check_health,
            load_state,
            save_state,
            list_repo_files,
            search_repo_models,
            start_download,
            cancel_download,
            pause_download,
            resume_download,
            delete_download_files,
            quit_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_some() || ALLOW_EXIT.load(Ordering::SeqCst) {
                return;
            }
            let state = app_handle.state::<ManagerState>();
            let running = {
                let mut guard = state.child.lock().unwrap();
                match guard.as_mut() {
                    Some(child) => match child.try_wait() {
                        Ok(Some(_)) => {
                            *guard = None;
                            false
                        }
                        Ok(None) => true,
                        Err(_) => {
                            *guard = None;
                            false
                        }
                    },
                    None => false,
                }
            };
            if running {
                api.prevent_exit();
                let _ = app_handle.emit("app-close-requested", ());
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_config() -> ServerConfig {
        ServerConfig {
            binary: "/opt/homebrew/bin/llama-server".into(),
            model: "/models/model.gguf".into(),
            model_alias: String::new(),
            mmproj: String::new(),
            draft_model: String::new(),
            spec_type: "none".into(),
            spec_draft_n_max: 15,
            ctx_size: 32768,
            n_gpu_layers: 99,
            flash_attn: "on".into(),
            cache_type_k: "q8_0".into(),
            cache_type_v: "q8_0".into(),
            host: "127.0.0.1".into(),
            port: 8080,
            api_key: String::new(),
            parallel: 1,
            jinja: true,
            reasoning_effort: "default".into(),
            temperature: None,
            top_p: None,
            top_k: None,
            extra_args: String::new(),
        }
    }

    #[test]
    fn builds_basic_args() {
        let args = build_args(&base_config());
        assert_eq!(args[0], "-m");
        assert_eq!(args[1], "/models/model.gguf");
        assert!(args.windows(2).any(|w| w == ["-c", "32768"]));
        assert!(args.windows(2).any(|w| w == ["-ngl", "99"]));
        assert!(args.windows(2).any(|w| w == ["-fa", "on"]));
        assert!(args.windows(2).any(|w| w == ["-ctk", "q8_0"]));
        assert!(args.windows(2).any(|w| w == ["--port", "8080"]));
        assert!(args.contains(&"--jinja".to_string()));
        assert!(!args.iter().any(|a| a == "--reasoning-effort"));
    }

    #[test]
    fn adds_mmproj_and_dflash() {
        let mut cfg = base_config();
        cfg.mmproj = "/models/mmproj.gguf".into();
        cfg.draft_model = "/models/dflash.gguf".into();
        cfg.spec_type = "draft-dflash2".into();
        cfg.reasoning_effort = "medium".into();
        cfg.temperature = Some(1.0);
        let args = build_args(&cfg);
        assert!(args.windows(2).any(|w| w == ["--mmproj", "/models/mmproj.gguf"]));
        assert!(args.windows(2).any(|w| w == ["-md", "/models/dflash.gguf"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--spec-type", "draft-dflash2"]));
        assert!(args.windows(2).any(|w| w == ["--spec-draft-n-max", "15"]));
        assert!(args.windows(2).any(|w| w == ["--reasoning-effort", "medium"]));
        assert!(args.windows(2).any(|w| w == ["--temp", "1"]));
    }

    #[test]
    fn old_state_json_still_deserializes() {
        let legacy = r#"{
          "config": {"binary": "/opt/homebrew/bin/llama-server", "model": "/models/a.gguf",
                     "mmproj": "", "draftModel": "", "specType": "none", "specDraftNMax": 15,
                     "ctxSize": 8192, "nGpuLayers": 99, "flashAttn": "on", "cacheTypeK": "q8_0",
                     "cacheTypeV": "q8_0", "host": "127.0.0.1", "port": 9090, "parallel": 1,
                     "jinja": true, "reasoningEffort": "medium", "temperature": null,
                     "topP": null, "topK": null, "extraArgs": ""},
          "presets": [], "modelDir": "~/models"
        }"#;
        let state: AppStateFile = serde_json::from_str(legacy).expect("legacy state should parse");
        let cfg = state.config.expect("config present");
        assert_eq!(cfg.port, 9090);
        assert_eq!(cfg.ctx_size, 8192);
        assert_eq!(cfg.model_alias, "");
        assert_eq!(cfg.api_key, "");
        assert_eq!(state.theme, None);
    }

    #[test]
    fn adds_model_alias() {
        let mut cfg = base_config();
        cfg.model_alias = "  muse-glimmer  ".into();
        let args = build_args(&cfg);
        assert!(args.windows(2).any(|w| w == ["--alias", "muse-glimmer"]));
        assert!(!build_args(&base_config()).iter().any(|a| a == "--alias"));
    }

    #[test]
    fn adds_api_key_when_present() {
        let mut cfg = base_config();
        cfg.api_key = "  sk-test-123  ".into();
        let args = build_args(&cfg);
        assert!(args.windows(2).any(|w| w == ["--api-key", "sk-test-123"]));
        let cfg2 = base_config();
        let args2 = build_args(&cfg2);
        assert!(!args2.iter().any(|a| a == "--api-key"));
    }

    #[test]
    fn splits_extra_args_with_quotes() {
        let mut cfg = base_config();
        cfg.extra_args = "--chat-template-kwargs '{\"reasoning_effort\":\"low\"}'  --mlock".into();
        let args = build_args(&cfg);
        assert!(args.contains(&"--chat-template-kwargs".to_string()));
        assert!(args.contains(&"{\"reasoning_effort\":\"low\"}".to_string()));
        assert!(args.contains(&"--mlock".to_string()));
    }

    #[test]
    fn quotes_paths_with_spaces() {
        assert_eq!(shell_quote("/a b/c.gguf"), "'/a b/c.gguf'");
        assert_eq!(shell_quote("/a/b.gguf"), "/a/b.gguf");
        let cmd = format_command("/opt/homebrew/bin/llama-server", &["-m".into(), "/a b/m.gguf".into()]);
        assert_eq!(cmd, "/opt/homebrew/bin/llama-server -m '/a b/m.gguf'");
    }

    #[test]
    fn classifies_gguf_kinds() {
        assert_eq!(classify("mmproj-model-Q8_0.gguf"), "mmproj");
        assert_eq!(classify("dflash-Muse-Glimmer-Q4_K.gguf"), "draft");
        assert_eq!(classify("Muse-Glimmer-INT4-Q4_K.gguf"), "model");
    }

    #[test]
    fn parses_df_output() {
        let out = "Filesystem 1024-blocks      Used Available Capacity iused ifree %iused Mounted on\n/dev/disk5s1   954000000  776000000 177000000    82%    3400000 1770000000   0%  /Volumes/DavidMac\n";
        let (total, avail) = parse_df_k(out).unwrap();
        assert_eq!(total, 954_000_000 * 1024);
        assert_eq!(avail, 177_000_000 * 1024);
        assert!(parse_df_k("").is_none());
    }

    #[test]
    fn encodes_unsafe_path_chars() {
        assert_eq!(encode_path("a/b c.gguf"), "a/b%20c.gguf");
        assert_eq!(encode_path("dir/file.gguf"), "dir/file.gguf");
    }

    #[test]
    #[ignore = "network: hits hf-mirror.com"]
    fn mirror_lists_repo_files() {
        let files = tauri::async_runtime::block_on(list_repo_files(
            "https://hf-mirror.com".into(),
            "meta-models/Muse-Glimmer-1.5-30B-GGUF".into(),
            None,
        ))
        .expect("list repo files");
        assert!(files.iter().any(|f| f.path.ends_with("INT4-Q4_K.gguf")));
        assert!(files.iter().any(|f| f.path.contains("dflash")));
    }

    #[test]
    #[ignore = "network: hits hf-mirror.com"]
    fn mirror_resolve_downloads_a_small_file() {
        let client = http_client(Some(30)).unwrap();
        let url = "https://hf-mirror.com/meta-models/Muse-Glimmer-1.5-30B-GGUF/resolve/main/LICENSE";
        let (status, len) = tauri::async_runtime::block_on(async {
            let resp = client.get(url).send().await.expect("send");
            let status = resp.status();
            let headers = format!("{:?}", resp.headers());
            let bytes = resp.bytes().await.expect("body");
            if !status.is_success() {
                eprintln!("HEADERS: {headers}");
                eprintln!("BODY: {}", String::from_utf8_lossy(&bytes));
            }
            (status, bytes.len())
        });
        assert!(status.is_success(), "status was {status}");
        assert!(len > 1000, "body too small: {len}");
    }

    #[test]
    fn maps_wildcard_host_to_loopback() {
        let mut cfg = base_config();
        cfg.host = "0.0.0.0".into();
        assert_eq!(server_url(&cfg), "http://127.0.0.1:8080");
    }
}
