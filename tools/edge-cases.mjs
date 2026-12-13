import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import vm from "node:vm";
const ctx = { console, URL, atob: (s)=>Buffer.from(s,"base64").toString("binary") };
ctx.globalThis = ctx; ctx.window = ctx; ctx.decodeURIComponent = decodeURIComponent;
vm.createContext(ctx);
vm.runInContext(readFileSync("module/webroot/gen.js","utf8"), ctx);
const G = ctx.SBGen;
const bin = process.env.SB_BIN || "./.work/sing-box-1.14.9-linux-amd64/sing-box";

const cases = {
  "vless 无 sni 无 reality（utls 默认开）": { node: { type:"vless", server:"1.2.3.4", server_port:443, uuid:"11111111-2222-3333-4444-555555555555" } },
  "vless 无 sni + reality": { node: { type:"vless", server:"1.2.3.4", server_port:443, uuid:"11111111-2222-3333-4444-555555555555", reality:true, reality_public_key:"jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0", reality_short_id:"ab" } },
  "trojan 无 sni": { node: { type:"trojan", server:"1.2.3.4", server_port:443, password:"pw" } },
  "hy2 无 sni": { node: { type:"hysteria2", server:"1.2.3.4", server_port:443, password:"pw" } },
  "广告过滤开（geosite-ads）": { node: { type:"ss", server:"1.2.3.4", server_port:8388, method:"aes-128-gcm", password:"pw" }, routing: { block_ads: true, ad_domains: ["ads.example.com","*.track.example"] } },
  "广告过滤关": { node: { type:"ss", server:"1.2.3.4", server_port:8388, method:"aes-128-gcm", password:"pw" }, routing: { block_ads: false } },
  "排除 App uid 非空": { node: { type:"ss", server:"1.2.3.4", server_port:8388, method:"aes-128-gcm", password:"pw" }, routing: { exclude_uids: [10123, 10145] } },
  "IPv6 开启": { node: { type:"ss", server:"1.2.3.4", server_port:8388, method:"aes-128-gcm", password:"pw" }, routing: { ipv6: true } },
  "全局代理 + IPv6": { node: { type:"ss", server:"1.2.3.4", server_port:8388, method:"aes-128-gcm", password:"pw" }, routing: { ipv6: true, mode: "global" } },
  "自定义 DNS 域名形式": { node: { type:"ss", server:"1.2.3.4", server_port:8388, method:"aes-128-gcm", password:"pw" }, routing: { dns_remote:"https://dns.google/dns-query" } },
};
let bad=0;
for (const [name, patch] of Object.entries(cases)) {
  try {
    const cfg = G.buildConfig(G.normalize(patch));
    cfg.route.rule_set.forEach(r => r.path = "module/rules/" + r.path.split("/").pop());
    const f = ".work/edge-" + name.replace(/[^a-z0-9]/gi,"_") + ".json";
    writeFileSync(f, JSON.stringify(cfg, null, 2));
    let ok=false, lastErr="";
    for (let a=0; a<3 && !ok; a++) {   // 容器内存紧张时进程可能被回收
      try { execFileSync(bin, ["check","-c",f], { stdio:"pipe" }); ok=true; }
      catch(e){ lastErr = e.stderr?e.stderr.toString():e.message; }
    }
    if (!ok) throw new Error(lastErr);
    console.log("OK   " + name);
  } catch (e) {
    bad++;
    console.log("FAIL " + name + "\n     " + (e.stderr?e.stderr.toString():e.message).replace(/\x1b\[[0-9;]*m/g,"").replace(/\n/g,"\n     ").slice(0,400));
  }
}
process.exit(bad?1:0);
