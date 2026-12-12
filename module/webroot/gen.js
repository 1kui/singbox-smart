/* ============================================================
 * gen.js —— settings.json → sing-box config.json 生成器
 * 同时被 WebUI（浏览器）和本地 node 校验脚本复用
 * 对应 sing-box 1.14.x 语法（已在 1.14.9 上 check 通过）
 * ============================================================ */
(function (root) {
  "use strict";

  var DATA_DIR = "/data/adb/singbox-smart";
  var MOD_DIR = "/data/adb/modules/singbox-smart";

  var DEFAULTS = {
    version: 1,
    autostart: true,
    engine: {
      mode: "auto",          // auto | tproxy | tun
      resolved: "tproxy",    // WebUI 探测后的实际引擎（mode=auto 时生效）
      tproxy_port: 17890,
      force_port: 17995,     // 强制走代理的 App 用这个 TPROXY 口（另一个 inbound）
      dns_port: 17891,
      api_port: 17892,
      log_level: "info",
      stack: "gvisor"        // gvisor | system（tun 模式）
    },
    node: {
      type: "vless",
      tag: "proxy",
      server: "",
      server_port: 443,
      uuid: "",
      password: "",
      method: "2022-blake3-aes-128-gcm",
      flow: "",
      alter_id: 0,
      security: "auto",
      sni: "",
      insecure: false,
      allow_insecure: false,
      utls: true,
      fingerprint: "chrome",
      reality: false,
      reality_public_key: "",
      reality_short_id: "",
      transport: "tcp",      // tcp | ws | grpc
      ws_path: "/",
      ws_host: "",
      grpc_service: "",
      obfs: "",
      obfs_password: ""
    },
    routing: {
      mode: "split",         // split | global | direct
      dns_remote: "https://1.1.1.1/dns-query",
      dns_cn: "223.5.5.5",
      ipv6: false,
      udp: true,
      block_quic: true,
      exclude_uids: [],      // 兼容旧版：等同 app_direct
      app_direct: [],        // 按应用强制直连（UID）
      app_proxy: [],         // 按应用强制走代理（UID）
      exclude_ips: [],       // 额外直连的 IP/CIDR（如代理服务器自身）
      force_proxy: [],       // 强制走代理：域名 / IP / CIDR（每行一个）
      force_direct: []       // 强制直连：域名 / IP / CIDR（每行一个）
    }
  };

  function isPlain(v) { return v && typeof v === "object" && !Array.isArray(v); }

  function merge(base, over) {
    var out = {};
    for (var k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
    if (!isPlain(over)) return out;
    for (var j in over) {
      if (!Object.prototype.hasOwnProperty.call(over, j)) continue;
      if (isPlain(base[j]) && isPlain(over[j])) out[j] = merge(base[j], over[j]);
      else if (over[j] !== undefined && over[j] !== null) out[j] = over[j];
    }
    return out;
  }

  function normalize(s) {
    var n = merge(DEFAULTS, s || {});
    n.engine.tproxy_port = parseInt(n.engine.tproxy_port, 10) || 17890;
    n.engine.dns_port = parseInt(n.engine.dns_port, 10) || 17891;
    n.engine.api_port = parseInt(n.engine.api_port, 10) || 17892;
    n.node.server_port = parseInt(n.node.server_port, 10) || 443;
    n.node.alter_id = parseInt(n.node.alter_id, 10) || 0;
    if (!Array.isArray(n.routing.exclude_uids)) n.routing.exclude_uids = [];
    if (!Array.isArray(n.routing.exclude_ips)) n.routing.exclude_ips = [];
    if (!Array.isArray(n.routing.force_proxy)) n.routing.force_proxy = [];
    if (!Array.isArray(n.routing.force_direct)) n.routing.force_direct = [];
    if (!Array.isArray(n.routing.app_direct)) n.routing.app_direct = [];
    if (!Array.isArray(n.routing.app_proxy)) n.routing.app_proxy = [];
    // 旧字段 exclude_uids 并入 app_direct，并去重
    n.routing.app_direct = n.routing.app_direct
      .concat(n.routing.exclude_uids || [])
      .map(Number).filter(function (v) { return v > 0; })
      .filter(function (v, i, a) { return a.indexOf(v) === i; });
    n.routing.app_proxy = n.routing.app_proxy
      .map(Number).filter(function (v) { return v > 0 && n.routing.app_direct.indexOf(v) < 0; });
    return n;
  }

  var RE_IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

  /* ---------- DNS 服务器条目 ----------
   * 注意：detour 写 "direct" 时 sing-box 1.14 会在【运行时】报
   *   "detour to an empty direct outbound makes no sense"
   * （`sing-box check` 查不出来！），所以直连 DNS 一律不写 detour ——
   * DNS 服务器在不指定 detour 时本来就是直接拨号（不走 route 规则）。 */
  function dnsServer(tag, value, detour, fallbackResolver) {
    var v = String(value || "").trim();
    var m = /^(https?):\/\/([^\/]+)(\/.*)?$/.exec(v);
    if (m) {
      var host = m[2].replace(/:\d+$/, "");
      var s = { type: m[1] === "https" ? "https" : "http", tag: tag, server: host };
      if (m[1] === "https") s.path = m[3] || "/dns-query";
      if (!RE_IPV4.test(host) && fallbackResolver) s.domain_resolver = fallbackResolver;
      if (detour && detour !== "direct") s.detour = detour;
      return s;
    }
    var u = { type: "udp", tag: tag, server: v || "223.5.5.5" };
    if (detour && detour !== "direct") u.detour = detour;
    return u;
  }

  /* ---------- 手动名单 → 路由规则条目 ----------
   * 支持：域名（含后缀匹配）/ IPv4 / CIDR。用来纠正自动分流的偏差。 */
  function manualRules(list, outbound) {
    var out = [], doms = [], ips = [];
    (list || []).forEach(function (raw) {
      var v = String(raw || "").trim();
      if (!v || v.charAt(0) === "#") return;
      if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(v) || v.indexOf(":") >= 0) ips.push(v);
      else doms.push(v.replace(/^\*\./, ""));
    });
    if (doms.length) out.push({ domain_suffix: doms, outbound: outbound });
    if (ips.length) out.push({ ip_cidr: ips, outbound: outbound });
    return out;
  }

  /* ---------- 出站 ---------- */
  function buildOutbound(node) {
    var o = { tag: node.tag || "proxy", server: node.server, server_port: node.server_port };
    var t = node.type;

    if (t === "vless") {
      o.type = "vless";
      o.uuid = node.uuid;
      if (node.flow) o.flow = node.flow;
    } else if (t === "vmess") {
      o.type = "vmess";
      o.uuid = node.uuid;
      o.security = node.security || "auto";
      o.alter_id = node.alter_id || 0;
    } else if (t === "ss") {
      o.type = "shadowsocks";
      o.method = node.method || "2022-blake3-aes-128-gcm";
      o.password = node.password;
    } else if (t === "trojan") {
      o.type = "trojan";
      o.password = node.password;
    } else if (t === "hysteria2") {
      o.type = "hysteria2";
      o.password = node.password;
      if (node.obfs) {
        o.obfs = { type: node.obfs };
        if (node.obfs_password) o.obfs.password = node.obfs_password;
      }
    } else if (t === "tuic") {
      o.type = "tuic";
      o.uuid = node.uuid;
      o.password = node.password;
      o.congestion_control = "bbr";
      o.udp_relay_mode = "native";
    } else {
      throw new Error("未知协议: " + t);
    }

    /* TLS */
    var needTls = (t === "vless" || t === "vmess" || t === "trojan" || t === "hysteria2" || t === "tuic");
    if (needTls && (node.reality || t === "hysteria2" || t === "tuic" || node.sni || node.insecure || node.utls)) {
      var tls = { enabled: true };
      if (node.sni) tls.server_name = node.sni;
      if (node.insecure || node.allow_insecure) tls.insecure = true;
      if (node.utls && t !== "hysteria2" && t !== "tuic") {
        tls.utls = { enabled: true, fingerprint: node.fingerprint || "chrome" };
      }
      if (node.reality) {
        tls.reality = {
          enabled: true,
          public_key: node.reality_public_key,
          short_id: node.reality_short_id || ""
        };
      }
      o.tls = tls;
    }

    /* 传输层 */
    if (node.transport === "ws") {
      o.transport = { type: "ws", path: node.ws_path || "/" };
      if (node.ws_host) o.transport.headers = { Host: node.ws_host };
    } else if (node.transport === "grpc") {
      o.transport = { type: "grpc", service_name: node.grpc_service || "" };
    }
    return o;
  }

  /* ---------- 主函数 ---------- */
  function buildConfig(rawSettings) {
    var s = normalize(rawSettings);
    var node = s.node, rt = s.routing, en = s.engine;
    var engine = (en.mode === "auto") ? (en.resolved || "tproxy") : en.mode;

    var cfg = {};

    /* 日志 */
    cfg.log = {
      level: en.log_level || "info",
      output: DATA_DIR + "/logs/sing-box.log",
      timestamp: true
    };

    /* DNS */
    var servers = [
      dnsServer("dns-cn", rt.dns_cn, "direct", null),
      dnsServer("dns-remote", rt.dns_remote, "proxy", "dns-cn")
    ];
    var dnsRules = [
      { rule_set: ["geosite-cn"], server: "dns-cn" },
      { clash_mode: "Direct", server: "dns-cn" },
      { clash_mode: "GlobalProxy", server: "dns-remote" }
    ];
    cfg.dns = {
      servers: servers,
      rules: dnsRules,
      final: "dns-remote",
      strategy: rt.ipv6 ? "prefer_ipv4" : "ipv4_only"
    };

    /* 出站 */
    var outbounds = [buildOutbound(node), { type: "direct", tag: "direct" }];
    if (!rt.ipv6) outbounds.push({ type: "block", tag: "block" });

    /* 路由 */
    var rules = [
      { action: "sniff" },
      { protocol: "dns", action: "hijack-dns" },
      { ip_is_private: true, outbound: "direct" }
    ];
    // 按应用强制走代理：TPROXY 模式下由独立 inbound（force_port）区分，最可靠；
    // 同时补一条 user_id 规则作冗余（万一 iptables 打标没生效，还有第二道保险）
    if (engine === "tproxy" && rt.app_proxy.length) {
      rules.push({ inbound: ["tproxy-force"], outbound: "proxy" });
      rules.push({ user_id: rt.app_proxy, outbound: "proxy" });
    }
    // TUN 模式没有 iptables 可打标，只能靠 sing-box 自己按 UID 匹配
    if (engine === "tun" && (rt.app_proxy.length || rt.app_direct.length)) {
      if (rt.app_direct.length) rules.push({ user_id: rt.app_direct, outbound: "direct" });
      if (rt.app_proxy.length) rules.push({ user_id: rt.app_proxy, outbound: "proxy" });
    }
    (rt.exclude_ips || []).forEach(function (ip) {
      if (!ip) return;
      rules.push({ ip_cidr: [ip], outbound: "direct" });
    });
    if (rt.exclude_uids && rt.exclude_uids.length) {
      rules.push({ user_id: rt.exclude_uids.map(Number), outbound: "direct" });
    }
    rules.push({ clash_mode: "Direct", outbound: "direct" });
    rules.push({ clash_mode: "GlobalProxy", outbound: "proxy" });
    // 手动名单优先于自动分流
    manualRules(rt.force_direct, "direct").forEach(function (r) { rules.push(r); });
    manualRules(rt.force_proxy, "proxy").forEach(function (r) { rules.push(r); });
    rules.push({ rule_set: ["geosite-cn"], outbound: "direct" });
    rules.push({ rule_set: ["geoip-cn"], outbound: "direct" });
    if (!rt.ipv6) rules.push({ ip_version: 6, outbound: "block" });

    cfg.route = {
      default_domain_resolver: "dns-cn",
      // 有应用名单时才开进程反查（多几毫秒开销，但能让 user_id 规则真正生效）
      find_process: (rt.app_proxy.length > 0 || rt.app_direct.length > 0),
      rule_set: [
        { type: "local", tag: "geosite-cn", format: "binary", path: DATA_DIR + "/rules/geosite-cn.srs" },
        { type: "local", tag: "geoip-cn", format: "binary", path: DATA_DIR + "/rules/geoip-cn.srs" }
      ],
      rules: rules,
      final: "proxy",
      auto_detect_interface: true
    };

    /* 入站 */
    var inbounds = [];
    if (engine === "tun") {
      // 关 IPv6 时不要给 tun 分 IPv6 地址：内核 IPv6 被禁用后 add address 会失败
      var tunAddrs = rt.ipv6 ? ["172.19.0.1/30", "fdfe:dcba:9876::1/126"] : ["172.19.0.1/30"];
      inbounds.push({
        type: "tun",
        tag: "tun-in",
        address: tunAddrs,
        mtu: 9000,
        auto_route: true,
        strict_route: false,
        stack: en.stack || "gvisor"
      });
    } else {
      inbounds.push({
        type: "tproxy",
        tag: "tproxy-in",
        listen: "::",
        listen_port: en.tproxy_port,
        network: ["tcp", "udp"]
      });
      // 强制走代理的 App 走这个口（iptables 按 UID 打不同 mark 分流到它）
      if (rt.app_proxy.length) {
        inbounds.push({
          type: "tproxy",
          tag: "tproxy-force",
          listen: "::",
          listen_port: en.force_port,
          network: ["tcp", "udp"]
        });
      }
    }
    cfg.inbounds = inbounds;

    /* 实验性 */
    var clashMode = rt.mode === "global" ? "GlobalProxy" : (rt.mode === "direct" ? "Direct" : "Rule");
    cfg.experimental = {
      clash_api: {
        external_controller: "127.0.0.1:" + en.api_port,
        default_mode: clashMode
      },
      cache_file: { enabled: true, path: DATA_DIR + "/cache.db" }
    };

    cfg.outbounds = outbounds;
    return cfg;
  }

  root.SBGen = {
    DEFAULTS: DEFAULTS,
    DATA_DIR: DATA_DIR,
    MOD_DIR: MOD_DIR,
    normalize: normalize,
    buildConfig: buildConfig
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
