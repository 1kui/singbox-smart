/* ============================================================
 * link.js —— 分享链解析：ss:// / vmess:// / vless:// / trojan:// /
 *            hysteria2:// / tuic://  →  settings.node
 * ============================================================ */
(function (root) {
  "use strict";

  function b64d(s) {
    s = String(s).trim().replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    var raw = atob(s);
    try {
      return decodeURIComponent(escape(raw));
    } catch (e) {
      return raw;
    }
  }

  function port(v, dflt) { var n = parseInt(v, 10); return n > 0 && n < 65536 ? n : dflt; }
  function truthy(v) { return v === "1" || v === "true" || v === true; }

  function baseNode() {
    return {
      type: "vless", tag: "proxy", server: "", server_port: 443, uuid: "", password: "",
      method: "2022-blake3-aes-128-gcm", flow: "", alter_id: 0, security: "auto", sni: "",
      insecure: false, utls: true, fingerprint: "chrome", reality: false,
      reality_public_key: "", reality_short_id: "", transport: "tcp",
      ws_path: "/", ws_host: "", grpc_service: "", obfs: "", obfs_password: ""
    };
  }

  function fromVless(u) {
    var url = new URL(u), p = url.searchParams, n = baseNode();
    n.type = "vless";
    n.server = url.hostname;
    n.server_port = port(url.port, 443);
    n.uuid = decodeURIComponent(url.username || "");
    n.flow = p.get("flow") || "";
    n.sni = p.get("sni") || p.get("peer") || "";
    n.fingerprint = p.get("fp") || "chrome";
    n.insecure = truthy(p.get("allowInsecure")) || truthy(p.get("insecure"));
    var sec = (p.get("security") || "none").toLowerCase();
    if (sec === "reality") {
      n.reality = true;
      n.reality_public_key = p.get("pbk") || "";
      n.reality_short_id = p.get("sid") || "";
      n.utls = true;
    }
    var t = (p.get("type") || "tcp").toLowerCase();
    if (t === "ws") { n.transport = "ws"; n.ws_path = p.get("path") || "/"; n.ws_host = p.get("host") || ""; }
    else if (t === "grpc") { n.transport = "grpc"; n.grpc_service = p.get("serviceName") || ""; }
    return n;
  }

  function fromTrojan(u) {
    var url = new URL(u), p = url.searchParams, n = baseNode();
    n.type = "trojan";
    n.server = url.hostname;
    n.server_port = port(url.port, 443);
    n.password = decodeURIComponent(url.username || "");
    n.sni = p.get("sni") || p.get("peer") || "";
    n.insecure = truthy(p.get("allowInsecure")) || truthy(p.get("insecure"));
    var t = (p.get("type") || "tcp").toLowerCase();
    if (t === "ws") { n.transport = "ws"; n.ws_path = p.get("path") || "/"; n.ws_host = p.get("host") || ""; }
    else if (t === "grpc") { n.transport = "grpc"; n.grpc_service = p.get("serviceName") || ""; }
    return n;
  }

  function fromVmess(u) {
    var j = JSON.parse(b64d(u.slice("vmess://".length)));
    var n = baseNode();
    n.type = "vmess";
    n.server = j.add;
    n.server_port = port(j.port, 443);
    n.uuid = j.id;
    n.alter_id = parseInt(j.aid, 10) || 0;
    n.security = j.scy || "auto";
    n.sni = j.sni || j.host || "";
    n.insecure = truthy(j.allowInsecure) || truthy(j.insecure) || j.verify_cert === false;
    var net = (j.net || "tcp").toLowerCase();
    if (net === "ws") { n.transport = "ws"; n.ws_path = j.path || "/"; n.ws_host = j.host || ""; }
    else if (net === "grpc") { n.transport = "grpc"; n.grpc_service = j.path || ""; }
    if ((j.tls || "").toLowerCase() === "tls" && !n.sni) n.sni = j.add;
    return n;
  }

  function fromSS(u) {
    var s = u.slice("ss://".length);
    var n = baseNode();
    n.type = "ss";
    var hash = s.indexOf("#");
    if (hash >= 0) s = s.slice(0, hash);
    var q = s.indexOf("?");
    if (q >= 0) s = s.slice(0, q);
    var userinfo, hostport;
    if (s.indexOf("@") >= 0) {
      var at = s.lastIndexOf("@");
      userinfo = decodeURIComponent(s.slice(0, at));
      hostport = s.slice(at + 1);
      if (userinfo.indexOf(":") < 0) userinfo = b64d(userinfo);
    } else {
      var dec = b64d(s);
      var at2 = dec.lastIndexOf("@");
      userinfo = dec.slice(0, at2);
      hostport = dec.slice(at2 + 1);
    }
    var ci = userinfo.indexOf(":");
    n.method = userinfo.slice(0, ci);
    n.password = userinfo.slice(ci + 1);
    var hp = hostport.split(":");
    n.server = hp[0];
    n.server_port = port(hp[1], 8388);
    return n;
  }

  function fromHysteria2(u) {
    var url = new URL(u), p = url.searchParams, n = baseNode();
    n.type = "hysteria2";
    n.server = url.hostname;
    n.server_port = port(url.port, 443);
    n.password = decodeURIComponent(url.username || "") || (p.get("password") || "");
    n.sni = p.get("sni") || p.get("peer") || "";
    n.insecure = truthy(p.get("insecure")) || truthy(p.get("allowInsecure"));
    var obfs = p.get("obfs");
    if (obfs && obfs !== "none") { n.obfs = obfs; n.obfs_password = p.get("obfs-password") || p.get("obfs_password") || ""; }
    return n;
  }

  function fromTuic(u) {
    var url = new URL(u), p = url.searchParams, n = baseNode();
    n.type = "tuic";
    n.server = url.hostname;
    n.server_port = port(url.port, 443);
    n.uuid = decodeURIComponent(url.username || "");
    n.password = decodeURIComponent(url.password || "");
    n.sni = p.get("sni") || p.get("peer") || "";
    n.insecure = truthy(p.get("allow_insecure")) || truthy(p.get("insecure"));
    return n;
  }

  function parse(link) {
    var s = String(link || "").trim();
    if (!s) throw new Error("链接为空");
    if (/^vless:\/\//i.test(s)) return fromVless(s);
    if (/^vmess:\/\//i.test(s)) return fromVmess(s);
    if (/^ss:\/\//i.test(s)) return fromSS(s);
    if (/^trojan:\/\//i.test(s)) return fromTrojan(s);
    if (/^(hysteria2?|hy2):\/\//i.test(s)) return fromHysteria2(s.replace(/^hy2:\/\//i, "hysteria2://"));
    if (/^tuic:\/\//i.test(s)) return fromTuic(s);
    throw new Error("不认识的链接类型（支持 ss/vmess/vless/trojan/hysteria2/tuic）");
  }

  root.SBLink = { parse: parse };
})(typeof globalThis !== "undefined" ? globalThis : this);
