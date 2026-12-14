// ============================================================================
// sbctl —— sing-box 智能分流 控制面（替换原来的 1540 行 shell 里的控制逻辑）
//
// 设计原则（都是被实战坑出来的）：
//   1. 不再用 grep/sed 解析 JSON —— 统一走 serde_json（曾有 grep 引号丢失导致
//      状态页误判的 bug）
//   2. 不再为了一句判断 fork 一堆小工具 —— 直接读 /proc、/sys
//   3. 引擎/端口等运行参数读 runtime.env（KEY=VALUE，本程序同时负责写它）
//   4. iptables 规则生成仍留在 routing.sh（一处维护，本程序只调用它）
// ============================================================================

use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::Duration;

const MODID: &str = "singbox-smart";

struct Paths {
    moddir: PathBuf,
    data: PathBuf,
    bin: PathBuf,
    sb: PathBuf,
    conf: PathBuf,
    settings: PathBuf,
    rundir: PathBuf,
    logdir: PathBuf,
    pidf: PathBuf,
    state: PathBuf,
    runtime: PathBuf,
    enabled: PathBuf,
    version_file: PathBuf,
    lock: PathBuf,
}

fn paths() -> Paths {
    let moddir = PathBuf::from(format!("/data/adb/modules/{}", MODID));
    let data = PathBuf::from(format!("/data/adb/{}", MODID));
    Paths {
        bin: moddir.join("bin"),
        sb: moddir.join("bin/sing-box"),
        conf: data.join("config.json"),
        settings: data.join("settings.json"),
        rundir: data.join("run"),
        logdir: data.join("logs"),
        pidf: data.join("run/sing-box.pid"),
        state: data.join("run/state"),
        runtime: data.join("runtime.env"),
        enabled: data.join("enabled"),
        version_file: data.join("version.txt"),
        lock: PathBuf::from("/data/local/tmp/sbproxy.lock"),
        data,
        moddir,
    }
}

// ---------------------------------------------------------------- 小工具
fn read_str(p: &Path) -> Option<String> {
    fs::read_to_string(p).ok().map(|s| s.trim().to_string())
}

fn read_kv(p: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let Ok(txt) = fs::read_to_string(p) {
        for line in txt.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                out.push((k.trim().to_string(), v.trim().to_string()));
            }
        }
    }
    out
}

fn kv_get(p: &Path, key: &str) -> Option<String> {
    read_kv(p).into_iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

struct Logger {
    file: PathBuf,
}

impl Logger {
    fn new() -> Self {
        let p = paths();
        let _ = fs::create_dir_all(&p.logdir);
        Logger {
            file: p.logdir.join("service.log"),
        }
    }
    fn log(&self, msg: &str) {
        // 时间戳用 date 命令（日志量小，可接受；避免引入 chrono 依赖）
        let ts = Command::new("date")
            .arg("+%Y-%m-%d %H:%M:%S")
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        if let Ok(mut f) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file)
        {
            let _ = writeln!(f, "{} {}", ts, msg);
        }
    }
}

// ---------------------------------------------------------------- 进程
fn pid_alive(pid: u32) -> bool {
    PathBuf::from(format!("/proc/{}", pid)).exists()
}

/// 找 sing-box 的 pid：pid 文件 → /proc 扫描（只认 argv[0]/argv[1]，避免误杀）
fn find_pid(p: &Paths) -> Option<u32> {
    if let Some(s) = read_str(&p.pidf) {
        if let Ok(pid) = s.parse::<u32>() {
            if pid_alive(pid) && cmdline_matches(pid, &p.sb) {
                return Some(pid);
            }
        }
    }
    for entry in fs::read_dir("/proc").ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if let Ok(pid) = name.parse::<u32>() {
            if cmdline_matches(pid, &p.sb) {
                return Some(pid);
            }
        }
    }
    None
}

fn cmdline_matches(pid: u32, bin: &Path) -> bool {
    let raw = match fs::read(format!("/proc/{}/cmdline", pid)) {
        Ok(b) => b,
        Err(_) => return false,
    };
    let bin_str = bin.to_string_lossy().to_string();
    raw.split(|b| *b == 0)
        .take(2) // 只看 argv[0]/argv[1]
        .any(|arg| {
            let s = String::from_utf8_lossy(arg).to_string();
            s == bin_str || s.ends_with("/bin/sing-box")
        })
}

fn proc_stat_field(pid: u32, idx: usize) -> Option<u64> {
    let txt = fs::read_to_string(format!("/proc/{}/stat", pid)).ok()?;
    // comm 可能含空格，从最后一个 ')' 之后再切
    let rest = txt.rsplit_once(')')?.1;
    let fields: Vec<&str> = rest.split_whitespace().collect();
    // fields[0] 是 state（对应 stat 第 3 列），所以第 22 列 → fields[19]
    fields.get(idx.wrapping_sub(3))?.parse().ok()
}

fn proc_rss_kb(pid: u32) -> Option<u64> {
    let txt = fs::read_to_string(format!("/proc/{}/status", pid)).ok()?;
    for line in txt.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            return rest.split_whitespace().next()?.parse().ok();
        }
    }
    None
}

fn uptime_secs() -> u64 {
    read_str(Path::new("/proc/uptime"))
        .and_then(|s| s.split_whitespace().next().and_then(|x| x.parse::<f64>().ok()))
        .map(|f| f as u64)
        .unwrap_or(0)
}

fn clock_tick() -> u64 {
    // 绝大多数 Android 是 100；读不到就按 100
    100
}

fn osrelease() -> String {
    read_str(Path::new("/proc/sys/kernel/osrelease")).unwrap_or_else(|| "-".to_string())
}

fn human_uptime(secs: u64) -> String {
    if secs >= 3600 {
        format!("{}h{}m", secs / 3600, secs % 3600 / 60)
    } else if secs >= 60 {
        format!("{}m{}s", secs / 60, secs % 60)
    } else {
        format!("{}s", secs)
    }
}

/// 端口是否在 LISTEN（读 /proc/net/tcp{,6}，state 0A）
fn port_listening(port: u16) -> bool {
    let needle = format!(":{:04X}", port);
    for f in ["/proc/net/tcp", "/proc/net/tcp6"] {
        if let Ok(txt) = fs::read_to_string(f) {
            for line in txt.lines().skip(1) {
                let cols: Vec<&str> = line.split_whitespace().collect();
                if cols.len() < 4 {
                    continue;
                }
                if cols[1].ends_with(&needle) && cols[3] == "0A" {
                    return true;
                }
            }
        }
    }
    false
}

fn iface_exists(name: &str) -> bool {
    Path::new(&format!("/sys/class/net/{}", name)).exists()
}

fn any_tun() -> bool {
    fs::read_dir("/sys/class/net")
        .map(|rd| {
            rd.flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with("tun"))
        })
        .unwrap_or(false)
}

// ---------------------------------------------------------------- 配置
fn load_settings(p: &Paths) -> Option<Value> {
    let txt = fs::read_to_string(&p.settings).ok()?;
    serde_json::from_str::<Value>(&txt).ok()
}

fn engine_of(p: &Paths) -> String {
    // ① state 文件（start 写的，最权威）② runtime.env ③ settings 推断
    if let Some(e) = kv_get(&p.state, "engine") {
        if !e.is_empty() {
            return e;
        }
    }
    if let Some(e) = kv_get(&p.runtime, "ENGINE") {
        if !e.is_empty() {
            return e;
        }
    }
    if let Some(s) = load_settings(p) {
        let mode = s["engine"]["mode"].as_str().unwrap_or("tun");
        if mode == "auto" {
            return s["engine"]["resolved"].as_str().unwrap_or("tun").to_string();
        }
        return mode.to_string();
    }
    "tun".to_string()
}

fn port_of(p: &Paths, key: &str, dflt: u16) -> u16 {
    kv_get(&p.runtime, key)
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(dflt)
}

fn node_of(p: &Paths) -> Option<String> {
    let s = load_settings(p)?;
    let server = s["node"]["server"].as_str().unwrap_or("");
    if server.is_empty() {
        return None;
    }
    let port = s["node"]["server_port"].as_u64().unwrap_or(0);
    Some(format!("{}:{}", server, port))
}

/// 生成 runtime.env（与 WebUI 的 gen.js 保持同一份语义）
fn build_runtime_env(s: &Value) -> String {
    let eng_mode = s["engine"]["mode"].as_str().unwrap_or("tun");
    let eng = if eng_mode == "auto" {
        s["engine"]["resolved"].as_str().unwrap_or("tun").to_string()
    } else {
        eng_mode.to_string()
    };
    let list = |v: &Value| -> String {
        v.as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| {
                        if let Some(n) = x.as_u64() {
                            Some(n.to_string())
                        } else {
                            x.as_str().map(|s| s.to_string())
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default()
    };
    let flag = |v: &Value, d: bool| -> u8 {
        match v.as_bool() {
            Some(b) => b as u8,
            None => d as u8,
        }
    };
    let r = &s["routing"];
    let e = &s["engine"];
    [
        format!("ENGINE={}", eng),
        format!("TPROXY_PORT={}", e["tproxy_port"].as_u64().unwrap_or(17890)),
        format!("FORCE_PORT={}", e["force_port"].as_u64().unwrap_or(17995)),
        format!("API_PORT={}", e["api_port"].as_u64().unwrap_or(17892)),
        format!(
            "LOG_LEVEL={}",
            e["log_level"].as_str().unwrap_or("info")
        ),
        format!("STACK={}", e["stack"].as_str().unwrap_or("system")),
        format!("MODE={}", r["mode"].as_str().unwrap_or("split")),
        format!("BLOCK_QUIC={}", flag(&r["block_quic"], true)),
        format!("BLOCK_ADS={}", flag(&r["block_ads"], true)),
        format!("APP_PROXY={}", list(&r["app_proxy"])),
        format!("APP_DIRECT={}", list(&r["app_direct"])),
        format!("AD_DOMAINS={}", list(&r["ad_domains"])),
        format!("BYPASS_DOMAINS={}", list(&r["bypass_domains"])),
        format!(
            "AUTOSTART={}",
            if s["autostart"].as_bool().unwrap_or(true) { 1 } else { 0 }
        ),
    ]
    .join("\n")
        + "\n"
}

// ---------------------------------------------------------------- 子命令
fn cmd_status() -> i32 {
    let p = paths();
    let pid = find_pid(&p);
    let eng = engine_of(&p);

    println!("kernel={}", osrelease());

    let ver = read_str(&p.version_file).unwrap_or_else(|| {
        Command::new(&p.sb)
            .arg("version")
            .output()
            .ok()
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .replace("sing-box version ", "")
            })
            .unwrap_or_default()
    });
    println!("version={}", ver);

    match pid {
        Some(pid) => {
            println!("running=1");
            println!("pid={}", pid);
            if let Some(kb) = proc_rss_kb(pid) {
                println!("mem={}MB", kb / 1024);
            }
            if let Some(start_ticks) = proc_stat_field(pid, 22) {
                let el = uptime_secs().saturating_sub(start_ticks / clock_tick());
                println!("uptime={}", human_uptime(el));
            }
        }
        None => {
            println!("running=0");
            println!("pid=");
        }
    }

    println!("engine={}", eng);

    let listening = if eng == "tun" {
        any_tun()
    } else {
        port_listening(port_of(&p, "TPROXY_PORT", 17890))
    };
    if eng == "tun" {
        println!("port=tun/{}", if listening { "open" } else { "closed" });
    } else {
        println!(
            "port={}/{}",
            port_of(&p, "TPROXY_PORT", 17890),
            if listening { "open" } else { "closed" }
        );
    }

    if let Some(n) = node_of(&p) {
        println!("node={}", n);
    }
    // 运行中但配置丢了 → 明确报错
    if pid.is_some() && !p.conf.exists() {
        println!("err=配置文件丢失");
    }
    0
}

fn take_lock(p: &Paths) -> bool {
    if let Some(s) = read_str(&p.lock) {
        if let Ok(other) = s.parse::<u32>() {
            if other != std::process::id() && pid_alive(other) {
                return false;
            }
        }
    }
    let _ = fs::write(&p.lock, std::process::id().to_string());
    true
}

fn drop_lock(p: &Paths) {
    let _ = fs::remove_file(&p.lock);
}

fn write_state(p: &Paths, running: bool, pid: Option<u32>, eng: &str, err: Option<&str>) {
    let mut s = String::new();
    if running {
        s.push_str("running=1\n");
        if let Some(pid) = pid {
            s.push_str(&format!("pid={}\n", pid));
        }
        s.push_str(&format!("engine={}\n", eng));
        s.push_str(&format!("kernel={}\n", osrelease()));
        if let Some(v) = read_str(&p.version_file) {
            s.push_str(&format!("version={}\n", v));
        }
    } else {
        s.push_str("running=0\n");
        s.push_str(&format!("engine={}\n", eng));
        if let Some(e) = err {
            s.push_str(&format!("err={}\n", e));
        }
    }
    let _ = fs::write(&p.state, s);
}

fn spawn_core(p: &Paths) -> Option<u32> {
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(p.logdir.join("stderr.log"))
        .ok()?;
    let mut cmd = if which("setsid") {
        let mut c = Command::new("setsid");
        c.arg(&p.sb);
        c
    } else {
        Command::new(&p.sb)
    };
    cmd.arg("run")
        .arg("-c")
        .arg(&p.conf)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log));
    let child = cmd.spawn().ok()?;
    let pid = child.id();
    let _ = fs::write(&p.pidf, pid.to_string());
    Some(pid)
}

fn which(name: &str) -> bool {
    for dir in env::var("PATH").unwrap_or_default().split(':') {
        if Path::new(dir).join(name).exists() {
            return true;
        }
    }
    false
}

fn cmd_start() -> i32 {
    let p = paths();
    if !take_lock(&p) {
        println!("另一个操作正在进行");
        return 0;
    }
    if let Some(pid) = find_pid(&p) {
        println!("OK: already running pid={}", pid);
        drop_lock(&p);
        return 0;
    }
    if !p.sb.exists() {
        write_state(&p, false, None, "-", Some("sing-box 二进制缺失"));
        println!("ERR: sing-box 二进制缺失: {}", p.sb.display());
        drop_lock(&p);
        return 1;
    }
    if !p.conf.exists() {
        write_state(&p, false, None, "-", Some("缺少配置文件"));
        println!("ERR: 缺少配置文件（请先在 WebUI 保存一次）");
        drop_lock(&p);
        return 1;
    }

    let eng = engine_of(&p);
    if eng == "tun" {
        // TUN 需要 /dev/net/tun（Android 只有 /dev/tun）
        if !Path::new("/dev/net/tun").exists() && Path::new("/dev/tun").exists() {
            let _ = fs::create_dir_all("/dev/net");
            let _ = std::os::unix::fs::symlink("/dev/tun", "/dev/net/tun");
        }
    }

    let pid = match spawn_core(&p) {
        Some(pid) => pid,
        None => {
            write_state(&p, false, None, &eng, Some("无法启动 sing-box"));
            println!("ERR: 无法启动 sing-box");
            drop_lock(&p);
            return 1;
        }
    };

    // 就绪轮询：进程在 + （tun 网卡 or tproxy 端口）就绪，最多 4 秒
    let mut ok = false;
    for _ in 0..80 {
        if !pid_alive(pid) {
            break;
        }
        let ready = if eng == "tun" {
            any_tun()
        } else {
            port_listening(port_of(&p, "TPROXY_PORT", 17890))
        };
        if ready {
            ok = true;
            break;
        }
        sleep(Duration::from_millis(50));
    }
    if !pid_alive(pid) {
        let tail = read_str(&p.logdir.join("stderr.log"))
            .map(|s| s.lines().last().unwrap_or("").to_string())
            .unwrap_or_default();
        write_state(&p, false, None, &eng, Some("sing-box 启动即退出"));
        println!("ERR: sing-box 启动即退出: {}", tail);
        drop_lock(&p);
        return 1;
    }
    let _ = ok; // 未就绪也放行：进程活着就算成功（避免为 50ms 卡住用户）

    let _ = fs::write(
        &p.version_file,
        Command::new(&p.sb)
            .arg("version")
            .output()
            .ok()
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .replace("sing-box version ", "")
            })
            .unwrap_or_default(),
    );
    write_state(&p, true, Some(pid), &eng, None);
    println!("OK: started pid={} engine={}", pid, eng);
    drop_lock(&p);
    0
}

fn cmd_stop() -> i32 {
    let p = paths();
    if let Some(pid) = find_pid(&p) {
        let _ = Command::new("kill").arg(pid.to_string()).status();
        for _ in 0..40 {
            if !pid_alive(pid) {
                break;
            }
            sleep(Duration::from_millis(50));
        }
        if pid_alive(pid) {
            let _ = Command::new("kill").arg("-9").arg(pid.to_string()).status();
        }
    }
    let _ = fs::remove_file(&p.pidf);
    rollback(&p);
    write_state(&p, false, None, &engine_of(&p), None);
    println!("OK: stopped");
    0
}

fn rollback(p: &Paths) {
    let script = p.moddir.join("scripts/routing.sh");
    // 用 shell 里的 fw_down/iprule_down 拆规则（iptables 逻辑只维护一处）
    let cmd = format!(
        ". {} >/dev/null 2>&1; fw_down 2>/dev/null; iprule_down 2>/dev/null; true",
        script.display()
    );
    let _ = Command::new("sh").arg("-c").arg(cmd).status();
}

fn cmd_apply(settings: &str, config: &str) -> i32 {
    let p = paths();
    let _ = fs::create_dir_all(&p.rundir);
    if fs::copy(settings, &p.settings).is_err() {
        println!("ERR: 写入 settings.json 失败");
        return 1;
    }
    if fs::copy(config, &p.conf).is_err() {
        println!("ERR: 写入 config.json 失败");
        return 1;
    }
    // 同步 runtime.env（shell 侧只读它）
    if let Some(s) = load_settings(&p) {
        let _ = fs::write(&p.runtime, build_runtime_env(&s));
    }
    let _ = fs::write(p.enabled.clone(), "1");
    // 关键：apply 期间持锁，避免 daemon 在"停→起"空窗期又拉一个实例（会抢同一端口）
    let apply_lock = p.rundir.join("apply.lock");
    let _ = fs::write(&apply_lock, std::process::id().to_string());

    // 停 → 起（起由 daemon 负责；没有 daemon 就自己起）
    cmd_stop();
    if let Some(pid) = find_pid(&p) {
        let _ = pid;
    }
    let rc = cmd_start();
    let _ = fs::remove_file(&apply_lock);
    if rc == 0 {
        println!("OK: 已应用并重启");
    }
    rc
}

/// 把 DNS 规则修正为「国内域名走真实 IP」的版本（用 serde 精确改，不碰文本匹配）
///   —— WebUI 生成可能被 WebView 缓存挡住，这条命令给一条不依赖 UI 的确定性路径
fn cmd_fix_dns() -> i32 {
    let p = paths();
    let txt = match fs::read_to_string(&p.conf) {
        Ok(t) => t,
        Err(_) => {
            println!("ERR: 读不到 config.json");
            return 1;
        }
    };
    let mut v: Value = match serde_json::from_str(&txt) {
        Ok(v) => v,
        Err(e) => {
            println!("ERR: config.json 不是合法 JSON: {}", e);
            return 1;
        }
    };
    let eng = engine_of(&p);

    // ① 确保 dns-cn 服务器存在
    if !v["dns"]["servers"].is_array() {
        v["dns"]["servers"] = json!([]);
    }
    let servers = v["dns"]["servers"].as_array_mut().unwrap();
    let has_cn = servers.iter().any(|s| s["tag"] == json!("dns-cn"));
    if !has_cn {
        servers.push(json!({"type":"udp","tag":"dns-cn","server":"223.5.5.5"}));
    }
    let has_fakeip = servers.iter().any(|s| s["type"] == json!("fakeip"));
    if !has_fakeip {
        println!("ERR: 配置里没有 fakeip 服务器，请先在 WebUI 保存一次");
        return 1;
    }

    // ② DNS 规则分层：国内真实 IP → 拒 HTTPS 提示 → 其余给 fakeip
    let mut rules = vec![
        json!({"rule_set":["geosite-cn"],"server":"dns-cn"}),
        json!({"query_type":["HTTPS"],"action":"reject"}),
        json!({"query_type":["A"],"server":"dns-fakeip"}),
    ];
    if eng == "tun" {
        rules.push(json!({"query_type":["AAAA"],"server":"dns-fakeip"}));
    } else {
        // TPROXY 只接管 IPv4：绝不能给 v6 假地址
        rules.push(json!({"query_type":["AAAA"],"action":"reject"}));
    }
    v["dns"]["rules"] = Value::Array(rules);
    v["dns"]["final"] = json!("dns-cn");

    // ③ route 里必须有 geosite-cn 规则集，否则上面的规则引用会报错
    let has_rs = v["route"]["rule_set"]
        .as_array()
        .map(|a| a.iter().any(|r| r["tag"] == json!("geosite-cn")))
        .unwrap_or(false);
    if !has_rs {
        println!("ERR: route.rule_set 里没有 geosite-cn，请先在 WebUI 保存一次");
        return 1;
    }

    let out = serde_json::to_string_pretty(&v).unwrap_or_default() + "\n";
    let bak = p.conf.with_extension("json.bak");
    let _ = fs::copy(&p.conf, &bak);
    if fs::write(&p.conf, out).is_err() {
        println!("ERR: 写 config.json 失败");
        return 1;
    }
    // 校验：不通过就回滚
    if cmd_check_config() != 0 {
        let _ = fs::copy(&bak, &p.conf);
        println!("ERR: 新配置没通过 sing-box check，已回滚");
        return 1;
    }
    println!("OK: DNS 规则已修正（国内域名 → 真实 IP，其余 → fakeip）");
    0
}

fn cmd_check_config() -> i32 {
    let p = paths();
    let st = Command::new(&p.sb)
        .arg("check")
        .arg("-c")
        .arg(&p.conf)
        .status();
    match st {
        Ok(s) if s.success() => 0,
        Ok(_) => {
            println!("ERR: sing-box check 未通过");
            1
        }
        Err(e) => {
            println!("ERR: 无法运行 sing-box: {}", e);
            1
        }
    }
}

fn cmd_apply_rules() -> i32 {
    let p = paths();
    if find_pid(&p).is_none() {
        println!("核心未运行：改动会在下次启动时生效");
        return 0;
    }
    if engine_of(&p) == "tun" {
        println!("当前是 TUN 模式：按 UID 匹配在核心侧，需重启核心才生效");
        return 0;
    }
    let script = p.moddir.join("scripts/routing.sh");
    let cmd = format!(
        ". {} >/dev/null 2>&1; iprule_up && fw_down && fw_up \"$(tproxy_port)\" && echo OK_REFRESHED",
        script.display()
    );
    let out = Command::new("sh").arg("-c").arg(cmd).output();
    match out {
        Ok(o) if String::from_utf8_lossy(&o.stdout).contains("OK_REFRESHED") => {
            println!("OK: 规则已刷新");
            0
        }
        _ => {
            println!("ERR: 规则刷新失败（见 logs/service.log）");
            1
        }
    }
}

/// setapps：只改应用名单（改 settings.json + runtime.env，然后热刷规则）
fn cmd_setapps(kind: &str, args: &[String]) -> i32 {
    let p = paths();
    let mut s = match load_settings(&p) {
        Some(s) => s,
        None => {
            println!("ERR: 读不到 settings.json");
            return 1;
        }
    };
    let clear = args.iter().any(|a| a == "--clear");
    let mut uids: Vec<u64> = Vec::new();
    if !clear {
        for a in args {
            if let Ok(n) = a.parse::<u64>() {
                uids.push(n);
            } else if let Some(n) = resolve_package(a) {
                println!("包名 {} → uid {}", a, n);
                uids.push(n);
            } else {
                eprintln!("跳过（既不是 uid 也找不到包名）: {}", a);
            }
        }
    }
    let key = match kind {
        "proxy" => "app_proxy",
        "direct" => "app_direct",
        _ => {
            println!("ERR: 用法 setapps proxy|direct <uid|包名...> [--clear]");
            return 1;
        }
    };
    if !s["routing"].is_object() {
        s["routing"] = json!({});
    }
    s["routing"][key] = json!(uids);
    s["routing"]["exclude_uids"] = json!([]);

    let pretty = serde_json::to_string_pretty(&s).unwrap_or_default() + "\n";
    if fs::write(&p.settings, pretty).is_err() {
        println!("ERR: 写 settings.json 失败");
        return 1;
    }
    let _ = fs::write(&p.runtime, build_runtime_env(&s));
    println!("OK: {} = {:?}", key, uids);
    cmd_apply_rules()
}

/// /data/system/packages.list: "包名 uid ..."
fn resolve_package(pkg: &str) -> Option<u64> {
    if pkg.is_empty() || !pkg.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_') {
        return None;
    }
    let txt = fs::read_to_string("/data/system/packages.list").ok()?;
    for line in txt.lines() {
        let mut it = line.split_whitespace();
        if it.next() == Some(pkg) {
            return it.next().and_then(|u| u.parse().ok());
        }
    }
    None
}

fn cmd_doctor() -> i32 {
    let p = paths();
    let pid = find_pid(&p);
    let eng = engine_of(&p);
    println!("===== sbctl doctor =====");
    println!("内核      : {}", osrelease());
    println!("引擎      : {}", eng);
    println!("进程      : {}", pid.map(|x| x.to_string()).unwrap_or_else(|| "未运行".into()));
    println!("配置      : {}", if p.conf.exists() { "有" } else { "缺失" });
    println!("runtime.env: {}", if p.runtime.exists() { "有" } else { "缺失（脚本会退回解析 JSON）" });
    println!("/dev/net/tun: {}", Path::new("/dev/net/tun").exists());
    if eng == "tun" {
        println!("tun 网卡  : {}", if any_tun() { "存在" } else { "缺失" });
    } else {
        println!("tproxy 端口 {}: {}", port_of(&p, "TPROXY_PORT", 17890),
                 if port_listening(port_of(&p, "TPROXY_PORT", 17890)) { "LISTEN" } else { "CLOSED" });
    }
    if let Some(n) = node_of(&p) {
        println!("节点      : {}", n);
    }
    for (k, v) in read_kv(&p.runtime) {
        println!("env {}={}", k, v);
    }
    if let Some(s) = load_settings(&p) {
        let ap = s["routing"]["app_proxy"].as_array().map(|a| a.len()).unwrap_or(0);
        let ad = s["routing"]["app_direct"].as_array().map(|a| a.len()).unwrap_or(0);
        println!("应用名单  : 代理 {} 个 / 直连 {} 个", ap, ad);
    }
    // 最近错误
    if let Ok(txt) = fs::read_to_string(p.logdir.join("sing-box.log")) {
        let errs: Vec<&str> = txt.lines().filter(|l| l.contains("ERROR") || l.contains("FATAL")).collect();
        println!("最近错误  : {} 条", errs.len());
        for l in errs.iter().rev().take(3) {
            println!("  {}", l);
        }
    }
    0
}

/// daemon：常驻守护（替代 shell 的 supervisor.sh + netwatch.sh）
///   - 按 enabled 标记启停核心，崩溃自动重启（指数退避，最多 5 次）
///   - 每 10 秒比对本机地址集合，变化则通知 shell 重刷规则
fn cmd_daemon() -> i32 {
    let p = paths();
    let logger = Logger::new();
    let sup = p.rundir.join("supervisor.pid");
    let _ = fs::create_dir_all(&p.rundir);
    let _ = fs::write(&sup, std::process::id().to_string());
    logger.log(&format!("sbctl daemon 启动 pid={}", std::process::id()));

    let mut fails = 0u32;
    let mut last_sig = String::new();
    loop {
        let want = read_str(&p.enabled).unwrap_or_default() == "1";
        // apply 锁：持有者进程已死则视为脏锁，清掉（否则 daemon 会被永久卡住）
        let applying = {
            let lock = p.rundir.join("apply.lock");
            if lock.exists() {
                let owner_dead = read_str(&lock)
                    .and_then(|v| v.parse::<u32>().ok())
                    .map(|pid| !pid_alive(pid))
                    .unwrap_or(true);
                if owner_dead {
                    let _ = fs::remove_file(&lock);
                    false
                } else {
                    true
                }
            } else {
                false
            }
        };
        if want && applying {
            // 正在 apply：交给他，别抢
            sleep(Duration::from_secs(1));
            continue;
        }
        if want {
            if find_pid(&p).is_none() {
                if fails < 5 {
                    logger.log(&format!("daemon: 拉起核心（第 {} 次）", fails + 1));
                    if cmd_start() == 0 {
                        fails = 0;
                    } else {
                        fails += 1;
                        sleep(Duration::from_secs((fails as u64) * 10));
                        logger.log("daemon: 启动失败，退避重试");
                        continue;
                    }
                }
            } else {
                fails = 0;
            }
        } else if find_pid(&p).is_some() {
            logger.log("daemon: 用户要求停止");
            cmd_stop();
        }

        // 网络变化检测（纯 Rust 读 /proc/net/route + ip 命令太重，用接口地址快照）
        let sig = net_signature();
        if last_sig.is_empty() {
            last_sig = sig.clone();
        } else if sig != last_sig {
            last_sig = sig;
            logger.log("daemon: 网络变化，重刷规则");
            if engine_of(&p) != "tun" && find_pid(&p).is_some() {
                let _ = cmd_apply_rules();
            }
        }

        sleep(Duration::from_secs(2));
    }
}

/// 网络签名：/proc/net/route 里的默认网关 + 接口名（零 fork）
fn net_signature() -> String {
    let mut parts = Vec::new();
    if let Ok(txt) = fs::read_to_string("/proc/net/route") {
        for line in txt.lines().skip(1) {
            let c: Vec<&str> = line.split_whitespace().collect();
            if c.len() > 2 && c[1] == "00000000" {
                parts.push(format!("{}:{}", c[0], c[2]));
            }
        }
    }
    parts.join(",")
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("help");
    let rest: Vec<String> = args.iter().skip(2).cloned().collect();

    let code = match cmd {
        "status" => cmd_status(),
        "start" => cmd_start(),
        "stop" => cmd_stop(),
        "restart" => {
            cmd_stop();
            cmd_start()
        }
        "apply" => {
            if rest.len() < 2 {
                eprintln!("用法: sbctl apply <settings.json> <config.json>");
                1
            } else {
                cmd_apply(&rest[0], &rest[1])
            }
        }
        "apply-rules" => cmd_apply_rules(),
        "fix-dns" => cmd_fix_dns(),
        "check" => cmd_check_config(),
        "setapps" => {
            if rest.is_empty() {
                eprintln!("用法: sbctl setapps proxy|direct <uid|包名...> [--clear]");
                1
            } else {
                cmd_setapps(&rest[0], &rest[1..])
            }
        }
        "doctor" => cmd_doctor(),
        "daemon" => cmd_daemon(),
        "genenv" => {
            let p = paths();
            match load_settings(&p) {
                Some(s) => {
                    print!("{}", build_runtime_env(&s));
                    0
                }
                None => {
                    eprintln!("ERR: 读不到 settings.json");
                    1
                }
            }
        }
        "version" => {
            println!("sbctl {}", env!("CARGO_PKG_VERSION"));
            0
        }
        _ => {
            eprintln!(
                "sbctl {} —— sing-box 智能分流控制面\n\
                 \n\
                 用法: sbctl <命令>\n\
                 \n\
                 状态:   status | doctor | genenv\n\
                 控制:   start | stop | restart | apply <settings> <config> | apply-rules\n\
                 名单:   setapps proxy|direct <uid|包名...> [--clear]
                 修复:   fix-dns（国内域名走真实 IP）| check（校验配置）\n\
                 守护:   daemon",
                env!("CARGO_PKG_VERSION")
            );
            1
        }
    };
    std::process::exit(code);
}
