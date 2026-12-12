/* 运行时校验：sing-box 的很多检查只在 run 时才做（check 不覆盖）。
   做法：把 tproxy/tun 入站换成 socks（本机无特权也能起），其余配置原样，
   真跑 3 秒；进程还活着才算过。 */
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import vm from "node:vm";

const BIN = process.env.SB_BIN || "./.work/sing-box-1.14.9-linux-amd64/sing-box";
const TMP = ".work/rt";
mkdirSync(TMP, { recursive: true });

const ctx = { console, URL, atob: s => Buffer.from(s, "base64").toString("binary") };
ctx.globalThis = ctx; ctx.window = ctx; vm.createContext(ctx);
vm.runInContext(readFileSync("module/webroot/gen.js", "utf8"), ctx);
const G = ctx.SBGen;

const NODES = {
  vless_reality: { type: "vless", server: "1.2.3.4", server_port: 443, uuid: "11111111-2222-3333-4444-555555555555", flow: "xtls-rprx-vision", sni: "www.microsoft.com", reality: true, reality_public_key: "jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0", reality_short_id: "ab" },
  trojan_insecure: { type: "trojan", server: "192.0.2.10", server_port: 5556, password: "pw", insecure: true },
  vmess_ws: { type: "vmess", server: "1.2.3.4", server_port: 443, uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", transport: "ws", ws_host: "a.example.com", sni: "a.example.com" },
  ss: { type: "ss", server: "1.2.3.4", server_port: 8388, method: "aes-128-gcm", password: "pw" },
  hy2: { type: "hysteria2", server: "1.2.3.4", server_port: 443, password: "pw", sni: "x.example.com" },
  tuic: { type: "tuic", server: "1.2.3.4", server_port: 443, uuid: "11111111-2222-3333-4444-555555555555", password: "pw", sni: "x.example.com" },
};

const cases = [];
for (const [k, node] of Object.entries(NODES)) cases.push(["node=" + k, { node }]);
cases.push(["engine=tun", { node: NODES.ss, engine: { mode: "tun", resolved: "tun" } }]);
cases.push(["ipv6 开启", { node: NODES.ss, routing: { ipv6: true } }]);
cases.push(["域名型 DoH", { node: NODES.ss, routing: { dns_remote: "https://dns.google/dns-query" } }]);
cases.push(["排除 UID", { node: NODES.ss, routing: { exclude_uids: [10123, 10145] } }]);
cases.push(["全局代理", { node: NODES.ss, routing: { mode: "global" } }]);
cases.push(["全局直连", { node: NODES.ss, routing: { mode: "direct" } }]);
cases.push(["按应用强制走代理(tproxy)", { node: NODES.ss, routing: { app_proxy: [10123, 10124] } }]);
cases.push(["按应用强制直连(tproxy)", { node: NODES.ss, routing: { app_direct: [10145] } }]);
cases.push(["按应用双向(tun)", { node: NODES.ss, engine: { mode: "tun", resolved: "tun" }, routing: { app_proxy: [10123], app_direct: [10145] } }]);
cases.push(["手动名单 force_proxy/force_direct", { node: NODES.ss, routing: { force_proxy: ["google.com", "*.youtube.com", "1.1.1.1"], force_direct: ["example.cn", "223.5.5.5/32", "10.0.0.0/8"] } }]);

function runOnce(name, idx) {
  const cfg = G.buildConfig(G.normalize(cases[idx][1]));
  cfg.route.rule_set.forEach(r => { r.path = "module/rules/" + r.path.split("/").pop(); });
  // 无特权也能起的入站（保留原 tag，否则 inbound 规则引用不到；端口按序号错开）
  cfg.inbounds = (cfg.inbounds || []).map(function (ib, k) {
    return { type: "socks", tag: ib.tag, listen: "127.0.0.1", listen_port: 28000 + idx * 10 + k };
  });
  if (!cfg.inbounds.length) cfg.inbounds = [{ type: "socks", tag: "socks-in", listen: "127.0.0.1", listen_port: 28000 + idx }];
  cfg.experimental.clash_api.external_controller = "127.0.0.1:" + (29000 + idx);
  cfg.experimental.cache_file.path = `${TMP}/cache-${idx}.db`;
  cfg.log = { level: "warn" };
  const f = `${TMP}/cfg-${idx}.json`;
  writeFileSync(f, JSON.stringify(cfg, null, 2));

  return new Promise(res => {
    const p = spawn(BIN, ["run", "-c", f], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, TMPDIR: TMP }   // 容器 /tmp 是 256MB tmpfs，常被打满
    });
    let err = "";
    p.stderr.on("data", d => { err += d.toString(); });
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      p.kill("SIGKILL");
      res({ ok: true, err });
    }, 3000);
    p.on("exit", code => {
      if (done) return;
      clearTimeout(timer);
      res({ ok: false, code, err });
    });
  });
}

let bad = 0;
for (let i = 0; i < cases.length; i++) {
  const name = cases[i][0];
  const r = await runOnce(name, i);
  if (r.ok) console.log("OK   " + name);
  else {
    bad++;
    console.log("FAIL " + name + "\n     " + r.err.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-3).join("\n     "));
  }
}
console.log(bad ? `\n运行时校验失败 ${bad} 项` : "\n运行时校验全部通过");
process.exit(bad ? 1 : 0);
