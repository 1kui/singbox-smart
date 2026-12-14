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
      mode: "tun",           // tun（默认，实测 App 兼容性最好） | tproxy | auto
      resolved: "tun",       // WebUI 探测后的实际引擎（mode=auto 时生效）
      tproxy_port: 17890,
      force_port: 17995,     // 强制走代理的 App 用这个 TPROXY 口（另一个 inbound）
      dns_port: 17891,
      api_port: 17892,
      log_level: "info",
      // 默认 gvisor：实测 system 栈在 Android TUN 上会丢 DNS 劫持 →
      // 出现大量 "router: missing fakeip record"（App 拿着假 IP 却查不到域名）→ 类断网
      // 想要更高吞吐可手动切 system，但请先在状态页确认 fakeip 正常
      stack: "gvisor"        // gvisor（默认，稳） | system（快但不稳）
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
      bypass_domains: ["ascl.top"],   // 永远直连的域名后缀（自建服务/保命域名）
      block_ads: true,       // 广告过滤（geosite:category-ads-all + 自定义域名）
      ad_domains: [],        // 额外要屏蔽的域名（每行一个）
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
    if (!Array.isArray(n.routing.ad_domains)) n.routing.ad_domains = [];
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
    // ===== DNS：双栈 fakeip（实战结论，勿改回普通解析）=====
    // 为什么必须 fakeip：
    // ① 国内 DNS 对部分域名（如 s.youtube.com）投毒，直接解析会拿到假 IP
    // ② fakeip 让 App 拿到假地址，sing-box 按【域名】出站，由服务器解析 → 免疫投毒
    // ③ 必须【双栈】都给假地址：手机是双栈网络，若只给 A 而 AAAA 被丢/拒，
    //    App 会先试 IPv6 等超时，表现为“等十几秒才打开”
    // dns-cn 若填的是域名形式 DoH（https://dns.xx/dns-query），必须给 domain_resolver，
    // 否则 sing-box 直接报 missing domain resolver for domain server address（起不来）
    var dnsCnIsDomain = /^https?:\/\//.test(String(rt.dns_cn || ""));
    var servers = [];
    if (dnsCnIsDomain) servers.push({ type: "udp", tag: "dns-boot", server: "223.5.5.5" });
    servers.push(dnsServer("dns-cn", rt.dns_cn, "direct", dnsCnIsDomain ? "dns-boot" : null));
    // TUN 引擎才给 v6 假地址；TPROXY 只接管 IPv4，给了 v6 假地址就是黑洞（实测“连不上”）
    servers.push(engine === "tun"
      ? { type: "fakeip", tag: "dns-fakeip", inet4_range: "198.18.0.0/15", inet6_range: "fc00::/18" }
      : { type: "fakeip", tag: "dns-fakeip", inet4_range: "198.18.0.0/15" });
    // fakeip 只支持 A/AAAA；HTTPS(65)/其它类型交给 final(dns-cn) 解析，
    // 否则会出现 "only IP queries are supported by fakeip" 的解析失败
    // ===== DNS 分流规则（顺序即优先级，别乱改）=====
    // ① 国内域名 → 本地 DNS 直接给【真实 IP】：这类域名后面要路由到 direct，
    //    如果给了 fake IP，sing-box 会报
    //    "a resolve action is required before routing to outbound/direct" 并拒绝连接
    // ② 其余域名 → fakeip（假地址，按域名走代理，免疫 DNS 投毒）
    // ③ HTTPS(65) 记录带真实 ipv4hint/ipv6hint，会绕过 fakeip → 直接拒绝
    var dnsRules = [
      { rule_set: ["geosite-cn"], server: "dns-cn" },
      { query_type: ["HTTPS"], action: "reject" },
      { query_type: ["A"], server: "dns-fakeip" }
    ];
    if (engine === "tun") dnsRules.push({ query_type: ["AAAA"], server: "dns-fakeip" });
    else dnsRules.push({ query_type: ["AAAA"], action: "reject" });   // tproxy 只接管 v4
    cfg.dns = {
      servers: servers,
      rules: dnsRules,
      final: "dns-cn"
    };

    /* 出站 */
    var outbounds = [buildOutbound(node), { type: "direct", tag: "direct" }];
    if (!rt.ipv6) outbounds.push({ type: "block", tag: "block" });

    /* 路由 */
    var rules = [
      { action: "sniff" },
      { protocol: "dns", action: "hijack-dns" }
    ];
    // 自建服务 / 保命域名：永远直连（不然代理一出问题连管理界面都进不去）
    if (rt.bypass_domains && rt.bypass_domains.length) {
      rules.push({ domain_suffix: rt.bypass_domains, outbound: "direct" });
    }
    // 广告过滤：命中直接 reject（放在抢 DNS 之后、分流之前）
    if (rt.block_ads) {
      rules.push({ rule_set: ["geosite-ads"], action: "reject" });
      if (rt.ad_domains && rt.ad_domains.length) {
        rules.push({ domain: rt.ad_domains, action: "reject" });
      }
    }
    rules.push({ ip_is_private: true, outbound: "direct" });
    // 按应用强制走代理：force 入站 + inbound 规则【恒定存在】，这样改名单只需重刷 iptables，
    // 不用重写配置、不用重启核心（名单为空时不会有流量从这个口进来）
    if (engine === "tproxy") {
      rules.push({ inbound: ["tproxy-force"], outbound: "proxy" });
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
    // 代理服务器自己的地址必须直连（否则会"连向自己还要再过一层代理"）
    if (node.server && /^\d{1,3}(\.\d{1,3}){3}$/.test(node.server)) {
      rules.push({ ip_cidr: [node.server], outbound: "direct" });
    }
    rules.push({ rule_set: ["geosite-cn"], outbound: "direct" });
    rules.push({ rule_set: ["geoip-cn"], outbound: "direct" });
    rules.push({ rule_set: ["cn6"], outbound: "direct" });        // 国内 IPv6 → 直连
    // 注意：绝不能加 { ip_version: 6, outbound: "block" } ——
    // v6 静默丢包会让双栈 App 等超时（实测“十几秒才加载”的元凶）。
    // v6 现在和 v4 一样走 fakeip + 代理。

    cfg.route = {
      default_domain_resolver: "dns-cn",
      // 只有 TUN 模式需要进程反查（TPROXY 靠 iptables 打标，不需要）
      find_process: engine === "tun" && (rt.app_proxy.length > 0 || rt.app_direct.length > 0),
      rule_set: [
        { type: "local", tag: "geosite-cn", format: "binary", path: DATA_DIR + "/rules/geosite-cn.srs" },
        { type: "local", tag: "geoip-cn", format: "binary", path: DATA_DIR + "/rules/geoip-cn.srs" },
        // 国内 IPv6 段（来自 gaoyifan/china-operator-ip 的 china6.txt，1291 条）
        // geoip-cn.srs 只有 IPv4，缺了它国内 v6 会被判成"国外"送去代理（真机日志实锤）
        { type: "local", tag: "cn6", format: "source", path: DATA_DIR + "/rules/cn6.json" },
        ...(rt.block_ads ? [{ type: "local", tag: "geosite-ads", format: "binary", path: DATA_DIR + "/rules/geosite-category-ads-all.srs" }] : [])
      ],
      rules: rules,
      final: "proxy",
      auto_detect_interface: true
    };

    /* 入站 */
    var inbounds = [];
    if (engine === "tun") {
      // 双栈地址强制给全：手机有公网 IPv6 时，tun 也必须能接管 v6，否则 v6 会黑洞
      var tunAddrs = ["172.19.0.1/30", "fdfe:dcba:9876::1/126"];
      inbounds.push({
        type: "tun",
        tag: "tun-in",
        address: tunAddrs,
        mtu: 1400,          // 移动网络(CGNAT)下 9000/1500 容易大包被丢，1400 最稳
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
      // 强制走代理的 App 走这个口（iptables 按 UID 打第 25 位 mark 分流到它）
      // 恒常保留：名单为空时这个端口只是没人访问，不产生任何影响
      inbounds.push({
        type: "tproxy",
        tag: "tproxy-force",
        listen: "::",
        listen_port: en.force_port,
        network: ["tcp", "udp"]
      });
    }
    cfg.inbounds = inbounds;

    /* 实验性 */
    var clashMode = rt.mode === "global" ? "GlobalProxy" : (rt.mode === "direct" ? "Direct" : "Rule");
    cfg.experimental = {
      clash_api: {
        external_controller: "127.0.0.1:" + en.api_port,
        default_mode: clashMode
      },
      cache_file: {
        enabled: true,
        path: DATA_DIR + "/cache.db",
        // 关键：默认 false 时假 IP 映射不落盘，核心一重启，之前发给 App 的假 IP
        // 全部变成“孤儿”→ 满屏 "router: missing fakeip record"
        store_fakeip: true
      }
    };

    cfg.outbounds = outbounds;
    return cfg;
  }

  // shell 专用键值文件（脚本端只读它，不再解析 JSON）
  function buildRuntimeEnv(raw) {
    var s = normalize(raw);
    var eng = (s.engine.mode === "auto") ? (s.engine.resolved || "tun") : s.engine.mode;
    return [
      "ENGINE=" + eng,
      "TPROXY_PORT=" + s.engine.tproxy_port,
      "FORCE_PORT=" + s.engine.force_port,
      "API_PORT=" + s.engine.api_port,
      "LOG_LEVEL=" + (s.engine.log_level || "info"),
      "STACK=" + (s.engine.stack || "gvisor"),
      "MODE=" + (s.routing.mode || "split"),
      "BLOCK_QUIC=" + (s.routing.block_quic ? 1 : 0),
      "BLOCK_ADS=" + (s.routing.block_ads ? 1 : 0),
      "APP_PROXY=" + (s.routing.app_proxy || []).join(" "),
      "APP_DIRECT=" + (s.routing.app_direct || []).join(" "),
      "AD_DOMAINS=" + (s.routing.ad_domains || []).join(" "),
      "BYPASS_DOMAINS=" + (s.routing.bypass_domains || []).join(" "),
      "AUTOSTART=" + (s.autostart ? 1 : 0)
    ].join("\n") + "\n";
  }

  root.SBGen = {
    DEFAULTS: DEFAULTS,
    DATA_DIR: DATA_DIR,
    MOD_DIR: MOD_DIR,
    normalize: normalize,
    buildConfig: buildConfig,
    buildRuntimeEnv: buildRuntimeEnv
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
