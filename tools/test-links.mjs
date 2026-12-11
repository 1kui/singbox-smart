import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const ctx = { atob: (s) => Buffer.from(s, "base64").toString("binary"), URL, console };
ctx.globalThis = ctx; ctx.window = ctx; ctx.decodeURIComponent = decodeURIComponent; ctx.escape = globalThis.escape || ((s)=>s);
vm.createContext(ctx);
for (const f of ["gen.js", "link.js"]) vm.runInContext(readFileSync("module/webroot/" + f, "utf8"), ctx);
const { SBGen, SBLink } = ctx;

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const vmessJson = b64(JSON.stringify({ v: "2", ps: "t", add: "1.2.3.4", port: "443", id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", aid: "0", scy: "auto", net: "ws", path: "/ray", host: "a.example.com", tls: "tls", sni: "a.example.com" }));
const ssLegacy = "ss://" + b64("aes-256-gcm:pass:with:colons@5.6.7.8:8388");
const ssSip = "ss://" + b64("aes-256-gcm:password") + "@5.6.7.8:8388#node";
const links = {
  vless_reality: "vless://11111111-2222-3333-4444-555555555555@1.2.3.4:443?encryption=none&security=reality&sni=www.microsoft.com&fp=chrome&pbk=jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0&sid=ab12&type=tcp&flow=xtls-rprx-vision#reality",
  vless_ws: "vless://11111111-2222-3333-4444-555555555555@1.2.3.4:443?security=tls&sni=x.example.com&type=ws&path=%2Fws&host=x.example.com#ws",
  vmess: "vmess://" + vmessJson,
  ss_sip002: ssSip,
  ss_legacy: ssLegacy,
  trojan: "trojan://mypass@1.2.3.4:443?sni=x.example.com&type=tcp#t",
  hy2: "hysteria2://pw123@1.2.3.4:8443?sni=x.example.com&insecure=1&obfs=salamander&obfs-password=op#h",
  tuic: "tuic://11111111-2222-3333-4444-555555555555:pw@1.2.3.4:443?sni=x.example.com&alpn=h3#tuic",
};
const bin = process.env.SB_BIN || "./.work/sing-box-1.14.9-linux-amd64/sing-box";
let bad = 0;
for (const [name, link] of Object.entries(links)) {
  try {
    const node = SBLink.parse(link);
    const s = SBGen.normalize({ node });
    const cfg = SBGen.buildConfig(s);
    cfg.route.rule_set.forEach(r => { r.path = "module/rules/" + r.path.split("/").pop(); });
    const f = `.work/link-${name}.json`;
    writeFileSync(f, JSON.stringify(cfg, null, 2));
    execFileSync(bin, ["check", "-c", f], { stdio: "pipe" });
    console.log("OK  ", name.padEnd(14), node.type.padEnd(9), node.server + ":" + node.server_port, node.transport || "", node.reality ? "reality" : "");
  } catch (e) {
    bad++;
    console.log("FAIL", name, "\n", (e.stderr ? e.stderr.toString() : e.message).slice(0, 400));
  }
}
process.exit(bad ? 1 : 0);
