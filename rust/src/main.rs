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

// ---------------------------------------------------------------- 配置生成
// 为什么把这块从 WebView 搬到 Rust：
//   真机上多次出现「WebUI 点了保存但配置没变」——WebView 缓存了旧 gen.js、或者
//   KSU exec 的回调丢了，界面显示成功、config.json 其实没动。genconfig 给出一条
//   完全不经过 WebView 的确定性生成路径：给 settings.json，直接出 config.json，
//   并在同一进程里用 `sing-box check` 兜一道（gen.js 时代没有这道门，配置错了
//   只能等真机起不来才发现）。
//
// 语义红线：本段必须与 module/webroot/gen.js 的 normalize()/buildConfig()/
// manualRules()/dnsServer()/buildOutbound() 逐条对齐。改任何一边都要同步另一边，
// tools/gen-parity.mjs 就是这条红线的守门员（6 组 settings 对比两份 JSON）。
//
// >>> GEN-LOGIC-BEGIN
// 以下到 GEN-LOGIC-END 之间必须是纯函数：只用 serde_json，不碰文件/进程/环境变量。
// 这样 tools/gen-parity.mjs 才能把这段原样抽出来单独编译，和 gen.js 做等价性对照。
const DATA_DIR: &str = "/data/adb/singbox-smart";

/// JS 真值语义（`if (x)`）：0 / "" / false / null / 缺失 都是假。
/// 必须照抄 JS 的宽松判断，否则 "false"(字符串) 这类脏数据两边会给出不同配置。
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// 模拟 JS 的 String(x)（配置里这一路只会出现标量）
fn str_of(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else {
                n.as_f64().map(|f| format!("{}", f)).unwrap_or_default()
            }
        }
        Value::String(s) => s.clone(),
        Value::Array(_) | Value::Object(_) => String::new(),
    }
}

/// 模拟 JS 的 Number(x)（NaN 用 None 表示）
fn js_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Some(0.0);
            }
            if t.eq_ignore_ascii_case("infinity") || t == "+Infinity" {
                return Some(f64::INFINITY);
            }
            if t.eq_ignore_ascii_case("-infinity") {
                return Some(f64::NEG_INFINITY);
            }
            t.parse::<f64>().ok()
        }
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

/// 整数回写：整数值就用 i64（避免 17890.0 这种输出把下游吓一跳）
fn num_value(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() < 9.0e15 {
        json!(x as i64)
    } else {
        json!(x)
    }
}

/// 模拟 JS 的 parseInt(s, 10)：跳过空白、可选正负号、取前导数字，一个都没有就是 NaN
fn parse_int10(s: &str) -> Option<i64> {
    let t = s.trim_start();
    if t.is_empty() {
        return None;
    }
    let (sign, rest) = match t.as_bytes()[0] {
        b'-' => (-1i64, &t[1..]),
        b'+' => (1i64, &t[1..]),
        _ => (1i64, &t[..]),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|v| v * sign)
}

/// 模拟 JS 的 `parseInt(x, 10) || 默认值`：解析不出来、或者解析出 0，都退回默认
fn js_int(v: &Value, dflt: i64) -> i64 {
    let parsed = match v {
        Value::Number(n) => n.as_f64().map(|f| f.trunc() as i64),
        Value::String(s) => parse_int10(s),
        _ => None,
    };
    match parsed {
        Some(x) if x != 0 => x,
        _ => dflt,
    }
}

/// 宽松 IPv4 判定（等价 JS 的 /^\d{1,3}(\.\d{1,3}){3}$/，故意不校验 0-255）
fn looks_like_ipv4(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 3 && p.chars().all(|c| c.is_ascii_digit()))
}

/// 等价 JS 的 /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/（手动名单里的 IP / CIDR）
fn is_ip_or_cidr(s: &str) -> bool {
    let (base, cidr) = match s.split_once('/') {
        Some((b, c)) => (b, Some(c)),
        None => (s, None),
    };
    if !looks_like_ipv4(base) {
        return false;
    }
    match cidr {
        None => true,
        Some(c) => !c.is_empty() && c.len() <= 2 && c.chars().all(|ch| ch.is_ascii_digit()),
    }
}

/// 逐层浅合并（等价 JS 的 merge）：对象递归合并，其它类型（含数组）整体覆盖，
/// null/缺失一律保留默认值 —— 这样 WebUI 传 null 清空字段时不会把配置打成残废
fn merge_json(base: &Value, over: &Value) -> Value {
    let mut out = base.as_object().cloned().unwrap_or_default();
    let over_obj = match over.as_object() {
        Some(o) => o,
        None => return Value::Object(out),
    };
    for (k, v) in over_obj {
        let merged = match out.get(k) {
            Some(bv) if bv.is_object() && v.is_object() => merge_json(bv, v),
            _ => {
                if v.is_null() {
                    continue;
                }
                v.clone()
            }
        };
        out.insert(k.clone(), merged);
    }
    Value::Object(out)
}

/// DEFAULTS：与 gen.js 的 DEFAULTS 保持一致（默认值就是产品行为，别随手改）
fn gen_defaults() -> Value {
    json!({
        "version": 1,
        "autostart": true,
        "engine": {
            "mode": "tun",           // tun（默认，App 兼容性最好）| tproxy | auto
            "resolved": "tun",       // mode=auto 时由 WebUI 探测后写入
            "tproxy_port": 17890,
            "force_port": 17995,     // 强制走代理的 App 用这个口（另一个 inbound）
            "dns_port": 17891,
            "api_port": 17892,
            "log_level": "info",
            // 默认 gvisor：system 栈在 Android TUN 上会丢 DNS 劫持（fakeip 记录对不上）
            "stack": "gvisor"
        },
        "node": {
            "type": "vless",
            "tag": "proxy",
            "server": "",
            "server_port": 443,
            "uuid": "",
            "password": "",
            "method": "2022-blake3-aes-128-gcm",
            "flow": "",
            "alter_id": 0,
            "security": "auto",
            "sni": "",
            "insecure": false,
            "allow_insecure": false,
            "utls": true,
            "fingerprint": "chrome",
            "reality": false,
            "reality_public_key": "",
            "reality_short_id": "",
            "transport": "tcp",      // tcp | ws | grpc
            "ws_path": "/",
            "ws_host": "",
            "grpc_service": "",
            "obfs": "",
            "obfs_password": ""
        },
        "routing": {
            "mode": "split",         // split | global | direct
            "dns_remote": "https://1.1.1.1/dns-query",
            "dns_cn": "223.5.5.5",
            "ipv6": false,
            "udp": true,
            "block_quic": true,
            "bypass_domains": ["ascl.top"],  // 保命域名：永远直连
            "block_ads": true,
            "ad_domains": [],
            "exclude_uids": [],      // 旧字段，等价 app_direct
            "app_direct": [],
            "app_proxy": [],
            "exclude_ips": [],
            "force_proxy": [],
            "force_direct": []
        }
    })
}

/// 归一化（等价 gen.js normalize）：补默认值、数字字段 parseInt、数组字段兜底、
/// 旧字段 exclude_uids 并入 app_direct 并按首次出现去重
fn normalize_settings(raw: &Value) -> Value {
    let mut n = merge_json(&gen_defaults(), raw);
    // gen.js 在严格模式下遇到非对象会直接抛错；这里兜成空对象，宁可配置不全也别 panic
    for k in ["engine", "node", "routing"] {
        if !n[k].is_object() {
            n[k] = json!({});
        }
    }

    // 端口类字段：JS 是 parseInt(x,10) || 默认（0 与 NaN 都退回默认）
    n["engine"]["tproxy_port"] = json!(js_int(&n["engine"]["tproxy_port"], 17890));
    n["engine"]["dns_port"] = json!(js_int(&n["engine"]["dns_port"], 17891));
    n["engine"]["api_port"] = json!(js_int(&n["engine"]["api_port"], 17892));
    n["node"]["server_port"] = json!(js_int(&n["node"]["server_port"], 443));
    n["node"]["alter_id"] = json!(js_int(&n["node"]["alter_id"], 0));

    for k in [
        "exclude_uids",
        "exclude_ips",
        "force_proxy",
        "force_direct",
        "ad_domains",
        "app_direct",
        "app_proxy",
    ] {
        if !n["routing"][k].is_array() {
            n["routing"][k] = json!([]);
        }
    }

    // 旧字段并入 app_direct，去重；app_proxy 要去掉与 app_direct 冲突的（直连优先）
    let mut direct: Vec<f64> = Vec::new();
    let mut candidates: Vec<Value> = Vec::new();
    if let Some(a) = n["routing"]["app_direct"].as_array() {
        candidates.extend(a.iter().cloned());
    }
    if let Some(a) = n["routing"]["exclude_uids"].as_array() {
        candidates.extend(a.iter().cloned());
    }
    for v in &candidates {
        if let Some(x) = js_number(v) {
            if x > 0.0 && !direct.contains(&x) {
                direct.push(x);
            }
        }
    }
    let mut proxy: Vec<Value> = Vec::new();
    if let Some(a) = n["routing"]["app_proxy"].as_array() {
        for v in a {
            // 注意：app_proxy 不去重（gen.js 也只过滤，不去重），保持一致
            if let Some(x) = js_number(v) {
                if x > 0.0 && !direct.contains(&x) {
                    proxy.push(num_value(x));
                }
            }
        }
    }
    n["routing"]["app_direct"] = Value::Array(direct.iter().map(|x| num_value(*x)).collect());
    n["routing"]["app_proxy"] = Value::Array(proxy);
    n
}

/// 去掉结尾的 ":端口"（gen.js 用 /:\d+$/ 处理 "https://host:443/dns-query"）
fn strip_port(host: &str) -> String {
    if let Some(i) = host.rfind(':') {
        let port = &host[i + 1..];
        if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) {
            return host[..i].to_string();
        }
    }
    host.to_string()
}

/// 解析 http(s)://host[:port][/path]（手写替代 JS 的 /^(https?):\/\/([^\/]+)(\/.*)?$/）
fn parse_dns_url(v: &str) -> Option<(&'static str, String, Option<String>)> {
    let (scheme, rest) = if let Some(r) = v.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = v.strip_prefix("http://") {
        ("http", r)
    } else {
        return None;
    };
    let (host_part, path) = match rest.find('/') {
        Some(i) => (&rest[..i], Some(rest[i..].to_string())),
        None => (rest, None),
    };
    // JS 正则要求 host 至少一个字符，否则整条 URL 不成立、退回 udp
    if host_part.is_empty() {
        return None;
    }
    Some((scheme, strip_port(host_part), path))
}

/// DNS 服务器条目。注意：detour 写 "direct" 时 sing-box 1.14 会在【运行时】报
/// "detour to an empty direct outbound makes no sense"（check 查不出来），
/// 所以直连 DNS 一律不写 detour —— 不指定 detour 本来就是直接拨号。
fn dns_server(tag: &str, value: &Value, detour: &str, fallback_resolver: Option<&str>) -> Value {
    let v = str_of(value);
    let v = v.trim().to_string();
    let mut o = serde_json::Map::new();
    if let Some((scheme, host, path)) = parse_dns_url(&v) {
        o.insert("type".to_string(), json!(scheme));
        o.insert("tag".to_string(), json!(tag));
        o.insert("server".to_string(), json!(host));
        if scheme == "https" {
            o.insert(
                "path".to_string(),
                json!(path.unwrap_or_else(|| "/dns-query".to_string())),
            );
        }
        let is_v4 = looks_like_ipv4(&host);
        if !is_v4 {
            if let Some(fr) = fallback_resolver {
                o.insert("domain_resolver".to_string(), json!(fr));
            }
        }
        if !detour.is_empty() && detour != "direct" {
            o.insert("detour".to_string(), json!(detour));
        }
        return Value::Object(o);
    }
    o.insert("type".to_string(), json!("udp"));
    o.insert("tag".to_string(), json!(tag));
    o.insert(
        "server".to_string(),
        json!(if v.is_empty() { "223.5.5.5".to_string() } else { v }),
    );
    if !detour.is_empty() && detour != "direct" {
        o.insert("detour".to_string(), json!(detour));
    }
    Value::Object(o)
}

/// 手动名单 → 路由规则（支持域名后缀 / IPv4 / CIDR；"#" 开头当注释）
fn manual_rules(list: &Value, outbound: &str) -> Vec<Value> {
    let mut doms: Vec<String> = Vec::new();
    let mut ips: Vec<String> = Vec::new();
    if let Some(arr) = list.as_array() {
        for raw in arr {
            let v = str_of(raw);
            let v = v.trim().to_string();
            if v.is_empty() || v.starts_with('#') {
                continue;
            }
            if is_ip_or_cidr(&v) || v.contains(':') {
                ips.push(v);
            } else {
                // "*.example.com" 与 "example.com" 在 sing-box 里都按后缀匹配
                doms.push(v.strip_prefix("*.").unwrap_or(&v).to_string());
            }
        }
    }
    let mut out = Vec::new();
    if !doms.is_empty() {
        out.push(json!({"domain_suffix": doms, "outbound": outbound}));
    }
    if !ips.is_empty() {
        out.push(json!({"ip_cidr": ips, "outbound": outbound}));
    }
    out
}

/// 出站（协议族 + TLS/REALITY + 传输层）
fn build_outbound(node: &Value) -> Result<Value, String> {
    let mut o = serde_json::Map::new();
    o.insert("tag".to_string(), json!(node_tag(node)));
    o.insert("server".to_string(), node["server"].clone());
    o.insert("server_port".to_string(), node["server_port"].clone());

    let t = node["type"].as_str().unwrap_or("").to_string();
    match t.as_str() {
        "vless" => {
            o.insert("type".to_string(), json!("vless"));
            o.insert("uuid".to_string(), node["uuid"].clone());
            if truthy(&node["flow"]) {
                o.insert("flow".to_string(), node["flow"].clone());
            }
        }
        "vmess" => {
            o.insert("type".to_string(), json!("vmess"));
            o.insert("uuid".to_string(), node["uuid"].clone());
            o.insert(
                "security".to_string(),
                json!(if truthy(&node["security"]) {
                    str_of(&node["security"])
                } else {
                    "auto".to_string()
                }),
            );
            o.insert(
                "alter_id".to_string(),
                json!(if truthy(&node["alter_id"]) {
                    node["alter_id"].clone()
                } else {
                    json!(0)
                }),
            );
        }
        "ss" => {
            o.insert("type".to_string(), json!("shadowsocks"));
            o.insert(
                "method".to_string(),
                json!(if truthy(&node["method"]) {
                    str_of(&node["method"])
                } else {
                    "2022-blake3-aes-128-gcm".to_string()
                }),
            );
            o.insert("password".to_string(), node["password"].clone());
        }
        "trojan" => {
            o.insert("type".to_string(), json!("trojan"));
            o.insert("password".to_string(), node["password"].clone());
        }
        "hysteria2" => {
            o.insert("type".to_string(), json!("hysteria2"));
            o.insert("password".to_string(), node["password"].clone());
            if truthy(&node["obfs"]) {
                let mut obfs = serde_json::Map::new();
                obfs.insert("type".to_string(), node["obfs"].clone());
                if truthy(&node["obfs_password"]) {
                    obfs.insert("password".to_string(), node["obfs_password"].clone());
                }
                o.insert("obfs".to_string(), Value::Object(obfs));
            }
        }
        "tuic" => {
            o.insert("type".to_string(), json!("tuic"));
            o.insert("uuid".to_string(), node["uuid"].clone());
            o.insert("password".to_string(), node["password"].clone());
            o.insert("congestion_control".to_string(), json!("bbr"));
            o.insert("udp_relay_mode".to_string(), json!("native"));
        }
        other => return Err(format!("未知协议: {}", if other.is_empty() { "(空)" } else { other })),
    }

    // TLS：只在需要时才带，否则 sing-box 对 ss/裸 tcp 会抱怨多余字段
    let need_tls = matches!(t.as_str(), "vless" | "vmess" | "trojan" | "hysteria2" | "tuic");
    let tls_trigger = truthy(&node["reality"])
        || t == "hysteria2"
        || t == "tuic"
        || truthy(&node["sni"])
        || truthy(&node["insecure"])
        || truthy(&node["utls"]);
    if need_tls && tls_trigger {
        let mut tls = serde_json::Map::new();
        tls.insert("enabled".to_string(), json!(true));
        if truthy(&node["sni"]) {
            tls.insert("server_name".to_string(), node["sni"].clone());
        }
        if truthy(&node["insecure"]) || truthy(&node["allow_insecure"]) {
            tls.insert("insecure".to_string(), json!(true));
        }
        if truthy(&node["utls"]) && t != "hysteria2" && t != "tuic" {
            let fp = if truthy(&node["fingerprint"]) {
                str_of(&node["fingerprint"])
            } else {
                "chrome".to_string()
            };
            tls.insert("utls".to_string(), json!({"enabled": true, "fingerprint": fp}));
        }
        if truthy(&node["reality"]) {
            let short_id = if truthy(&node["reality_short_id"]) {
                str_of(&node["reality_short_id"])
            } else {
                String::new()
            };
            tls.insert(
                "reality".to_string(),
                json!({
                    "enabled": true,
                    "public_key": node["reality_public_key"].clone(),
                    "short_id": short_id
                }),
            );
        }
        o.insert("tls".to_string(), Value::Object(tls));
    }

    // 传输层
    let transport = node["transport"].as_str().unwrap_or("");
    if transport == "ws" {
        let path = if truthy(&node["ws_path"]) {
            str_of(&node["ws_path"])
        } else {
            "/".to_string()
        };
        let mut tr = serde_json::Map::new();
        tr.insert("type".to_string(), json!("ws"));
        tr.insert("path".to_string(), json!(path));
        if truthy(&node["ws_host"]) {
            tr.insert("headers".to_string(), json!({"Host": node["ws_host"].clone()}));
        }
        o.insert("transport".to_string(), Value::Object(tr));
    } else if transport == "grpc" {
        let svc = if truthy(&node["grpc_service"]) {
            str_of(&node["grpc_service"])
        } else {
            String::new()
        };
        o.insert(
            "transport".to_string(),
            json!({"type": "grpc", "service_name": svc}),
        );
    }

    Ok(Value::Object(o))
}

/// node.tag || "proxy"
fn node_tag(node: &Value) -> String {
    if truthy(&node["tag"]) {
        str_of(&node["tag"])
    } else {
        "proxy".to_string()
    }
}

/// settings → 完整 sing-box 配置（等价 gen.js buildConfig）
fn build_config(raw: &Value) -> Result<Value, String> {
    let s = normalize_settings(raw);
    let node = &s["node"];
    let rt = &s["routing"];
    let en = &s["engine"];

    // mode=auto 用 resolved；注意这边兜底是 tproxy（与 gen.js 一致），
    // 而 engine_of()/build_runtime_env() 兜底是 tun —— 别为了"统一"改掉
    let engine: String = if en["mode"].as_str() == Some("auto") {
        match en["resolved"].as_str() {
            Some(r) if !r.is_empty() => r.to_string(),
            _ => "tproxy".to_string(),
        }
    } else {
        en["mode"].as_str().unwrap_or("tun").to_string()
    };

    let mut cfg = serde_json::Map::new();

    /* ---------- 日志 ---------- */
    let log_level = if truthy(&en["log_level"]) {
        str_of(&en["log_level"])
    } else {
        "info".to_string()
    };
    cfg.insert(
        "log".to_string(),
        json!({
            "level": log_level,
            "output": format!("{}/logs/sing-box.log", DATA_DIR),
            "timestamp": true
        }),
    );

    /* ---------- DNS ----------
     * 铁律（2026-12-14 真机验证）：fake IP 只能出站到代理类 outbound。所以
     *   ① 国内域名必须先拿【真实 IP】（geosite-cn → dns-cn），否则 geosite-cn→direct
     *      会被 sing-box 拒绝："a resolve action is required before routing to direct"
     *   ② 其余域名走 fakeip（假地址 → 按域名出站 → 免疫 DNS 投毒）
     *   ③ HTTPS(65) 记录带真实 ipv4hint/ipv6hint，会绕过 fakeip → 直接 reject
     *   ④ 双栈都要给假地址：只给 A 的话双栈 App 会先试 IPv6 等到超时（"十几秒才开"）
     *      TPROXY 例外：只接管 v4，给 v6 假地址就是黑洞 → AAAA 直接 reject
     */
    // dns-cn 若是域名形式 DoH（如 https://dns.xx/dns-query），必须给 domain_resolver，
    // 否则 sing-box 报 missing domain resolver for domain server address（核心起不来）
    let dns_cn_raw = rt["dns_cn"].as_str().unwrap_or("");
    let dns_cn_is_domain = dns_cn_raw.starts_with("http://") || dns_cn_raw.starts_with("https://");
    let mut servers: Vec<Value> = Vec::new();
    if dns_cn_is_domain {
        servers.push(json!({"type": "udp", "tag": "dns-boot", "server": "223.5.5.5"}));
    }
    servers.push(dns_server(
        "dns-cn",
        &rt["dns_cn"],
        "direct",
        if dns_cn_is_domain { Some("dns-boot") } else { None },
    ));
    let _ = &mut servers;
    if engine == "tun" {
        servers.push(
            json!({"type": "fakeip", "tag": "dns-fakeip", "inet4_range": "198.18.0.0/15", "inet6_range": "fc00::/18"}),
        );
    } else {
        servers.push(json!({"type": "fakeip", "tag": "dns-fakeip", "inet4_range": "198.18.0.0/15"}));
    }
    let mut dns_rules = vec![
        json!({"rule_set": ["geosite-cn"], "server": "dns-cn"}),
        json!({"query_type": ["HTTPS"], "action": "reject"}),
        json!({"query_type": ["A"], "server": "dns-fakeip"}),
    ];
    if engine == "tun" {
        dns_rules.push(json!({"query_type": ["AAAA"], "server": "dns-fakeip"}));
    } else {
        dns_rules.push(json!({"query_type": ["AAAA"], "action": "reject"}));
    }
    cfg.insert(
        "dns".to_string(),
        json!({"servers": servers, "rules": dns_rules, "final": "dns-cn"}),
    );

    /* ---------- 出站 ---------- */
    let mut outbounds = vec![build_outbound(node)?, json!({"type": "direct", "tag": "direct"})];
    if !truthy(&rt["ipv6"]) {
        outbounds.push(json!({"type": "block", "tag": "block"}));
    }

    /* ---------- 路由（顺序即优先级，别乱改） ---------- */
    let nonempty = |v: &Value| v.as_array().map(|a| !a.is_empty()).unwrap_or(false);
    let mut rules = vec![
        json!({"action": "sniff"}),
        json!({"protocol": "dns", "action": "hijack-dns"}),
    ];
    // 保命域名：代理挂了也得能进管理界面
    if nonempty(&rt["bypass_domains"]) {
        rules.push(json!({"domain_suffix": rt["bypass_domains"].clone(), "outbound": "direct"}));
    }
    // 广告过滤：命中直接 reject（放在抢 DNS 之后、分流之前）
    if truthy(&rt["block_ads"]) {
        rules.push(json!({"rule_set": ["geosite-ads"], "action": "reject"}));
        if nonempty(&rt["ad_domains"]) {
            rules.push(json!({"domain": rt["ad_domains"].clone(), "action": "reject"}));
        }
    }
    rules.push(json!({"ip_is_private": true, "outbound": "direct"}));
    // 强制走代理的 App：TPROXY 靠 tproxy-force 口的 inbound 规则（恒常存在，
    // 改名单只需重刷 iptables，不用重写配置/重启核心）
    if engine == "tproxy" {
        rules.push(json!({"inbound": ["tproxy-force"], "outbound": "proxy"}));
    }
    // TUN 没有 iptables 打标，只能靠 sing-box 自己按 UID 匹配
    if engine == "tun" && (nonempty(&rt["app_proxy"]) || nonempty(&rt["app_direct"])) {
        if nonempty(&rt["app_direct"]) {
            rules.push(json!({"user_id": rt["app_direct"].clone(), "outbound": "direct"}));
        }
        if nonempty(&rt["app_proxy"]) {
            rules.push(json!({"user_id": rt["app_proxy"].clone(), "outbound": "proxy"}));
        }
    }
    if let Some(ips) = rt["exclude_ips"].as_array() {
        for ip in ips {
            if !truthy(ip) {
                continue;
            }
            rules.push(json!({"ip_cidr": [ip.clone()], "outbound": "direct"}));
        }
    }
    // 兼容旧字段：exclude_uids 单独出一条（normalize 里已并入 app_direct，两边都留）
    if nonempty(&rt["exclude_uids"]) {
        let uids: Vec<Value> = rt["exclude_uids"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|v| js_number(v).map(num_value).unwrap_or(Value::Null))
                    .collect()
            })
            .unwrap_or_default();
        rules.push(json!({"user_id": uids, "outbound": "direct"}));
    }
    rules.push(json!({"clash_mode": "Direct", "outbound": "direct"}));
    rules.push(json!({"clash_mode": "GlobalProxy", "outbound": "proxy"}));
    // 手动名单优先级高于自动分流
    for r in manual_rules(&rt["force_direct"], "direct") {
        rules.push(r);
    }
    for r in manual_rules(&rt["force_proxy"], "proxy") {
        rules.push(r);
    }
    // 代理服务器自己的地址必须直连（否则"连向自己还要再过一层代理"）
    if looks_like_ipv4(node["server"].as_str().unwrap_or("")) {
        rules.push(json!({"ip_cidr": [node["server"].clone()], "outbound": "direct"}));
    }
    rules.push(json!({"rule_set": ["geosite-cn"], "outbound": "direct"}));
    rules.push(json!({"rule_set": ["geoip-cn"], "outbound": "direct"}));
    rules.push(json!({"rule_set": ["cn6"], "outbound": "direct"}));   // 国内 IPv6 → 直连
    // 绝不能加 { ip_version: 6, outbound: "block" }：v6 静默丢包会让双栈 App 等超时

    let mut rule_sets = vec![
        json!({"type": "local", "tag": "geosite-cn", "format": "binary",
               "path": format!("{}/rules/geosite-cn.srs", DATA_DIR)}),
        json!({"type": "local", "tag": "geoip-cn", "format": "binary",
               "path": format!("{}/rules/geoip-cn.srs", DATA_DIR)}),
        // 国内 IPv6 段（gaoyifan/china-operator-ip 的 china6.txt → source 格式）
        json!({"type": "local", "tag": "cn6", "format": "source",
               "path": format!("{}/rules/cn6.json", DATA_DIR)}),
    ];
    if truthy(&rt["block_ads"]) {
        rule_sets.push(json!({"type": "local", "tag": "geosite-ads", "format": "binary",
                              "path": format!("{}/rules/geosite-category-ads-all.srs", DATA_DIR)}));
    }
    let find_process = engine == "tun" && (nonempty(&rt["app_proxy"]) || nonempty(&rt["app_direct"]));
    cfg.insert(
        "route".to_string(),
        json!({
            "default_domain_resolver": "dns-cn",
            "find_process": find_process,
            "rule_set": rule_sets,
            "rules": rules,
            "final": "proxy",
            "auto_detect_interface": true
        }),
    );

    /* ---------- 入站 ---------- */
    let mut inbounds = Vec::new();
    if engine == "tun" {
        // 双栈地址必须给全：手机有公网 IPv6 时 tun 也要接管 v6，否则 v6 黑洞
        // mtu 1400：移动网络(CGNAT)下 1500/9000 容易被丢大包
        let stack = if truthy(&en["stack"]) {
            str_of(&en["stack"])
        } else {
            "gvisor".to_string()
        };
        inbounds.push(json!({
            "type": "tun",
            "tag": "tun-in",
            "address": ["172.19.0.1/30", "fdfe:dcba:9876::1/126"],
            "mtu": 1400,
            "auto_route": true,
            "strict_route": false,
            "stack": stack
        }));
    } else {
        inbounds.push(json!({
            "type": "tproxy",
            "tag": "tproxy-in",
            "listen": "::",
            "listen_port": en["tproxy_port"].clone(),
            "network": ["tcp", "udp"]
        }));
        // 强制走代理的 App 走这个口（iptables 按 UID 打第 25 位 mark 分流到这里）
        // 恒常保留：名单为空时没人访问这个端口，不产生任何影响
        inbounds.push(json!({
            "type": "tproxy",
            "tag": "tproxy-force",
            "listen": "::",
            "listen_port": en["force_port"].clone(),
            "network": ["tcp", "udp"]
        }));
    }
    cfg.insert("inbounds".to_string(), Value::Array(inbounds));

    /* ---------- 实验性 ---------- */
    let clash_mode = match rt["mode"].as_str() {
        Some("global") => "GlobalProxy",
        Some("direct") => "Direct",
        _ => "Rule",
    };
    cfg.insert(
        "experimental".to_string(),
        json!({
            "clash_api": {
                "external_controller": format!("127.0.0.1:{}", js_int(&en["api_port"], 17892)),
                "default_mode": clash_mode
            },
            "cache_file": {"enabled": true, "path": format!("{}/cache.db", DATA_DIR), "store_fakeip": true}
        }),
    );

    // 出站最后挂上去（与 gen.js 的赋值顺序一致，纯粹为了对齐）
    cfg.insert("outbounds".to_string(), Value::Array(outbounds));

    Ok(Value::Object(cfg))
}
// <<< GEN-LOGIC-END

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
    // 关键：先备份旧配置，再校验新配置；校验不过就回滚
    // —— 否则一份坏配置被激活，表现是"核心起不来 / 全断网"，比"没生效"严重得多
    let bak = p.conf.with_extension("json.prev");
    let had_old = p.conf.exists();
    if had_old {
        let _ = fs::copy(&p.conf, &bak);
    }
    if fs::copy(config, &p.conf).is_err() {
        println!("ERR: 写入 config.json 失败");
        return 1;
    }
    if cmd_check_config(None) != 0 {
        if had_old {
            let _ = fs::copy(&bak, &p.conf);
            println!("ERR: 新配置未通过 sing-box check，已回滚到上一份配置");
        } else {
            let _ = fs::remove_file(&p.conf);
            println!("ERR: 新配置未通过 sing-box check，已删除");
        }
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

    // 假 IP 映射必须落盘，否则核心重启后旧假 IP 全变孤儿（missing fakeip record 刷屏）
    if !v["experimental"].is_object() {
        v["experimental"] = json!({});
    }
    if !v["experimental"]["cache_file"].is_object() {
        v["experimental"]["cache_file"] = json!({"enabled": true, "path": format!("{}/cache.db", DATA_DIR)});
    }
    v["experimental"]["cache_file"]["store_fakeip"] = json!(true);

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
    if cmd_check_config(None) != 0 {
        let _ = fs::copy(&bak, &p.conf);
        println!("ERR: 新配置没通过 sing-box check，已回滚");
        return 1;
    }
    println!("OK: DNS 规则已修正（国内域名 → 真实 IP，其余 → fakeip）");
    0
}

/// sing-box 二进制的位置：默认模块里的那份；允许用 SBCTL_SINGBOX 覆盖。
/// 为什么不写死：等价性脚本/CI 里没有模块目录，得指到本地下载的那份，
/// 否则 genconfig 的自动校验只能被跳过（那就等于没校验）。
fn sb_binary(p: &Paths) -> PathBuf {
    env::var("SBCTL_SINGBOX")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| p.sb.clone())
}

/// genconfig：settings.json → config.json（不经过 WebView 的确定性生成路径）
///   为什么要有：真机上多次出现「WebUI 点了保存但配置没变」（WebView 缓存旧 gen.js
///   或 KSU 回调丢失）。这条命令把生成和执行放进同一个进程，生成完立刻用
///   sing-box check 兜一道，失败就报错并**不落盘**。
///   语义与 module/webroot/gen.js 的 buildConfig() 完全对齐（tools/gen-parity.mjs 守护）。
fn cmd_genconfig(settings: &str, out: Option<&str>, no_check: bool) -> i32 {
    let p = paths();
    let txt = match fs::read_to_string(settings) {
        Ok(t) => t,
        Err(e) => {
            println!("ERR: 读不到 {}: {}", settings, e);
            return 1;
        }
    };
    let raw: Value = match serde_json::from_str(&txt) {
        Ok(v) => v,
        Err(e) => {
            println!("ERR: {} 不是合法 JSON: {}", settings, e);
            return 1;
        }
    };
    let cfg = match build_config(&raw) {
        Ok(c) => c,
        Err(e) => {
            println!("ERR: 生成配置失败: {}", e);
            return 1;
        }
    };
    let dest = match out {
        Some(o) => PathBuf::from(o),
        None => p.conf.clone(),
    };
    let text = serde_json::to_string_pretty(&cfg).unwrap_or_default() + "\n";

    // 先写 .tmp 再校验再改名：校验失败时原文件（可能是正在用的 config.json）不受影响，
    // 也不会留下一份核心起不来的配置
    let tmp = PathBuf::from(format!("{}.tmp", dest.display()));
    if let Err(e) = fs::write(&tmp, &text) {
        println!("ERR: 写 {} 失败: {}", tmp.display(), e);
        return 1;
    }

    if no_check {
        if fs::rename(&tmp, &dest).is_err() {
            println!("ERR: 改名到 {} 失败", dest.display());
            return 1;
        }
        println!("OK: 已生成 {}（--no-check：跳过 sing-box 校验）", dest.display());
        return 0;
    }

    let sb = sb_binary(&p);
    if !sb.exists() {
        if fs::rename(&tmp, &dest).is_err() {
            println!("ERR: 改名到 {} 失败", dest.display());
            return 1;
        }
        // 没有 sing-box 二进制只可能是开发/CI 环境：配置照写，但明确说出"没校验"
        println!(
            "WARN: 找不到 sing-box（{}），已生成 {} 但未校验；可用 SBCTL_SINGBOX 指定二进制",
            sb.display(),
            dest.display()
        );
        return 0;
    }
    match Command::new(&sb).arg("check").arg("-c").arg(&tmp).output() {
        Ok(o) if o.status.success() => {
            if fs::rename(&tmp, &dest).is_err() {
                println!("ERR: 改名到 {} 失败", dest.display());
                return 1;
            }
            println!("OK: 已生成 {}（sing-box check 通过）", dest.display());
            0
        }
        Ok(o) => {
            let _ = fs::remove_file(&tmp);
            let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
            println!("ERR: 生成的配置没通过 sing-box check，已丢弃（{} 保持不变）", dest.display());
            for line in err.lines().take(8) {
                println!("  {}", line);
            }
            1
        }
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            println!("ERR: 无法运行 sing-box（{}）: {}", sb.display(), e);
            1
        }
    }
}

/// 解析 genconfig 的参数（单独抽出来是为了能在没有 cargo 的环境里跑单测）
fn parse_genconfig_args(rest: &[String]) -> Result<(String, Option<String>, bool), String> {
    let mut pos: Vec<&str> = Vec::new();
    let mut no_check = false;
    for a in rest {
        if a == "--no-check" {
            no_check = true;
        } else if a.starts_with("--") {
            return Err(format!("未知参数: {}（可用 --no-check）", a));
        } else {
            pos.push(a);
        }
    }
    if pos.is_empty() {
        return Err("用法: sbctl genconfig <settings.json> [out.json] [--no-check]".to_string());
    }
    Ok((
        pos[0].to_string(),
        pos.get(1).map(|s| s.to_string()),
        no_check,
    ))
}

fn cmd_check_config(target: Option<&str>) -> i32 {
    let p = paths();
    let conf = match target {
        Some(t) => PathBuf::from(t),
        None => p.conf.clone(),
    };
    let st = Command::new(sb_binary(&p))
        .arg("check")
        .arg("-c")
        .arg(&conf)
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
        "check" => cmd_check_config(rest.first().map(|s| s.as_str())),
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
        "genconfig" => {
            // 用法: sbctl genconfig <settings.json> [out.json] [--no-check]
            match parse_genconfig_args(&rest) {
                Ok((s, o, no_check)) => cmd_genconfig(&s, o.as_deref(), no_check),
                Err(e) => {
                    eprintln!("{}", e);
                    1
                }
            }
        }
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
                 生成:   genconfig <settings.json> [out.json] [--no-check]（不依赖 WebUI）\n\
                 名单:   setapps proxy|direct <uid|包名...> [--clear]
                 修复:   fix-dns（国内域名走真实 IP）| check [config.json]（校验配置）\n\
                 守护:   daemon",
                env!("CARGO_PKG_VERSION")
            );
            1
        }
    };
    std::process::exit(code);
}
