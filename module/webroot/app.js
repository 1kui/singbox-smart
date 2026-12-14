/* ============================================================
 * app.js —— WebUI 逻辑（SukiSU Nova / KernelSU WebUI）
 * 依赖 gen.js 提供的 SBGen
 * ============================================================ */
(function () {
  "use strict";
  var G = window.SBGen;
  var DATA = G.DATA_DIR, MOD = G.MOD_DIR;
  var SETTINGS = DATA + "/settings.json";
  var CONFIG = DATA + "/config.json";
  var ASSET_VER = "602";   // 与 index.html 里的 ?v= 必须一致（用于识别 WebView 缓存的旧脚本）
  var GENVER = 3;          // 生成器版本：配置结构一改就 +1，旧 config.json 会被自动重建
  var S = null;            // 当前 settings
  var appsLoaded = false;

  /* ---------------- 桥接 ---------------- */
  var _cbSeq = 0;
  // Nova 的 ksu.exec 回调参数是"全局函数名字符串"，必须建全局函数再传名字
  function exec(cmd) {
    return new Promise(function (res) {
      if (typeof ksu === "undefined" || !ksu.exec) return res({ code: 1, out: "", err: "ksu bridge 不可用（请在 Nova 里打开本模块的 WebUI）" });
      var name = "__sbcb" + (++_cbSeq);
      window[name] = function (code, out, err) {
        try { delete window[name]; } catch (e) { }
        res({ code: code, out: out || "", err: err || "" });
      };
      try {
        ksu.exec(cmd, name);
      } catch (e) {
        try { delete window[name]; } catch (e2) { }
        res({ code: 1, out: "", err: String(e) });
      }
    });
  }
  function readFile(p) {
    return exec("cat '" + p + "' 2>/dev/null").then(function (r) { return r.code === 0 && r.out ? r.out : null; });
  }
  // 写文件后回读字节数：libsu 那侧 shell 若把多行 heredoc 拆坏，这里能立刻发现
  function writeFile(p, content) {
    if (content.indexOf("\nSBEOF") >= 0) return Promise.resolve(false);
    var cmd = "cat > '" + p + "' <<'SBEOF'\n" + content + "\nSBEOF\nwc -c < '" + p + "'";
    return exec(cmd).then(function (r) {
      if (r.code !== 0) return false;
      var n = parseInt(String(r.out || "").trim().split("\n").pop(), 10);
      return n > 16;
    });
  }
  function $(id) { return document.getElementById(id); }
  function toast(msg, ms) {
    var t = $("toast");
    t.textContent = msg; t.classList.add("show");
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove("show"); }, ms || 2200);
  }
  function hint(el, msg, cls) {
    var n = typeof el === "string" ? $(el) : el;
    if (!n) return;
    var base = n.getAttribute("data-base") || "hint";   // 保留基础类，避免把 banner 之类覆盖掉
    n.className = base + (cls ? " " + cls : "");
    n.textContent = msg || "";
  }
  // 忙碌态：按钮禁用+改文案+进度条，避免“点了没反应”的错觉
  function applyMsg() {
    var s = String(lastApply || "已保存并重启");
    return s.replace(/^OK:\s*/, "");
  }

  function busy(btn, label, barId) {
    var el = typeof btn === "string" ? $(btn) : btn;
    var old = el ? el.textContent : "";
    if (el) { el.disabled = true; el.textContent = label; }
    var bar = barId ? $(barId) : null;
    if (bar) bar.classList.add("on");
    return function () {
      if (el) { el.disabled = false; el.textContent = old; }
      if (bar) bar.classList.remove("on");
    };
  }

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); }

  /* ---------------- 节点字段定义 ---------------- */
  var FIELDS = {
    vless: [
      { k: "server", l: "服务器" }, { k: "server_port", l: "端口", t: "number" },
      { k: "uuid", l: "UUID" },
      { k: "flow", l: "Flow", t: "select", o: ["", "xtls-rprx-vision"] },
      { k: "sni", l: "SNI" },
      { k: "reality", l: "Reality", t: "bool" },
      { k: "reality_public_key", l: "Reality 公钥", show: function (s) { return s.reality; } },
      { k: "reality_short_id", l: "Reality shortId", show: function (s) { return s.reality; } },
      { k: "fingerprint", l: "uTLS 指纹", t: "select", o: ["chrome", "firefox", "safari", "ios", "edge", "random"] },
      { k: "transport", l: "传输层", t: "select", o: ["tcp", "ws", "grpc"] },
      { k: "ws_path", l: "WS 路径", show: function (s) { return s.transport === "ws"; } },
      { k: "ws_host", l: "WS Host", show: function (s) { return s.transport === "ws"; } },
      { k: "grpc_service", l: "gRPC 服务名", show: function (s) { return s.transport === "grpc"; } },
      { k: "insecure", l: "跳过证书校验", t: "bool" }
    ],
    vmess: [
      { k: "server", l: "服务器" }, { k: "server_port", l: "端口", t: "number" },
      { k: "uuid", l: "UUID" },
      { k: "alter_id", l: "alterId", t: "number" },
      { k: "security", l: "加密", t: "select", o: ["auto", "aes-128-gcm", "chacha20-poly1305", "none"] },
      { k: "sni", l: "SNI" },
      { k: "transport", l: "传输层", t: "select", o: ["tcp", "ws", "grpc"] },
      { k: "ws_path", l: "WS 路径", show: function (s) { return s.transport === "ws"; } },
      { k: "ws_host", l: "WS Host", show: function (s) { return s.transport === "ws"; } },
      { k: "grpc_service", l: "gRPC 服务名", show: function (s) { return s.transport === "grpc"; } },
      { k: "insecure", l: "跳过证书校验", t: "bool" }
    ],
    ss: [
      { k: "server", l: "服务器" }, { k: "server_port", l: "端口", t: "number" },
      { k: "method", l: "加密方式", t: "select", o: ["2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305", "aes-256-gcm", "aes-128-gcm", "chacha20-ietf-poly1305", "xchacha20-ietf-poly1305"] },
      { k: "password", l: "密码", t: "password" }
    ],
    trojan: [
      { k: "server", l: "服务器" }, { k: "server_port", l: "端口", t: "number" },
      { k: "password", l: "密码", t: "password" }, { k: "sni", l: "SNI" },
      { k: "transport", l: "传输层", t: "select", o: ["tcp", "ws", "grpc"] },
      { k: "ws_path", l: "WS 路径", show: function (s) { return s.transport === "ws"; } },
      { k: "ws_host", l: "WS Host", show: function (s) { return s.transport === "ws"; } },
      { k: "insecure", l: "跳过证书校验", t: "bool" }
    ],
    hysteria2: [
      { k: "server", l: "服务器" }, { k: "server_port", l: "端口", t: "number" },
      { k: "password", l: "密码", t: "password" }, { k: "sni", l: "SNI" },
      { k: "insecure", l: "跳过证书校验", t: "bool" },
      { k: "obfs", l: "混淆", t: "select", o: ["", "salamander"] },
      { k: "obfs_password", l: "混淆密码", t: "password", show: function (s) { return !!s.obfs; } }
    ],
    tuic: [
      { k: "server", l: "服务器" }, { k: "server_port", l: "端口", t: "number" },
      { k: "uuid", l: "UUID" }, { k: "password", l: "密码", t: "password" },
      { k: "sni", l: "SNI" }, { k: "insecure", l: "跳过证书校验", t: "bool" }
    ]
  };

  function renderNodeFields() {
    var box = $("node-fields");
    var type = $("node-type").value;
    var node = S.node;
    var html = "";
    FIELDS[type].forEach(function (f) {
      if (f.show && !f.show(node)) return;
      var v = node[f.k];
      html += '<div class="row between"><div class="label">' + esc(f.l) + "</div>";
      if (f.t === "bool") {
        html += '<label class="switch"><input type="checkbox" data-k="' + f.k + '"' + (v ? " checked" : "") + '><span></span></label>';
      } else if (f.t === "select") {
        html += '<select data-k="' + f.k + '">' + f.o.map(function (o) {
          return '<option value="' + esc(o) + '"' + (String(v) === o ? " selected" : "") + ">" + (o || "（无）") + "</option>";
        }).join("") + "</select>";
      } else {
        html += '<input data-k="' + f.k + '" type="' + (f.t === "number" ? "number" : f.t === "password" ? "password" : "text") +
          '" value="' + esc(v == null ? "" : v) + '" autocomplete="off">';
      }
      html += "</div>";
    });
    box.innerHTML = html;
    // 实时同步到 S.node，供 show() 判断
    Array.prototype.forEach.call(box.querySelectorAll("[data-k]"), function (el) {
      var ev = el.type === "checkbox" || el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(ev, function () {
        var k = el.getAttribute("data-k");
        node[k] = el.type === "checkbox" ? el.checked
          : el.type === "number" ? (parseInt(el.value, 10) || 0) : el.value;
        if (["reality", "transport", "obfs"].indexOf(k) >= 0) renderNodeFields();
      });
    });
  }

  /* ---------------- 加载 ---------------- */
  function applyToUi() {
    $("autostart").checked = !!S.autostart;
    $("engine-mode").value = S.engine.mode;
    if ($("engine-stack")) $("engine-stack").value = S.engine.stack || "gvisor";
    $("node-type").value = S.node.type;
    $("route-mode").value = S.routing.mode;
    $("dns-cn").value = S.routing.dns_cn;
    if ($("block-quic")) $("block-quic").checked = S.routing.block_quic !== false;
    if ($("force-proxy")) $("force-proxy").value = (S.routing.force_proxy || []).join("\n");
    if ($("force-direct")) $("force-direct").value = (S.routing.force_direct || []).join("\n");
    if ($("block-ads")) $("block-ads").checked = S.routing.block_ads !== false;
    if ($("ad-domains")) $("ad-domains").value = (S.routing.ad_domains || []).join("\n");
    renderNodeFields();
  }

  function load() {
    return readFile(SETTINGS).then(function (txt) {
      var parsed = null;
      if (txt) { try { parsed = JSON.parse(txt); } catch (e) { toast("settings.json 解析失败，已用默认值"); } }
      S = G.normalize(parsed || {});
      applyToUi();
      showFoot();
      return ensureFreshConfig().then(function () { return S; });
    });
  }

  // 模块升级后，设备上的 config.json 可能是旧版生成器写的（含已废弃字段），
  // 这里比对版本号自动重建一次：用户只要打开 WebUI 就自愈。
  // 页脚显示模块版本 / 页面脚本版本，排障时一眼看出跑的是哪个版本
  function showFoot() {
    var el = $("ver-foot");
    if (!el) return;
    var mv = "";
    try {
      if (ksu && typeof ksu.moduleInfo === "function") mv = JSON.parse(ksu.moduleInfo()).version || "";
    } catch (e) { }
    el.textContent = (mv ? "模块 " + mv + " · " : "") + "页面 " + ASSET_VER + " · 数据 " + (window.SB_PAGE_VER || "?");
  }

  function ensureFreshConfig() {
    // 三种情况需要重建：生成器版本变了 / 配置缺失 / settings 比 config 新（命令行改过名单）
    var cmd = "cat " + DATA + "/genver 2>/dev/null; echo ---; test -f " + CONFIG + " && echo HAVE; echo ---; " +
              "stat -c %Y " + SETTINGS + " 2>/dev/null; stat -c %Y " + CONFIG + " 2>/dev/null";
    return exec(cmd).then(function (r) {
      var parts = String(r.out || "").split("---");
      var ver = (parts[0] || "").trim();
      var hasCfg = (parts[1] || "").indexOf("HAVE") >= 0;
      var mt = (parts[2] || "").trim().split("\n");
      var ms = parseInt(mt[0], 10), mc = parseInt(mt[1], 10);
      var newer = ms > 0 && mc > 0 && ms > mc;
      if (ver === String(GENVER) && hasCfg && !newer) return;
      toast("检测到旧版/缺失的配置，正在自动重建…", 3000);
      return apply(false).then(function (ok) {
        if (ok) toast("配置已按当前版本重建，点「启动」生效", 3500);
      });
    });
  }

  /* ---------------- 保存 / 应用 ---------------- */
  function collectRoute() {
    S.routing.mode = $("route-mode").value;
    S.routing.dns_cn = $("dns-cn").value.trim();
    S.routing.block_quic = $("block-quic") ? $("block-quic").checked : true;
    S.routing.udp = true;   // UDP 一律走代理（界面不再提供关闭项，关掉会让 QUIC/DNS 半残）
    S.routing.force_proxy = toList($("force-proxy"));
    S.routing.force_direct = toList($("force-direct"));
    S.routing.block_ads = $("block-ads") ? $("block-ads").checked : true;
    S.routing.ad_domains = toList($("ad-domains"));
  }

  function probeEngine() {
    if (S.engine.mode !== "auto") return Promise.resolve();   // auto 每次应用都重新探测，避免卡在旧的 resolved
    return exec("sh " + MOD + "/scripts/probe.sh").then(function (r) {
      var rec = "";
      (r.out || "").split("\n").forEach(function (ln) {
        var m = /^recommend=(.*)$/.exec(ln.trim());
        if (m) rec = m[1].trim();
      });
      if (rec === "tproxy" || rec === "tun") S.engine.resolved = rec;
    });
  }

  function toList(el) {
    if (!el) return [];
    return String(el.value || "").split("\n").map(function (x) { return x.trim(); }).filter(Boolean);
  }

  var lastApply = "";

  // restart=false：只把文件写下去（用于升级后自动重建配置，不动核心）
  function persistOnly() {
    var cfg;
    try { cfg = G.buildConfig(S); } catch (e) { return Promise.reject(new Error("配置生成失败: " + e.message)); }
    return writeFile(SETTINGS, JSON.stringify(S, null, 2))
      .then(function (ok) { if (!ok) throw new Error("写 settings.json 失败"); return writeFile(CONFIG, JSON.stringify(cfg, null, 2)); })
      .then(function () { return writeFile(DATA + "/runtime.env", G.buildRuntimeEnv(S)); })
      .then(function (ok) { if (!ok) throw new Error("写 config.json 失败"); return writeFile(DATA + "/genver", String(GENVER)); })
      .then(function () {
        return readFile(CONFIG).then(function (txt) {
          if (!txt) throw new Error("config.json 回读为空");
          var parsed = JSON.parse(txt);
          if (!parsed.inbounds || !parsed.outbounds) throw new Error("config.json 结构不完整");
          return true;
        });
      });
  }

  // restart=true：一次 shell 调用把「写文件 + 停 + 起」全做完（设备侧 apply.sh）
  // 一次收集所有页面的改动（对应唯一的“保存并应用”按钮）
  function collectAll() {
    if ($("engine-mode")) S.engine.mode = $("engine-mode").value;
    if ($("engine-stack")) S.engine.stack = $("engine-stack").value;
    if ($("route-mode")) collectRoute();
    if (appsLoaded) {
      var ap = [], ad = [];
      Array.prototype.forEach.call(document.querySelectorAll("#app-list select[data-uid]"), function (el) {
        var uid = parseInt(el.dataset.uid, 10);
        if (!uid) return;
        if (el.value === "proxy") ap.push(uid);
        else if (el.value === "direct") ad.push(uid);
      });
      S.routing.app_proxy = ap;
      S.routing.app_direct = ad;
      S.routing.exclude_uids = [];
      updateAppCount();
    }
    return S;
  }

  // 只改「应用名单」时走这条路：写 settings.json + 刷 iptables，不重启核心
  function applyAppsOnly() {
    var sj = JSON.stringify(S, null, 2);
    var base = DATA + "/.apply-settings.json";
    var cmd = "cat > '" + base + "' <<'SBE1'\n" + sj + "\nSBE1\n" +
              "mv -f '" + base + "' '" + SETTINGS + "'\n" +
              "cat > '" + DATA + "/runtime.env' <<'SBE3'\n" + G.buildRuntimeEnv(S) + "SBE3\n" +
              "sh " + MOD + "/scripts/apply-rules.sh";
    return exec(cmd).then(function (r) {
      var out = String(r.out || "").trim();
      if (r.code === 0 && out.indexOf("OK:") >= 0) { lastApply = out.split("\n").pop(); return true; }
      // TUN 模式改名单需要重启核心：自动回退到全量 apply
      if (/TUN/.test(out)) return apply(true);
      toast("应用失败: " + out.slice(0, 120), 5000);
      return false;
    });
  }

  function apply(restart) {
    return probeEngine().then(function () {
      if (restart === false) return persistOnly().catch(function (e) { toast(String(e.message || e)); return false; });

      var cfg;
      try { cfg = G.buildConfig(S); } catch (e) { toast("配置生成失败: " + e.message); return false; }
      var sj = JSON.stringify(S, null, 2), cj = JSON.stringify(cfg, null, 2);
      if (sj.indexOf("\nSBE1") >= 0 || cj.indexOf("\nSBE2") >= 0) { toast("内容含保留标记，保存中止"); return false; }

      var base = DATA + "/.apply-";
      var cmd =
        "cat > '" + base + "settings.json' <<'SBE1'\n" + sj + "\nSBE1\n" +
        "cat > '" + base + "config.json' <<'SBE2'\n" + cj + "\nSBE2\n" +
        "cat > '" + DATA + "/runtime.env' <<'SBE3'\n" + G.buildRuntimeEnv(S) + "SBE3\n" +
        "sh " + MOD + "/scripts/apply.sh '" + base + "settings.json' '" + base + "config.json'";

      return exec(cmd).then(function (r) {
        var out = String(r.out || "").trim();
        if (r.code === 0 && out.indexOf("OK:") >= 0) {
          lastApply = out.split("\n").pop();
          return true;
        }
        toast("保存失败: " + (out || r.err || "无输出").slice(0, 140), 5000);
        return false;
      });
    });
  }

  /* ---------------- 状态 ---------------- */
  function refreshStatus() {
    return exec("sh " + MOD + "/scripts/status.sh").then(function (r) {
      if (r.code !== 0 || !String(r.out || "").trim()) {
        $("state").textContent = "状态未知";
        $("dot").className = "dot";
        var _msg = (r.err || "").trim() || (r.out || "").trim() || "无输出";
        hint("hint", "读取状态失败：" + _msg.slice(0, 160), "bad");
        $("sub").textContent = "状态读取失败（见下方红字）";
        return {};
      }
      var st = {};
      (r.out || "").split("\n").forEach(function (ln) {
        var i = ln.indexOf("=");
        if (i > 0) st[ln.slice(0, i)] = ln.slice(i + 1);
      });
      var on = st.running === "1";
      $("state").textContent = on ? "运行中" : "已停止";
      var pv = window.SB_PAGE_VER || "?";
      if (pv !== "?" && pv !== ASSET_VER) {
        hint("hint", "页面 js 版本不一致（页面 " + pv + " / 脚本 " + ASSET_VER + "）→ 请重开 WebUI，否则保存会丢数据", "bad");
      }
      $("dot").className = "dot" + (on ? " on" : "");
      $("pid").textContent = st.pid || "-";
      var engTxt = st.engine === "tun" ? "TUN" : (st.engine === "tproxy" ? "TPROXY" : (st.engine || "-"));
      if (st.port && st.engine) engTxt += /open/.test(st.port) ? " · 监听中" : " · 未监听";
      $("mode").textContent = engTxt;
      if (st.note) hint("hint", st.note, "");
      $("kver").textContent = st.kernel || "-";
      $("sbver").textContent = st.version || "-";
      if ($("mem")) $("mem").textContent = st.mem || "-";
      if ($("uptime")) $("uptime").textContent = st.uptime || "-";
      $("sub").textContent = (on ? "运行中 · " : "已停止 · ") + (st.engine || "") +
        (st.node ? " · " + st.node : "");
      hint("hint", st.err || "", st.err ? "bad" : "");
      return st;
    });
  }

  /* ---------------- 规则库信息 ---------------- */
  function refreshRulesInfo() {
    var el = $("rules-info");
    if (!el) return;
    return exec("ls -l " + DATA + "/rules 2>/dev/null | tail -n +2").then(function (r) {
      var lines = (r.out || "").trim().split("\n").filter(Boolean);
      if (!lines.length) { el.textContent = "还没有规则文件（可点下面按钮下载）"; return; }
      el.innerHTML = lines.map(function (ln) {
        var p = ln.split(/\s+/);
        var name = p[p.length - 1], size = p[4];
        return esc(name) + " · " + (Math.round(size / 1024 * 10) / 10) + " KB";
      }).join("<br>");
    });
  }

  /* ---------------- 应用列表 ---------------- */
  function loadApps(force) {
    if (appsLoaded && !force) return Promise.resolve();
    var list;
    try {
      if (ksu && typeof ksu.pm === "function") list = JSON.parse(ksu.pm().listPackages("user"));
      else list = JSON.parse(ksu.listPackages("user"));
    } catch (e) { $("app-list").innerHTML = '<div class="hint bad">读取应用列表失败: ' + esc(e.message) + "</div>"; return Promise.resolve(); }
    var info = [];
    try {
      var raw = (ksu && typeof ksu.pm === "function") ? ksu.pm().getPackagesInfo(JSON.stringify(list)) : ksu.getPackagesInfo(JSON.stringify(list));
      info = JSON.parse(raw).filter(function (a) { return a && a.uid; });
    } catch (e) { /* 退回仅包名 */ }
    if (!info.length) info = list.map(function (p) { return { packageName: p, appLabel: p, uid: null }; });
    info.sort(function (a, b) { return String(a.appLabel).localeCompare(String(b.appLabel), "zh"); });
    var apx = (S.routing.app_proxy || []).map(Number);
    var adx = (S.routing.app_direct || []).map(Number);
    $("app-list").innerHTML = info.map(function (a) {
      var uid = a.uid == null ? "" : String(a.uid);
      var cur = "";
      if (uid) {
        if (apx.indexOf(parseInt(uid, 10)) >= 0) cur = "proxy";
        else if (adx.indexOf(parseInt(uid, 10)) >= 0) cur = "direct";
      }
      var opts = [
        ["", "默认"], ["proxy", "走代理"], ["direct", "直接连"]
      ].map(function (o) {
        return '<option value="' + o[0] + '"' + (cur === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
      }).join("");
      return '<div class="approw"><span class="nm">' + esc(a.appLabel) +
        '<br><span class="pk">' + esc(a.packageName) + (uid ? " · uid " + uid : "") + "</span></span>" +
        (uid ? '<select class="appsel" data-uid="' + esc(uid) + '">' + opts + "</select>" : "") +
        "</div>";
    }).join("");
    appsLoaded = true;
    updateAppCount();
  }

  function updateAppCount() {
    var el = $("app-count");
    if (!el) return;
    var ap = (S.routing.app_proxy || []).length, ad = (S.routing.app_direct || []).length;
    el.textContent = (ap + ad) ? ("代理 " + ap + " · 直连 " + ad) : "未设置";
  }

  /* ---------------- 日志 ---------------- */
  var logTimer = null, logPaused = false;
  var logRaw = "";
  function renderLog() {
    var pre = $("log");
    if (!pre) return;
    var lv = $("log-level") ? $("log-level").value : "all";
    var lines = String(logRaw || "").split("\n");
    if (lv === "err") lines = lines.filter(function (l) { return /ERROR|FATAL|WARN/.test(l); });
    else if (lv === "proxy") lines = lines.filter(function (l) { return /\[proxy\]/.test(l); });
    var atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 40;
    pre.textContent = lines.join("\n").trim() || (lv === "all" ? "(暂无日志)" : "(没有符合条件的日志)");
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }
  function showLog(which) {
    var f = which === "svc" ? DATA + "/logs/service.log" : DATA + "/logs/sing-box.log";
    return exec("tail -n 300 '" + f + "' 2>/dev/null").then(function (r) {
      logRaw = r.out || "";
      renderLog();
    });
  }
  function startLogLive() {
    stopLogLive();
    showLog();
    logTimer = setInterval(function () { if (!logPaused) showLog(); }, 2000);
  }
  function stopLogLive() { if (logTimer) { clearInterval(logTimer); logTimer = null; } }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    Array.prototype.forEach.call(document.querySelectorAll("nav .nav"), function (b) {
      b.onclick = function () {
        Array.prototype.forEach.call(document.querySelectorAll("nav .nav"), function (x) { x.classList.remove("active"); });
        Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) { x.classList.remove("active"); });
        b.classList.add("active");
        $("tab-" + b.dataset.tab).classList.add("active");
        stopLogLive();
        if (b.dataset.tab === "status") refreshStatus();
        if (b.dataset.tab === "route") refreshRulesInfo();
        if (b.dataset.tab === "apps") loadApps(true);   // 每次进页都重绘，避免用旧 DOM 保存
        if (b.dataset.tab === "log") startLogLive();
      };
    });

    $("btn-start").onclick = function () {
      var done = busy("btn-start", "启动中…");
      toast("启动中…");
      exec("sh " + MOD + "/scripts/on.sh").then(function (r) {
        done();
        toast(r.code === 0 ? "已启动" : "启动失败: " + (r.err || r.out).slice(0, 140), 4000);
        refreshStatus();
      });
    };
    $("btn-stop").onclick = function () {
      var done = busy("btn-stop", "停止中…");
      exec("sh " + MOD + "/scripts/off.sh").then(function () { done(); toast("已停止"); refreshStatus(); });
    };
    $("btn-restart").onclick = function () {
      var done = busy("btn-restart", "重启中…");
      toast("重启中…", 3000);
      exec("sh " + MOD + "/scripts/restart.sh").then(function (r) {
        done();
        toast(r.code === 0 ? "已重启" : "失败: " + (r.err || r.out).slice(0, 140), 4000);
        refreshStatus();
      });
    };
    $("autostart").onchange = function () {
      S.autostart = $("autostart").checked;
      writeFile(SETTINGS, JSON.stringify(S, null, 2)).then(function () { toast("已保存"); });
    };
    $("btn-import").onclick = function () {
      var txt = $("link-input").value.trim();
      try {
        var n = window.SBLink.parse(txt);
        n.tag = "proxy";
        S.node = n;
        $("node-type").value = n.type;
        renderNodeFields();
        hint("import-hint", "已解析 " + n.type + " · " + n.server + ":" + n.server_port + (n.reality ? "（Reality）" : "") + "，检查后点保存", "ok");
      } catch (e) {
        hint("import-hint", "解析失败: " + (e.message || e), "bad");
      }
    };
    $("node-type").onchange = function () {
      S.node.type = $("node-type").value;
      renderNodeFields();
    };
    $("btn-test").onclick = function () {
      hint("node-hint", "测试中…");
      exec("sh " + MOD + "/scripts/test.sh").then(function (r) {
        hint("node-hint", (r.out || r.err || "无输出").trim(), r.code === 0 ? "ok" : "bad");
      });
    };
    $("btn-update-rules").onclick = function () {
      toast("更新中…");
      exec("sh " + MOD + "/scripts/update-rules.sh").then(function (r) {
        toast(r.code === 0 ? "规则已更新" : "更新失败: " + (r.err || r.out).slice(0, 140));
      });
    };
    if ($("log-level")) $("log-level").onchange = function () { renderLog(); };
    $("btn-live-log").onclick = function () {
      logPaused = !logPaused;
      var b = $("btn-live-log");
      if (b) b.textContent = logPaused ? "继续" : "暂停";
    };
    $("btn-svc-log").onclick = function () { logPaused = true; $("btn-live-log").textContent = "继续"; showLog("svc"); };
    $("btn-clear-log").onclick = function () {
      exec(": > '" + DATA + "/logs/sing-box.log'").then(function () { showLog(); });
    };
    // ---------- 全局“保存并应用”（合并原来的 4 个保存按钮）----------
    var dirtySet = {};
    function markDirty(ev) {
      var t = ev && ev.target;
      var sec = (t && typeof t.closest === "function" && t.closest("#tab-apps")) ? "apps" : "full";
      dirtySet[sec] = 1;
      var b = $("dirtybar");
      if (b) b.classList.add("show");
      var dt = $("dirtytext");
      if (dt) dt.textContent = (dirtySet.full ? "有未应用的改动" : "应用名单已改（不用重启核心）");
    }
    document.addEventListener("input", markDirty);
    document.addEventListener("change", markDirty);

    $("btn-apply").onclick = function () {
      // 应用页从没打开过时不要清空已有名单
      var rows = document.querySelectorAll("#app-list .approw").length;
      var ctrls = document.querySelectorAll("#app-list select[data-uid]").length;
      if (rows > 0 && ctrls === 0) {
        toast("界面脚本与页面不匹配：请重开 WebUI（版本应为 " + ASSET_VER + "）", 5000);
        return;
      }
      collectAll();
      var onlyApps = dirtySet.apps && !dirtySet.full;
      var done = busy("btn-apply", "应用中…", "route-busy");
      hint("hint", onlyApps ? "正在应用名单（不重启核心）…" : "正在应用…");
      var job = onlyApps ? applyAppsOnly() : apply(true);
      job.then(function (ok) {
        done();
        dirtySet = {};
        var b = $("dirtybar"); if (b) b.classList.remove("show");
        if (ok) {
          toast(applyMsg() + " · " + new Date().toLocaleTimeString(), 4000);
          hint("hint", "已应用：" + applyMsg(), "ok");
        } else {
          toast("应用失败，原因见状态页红字", 5000);
        }
      });
    };

    var searchTimer = null;
    $("app-search").oninput = function () {
      var q = this.value.toLowerCase();
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        Array.prototype.forEach.call(document.querySelectorAll("#app-list .approw, #app-list .list-row"), function (row) {
          row.style.display = row.textContent.toLowerCase().indexOf(q) >= 0 ? "" : "none";
        });
      }, 120);
    };
  }

  /* ---------------- 启动 ---------------- */
  document.addEventListener("DOMContentLoaded", function () {
    bind();
    load().then(function () {
      refreshStatus();
      if (typeof ksu !== "undefined" && ksu.fullScreen) { try { ksu.fullScreen(true); } catch (e) { } }
      setInterval(function () {
        if ($("tab-status").classList.contains("active")) refreshStatus();
      }, 5000);
    });
  });
})();
