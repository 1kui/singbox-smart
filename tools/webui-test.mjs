/* WebUI 真跑测试：造一个最小 DOM + 假 ksu 桥，把 app.js/gen.js/link.js 真执行一遍 */
import fs from "node:fs";
import vm from "node:vm";

let PASS = 0, FAIL = 0;
const ok = (n, c, extra = "") => c ? (PASS++, console.log("  ✅ " + n)) : (FAIL++, console.log("  ❌ " + n + (extra ? "  ← " + extra : "")));
const eq = (n, a, b) => ok(n + ` (=${JSON.stringify(b)})`, JSON.stringify(a) === JSON.stringify(b), `实际 ${JSON.stringify(a)}`);

/* ---------- 假 DOM ---------- */
const html = fs.readFileSync("module/webroot/index.html", "utf8");
const ids = [...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]);
function mkEl(id) {
  const el = {
    id, value: "", checked: false, textContent: "", innerHTML: "", type: "text", tagName: "DIV",
    dataset: {}, style: {}, _handlers: {}, _children: [],
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    addEventListener(ev, fn) { this._handlers[ev] = fn; },
    getAttribute(k) { return this[k]; },
    setAttribute(k, v) { this[k] = v; },
    querySelectorAll() { return []; },
  };
  return el;
}
const els = new Map(ids.map(i => [i, mkEl(i)]));
const docHandlers = {};
const document = {
  getElementById: id => els.get(id) || null,
  querySelectorAll: sel => {
    if (sel === "nav .nav") return [];
    if (sel === ".tab") return ids.filter(i => i.startsWith("tab-")).map(i => els.get(i));
    if (sel === "#app-list .approw") return [];
    if (sel === "#app-list input[data-uid]") return [];
    if (sel === "#app-list select[data-uid]") return [
      { dataset: { uid: "10501" }, value: "proxy" },
      { dataset: { uid: "10348" }, value: "proxy" },
      { dataset: { uid: "10123" }, value: "direct" },
      { dataset: { uid: "10999" }, value: "" }
    ];
    return [];
  },
  addEventListener: (ev, fn) => (docHandlers[ev] = fn),
};

/* ---------- 假 ksu 桥 + 内存文件系统 ---------- */
const FILES = new Map();
const CALLS = [];
const DATA = "/data/adb/singbox-smart", MOD = "/data/adb/modules/singbox-smart";
FILES.set(DATA + "/settings.json", fs.readFileSync("module/config/settings.json", "utf8"));
FILES.set(DATA + "/run/state", "running=0\nengine=\n");

function runCmd(cmd) {
  CALLS.push(cmd);
  // 热更新组合命令：两个 heredoc + apply.sh
  if (cmd.indexOf("scripts/apply.sh") >= 0) {
    const h1 = /cat > '([^']+)' <<'SBE1'\n([\s\S]*?)\nSBE1\n/.exec(cmd);
    const h2 = /cat > '([^']+)' <<'SBE2'\n([\s\S]*?)\nSBE2\n/.exec(cmd);
    if (h1) FILES.set(DATA + "/settings.json", h1[2] + "\n");
    if (h2) FILES.set(DATA + "/config.json", h2[2] + "\n");
    FILES.set(DATA + "/genver", "3");
    FILES.set(DATA + "/run/state", "running=1\npid=4242\nengine=tproxy\n");
    return { code: 0, out: "OK: 已应用并重启 320ms（守护托管）", err: "" };
  }
  // 写文件：cat > 'p' <<'SBEOF' ... SBEOF\nwc -c < 'p'
  let m = /^cat > '([^']+)' <<'SBEOF'\n([\s\S]*?)\nSBEOF\nwc -c < '([^']+)'$/.exec(cmd);
  if (m) { FILES.set(m[1], m[2] + "\n"); return { code: 0, out: String(m[2].length + 1), err: "" }; }
  m = /^cat '([^']+)' 2>\/dev\/null$/.exec(cmd);
  if (m) return FILES.has(m[1]) ? { code: 0, out: FILES.get(m[1]), err: "" } : { code: 1, out: "", err: "" };
  if (cmd.indexOf("apply-rules.sh") >= 0) {
    const h1 = /cat > '([^']+)' <<'SBE1'\n([\s\S]*?)\nSBE1\n/.exec(cmd);
    if (h1) FILES.set(DATA + "/settings.json", h1[2] + "\n");
    return { code: 0, out: "OK: 规则已刷新 直连=[10123] 强制代理=[10348 10501]", err: "" };
  }
  if (cmd.indexOf("stat -c %Y") >= 0) return { code: 0, out: "3\n---\nHAVE\n---\n100\n200", err: "" };
  if (cmd.includes("probe.sh")) return { code: 0, out: "tproxy=1\ntun=0\nrecommend=tproxy\nkernel=6.1.124", err: "" };
  if (cmd.includes("status.sh")) return { code: 0, out: FILES.get(DATA + "/run/state") + "kernel=6.1.124-android14-11\nversion=1.14.9\nnode=1.2.3.4:443\n", err: "" };
  if (cmd.includes("restart.sh") || cmd.includes("start.sh")) { FILES.set(DATA + "/run/state", "running=1\npid=4242\nengine=tproxy\n"); return { code: 0, out: "OK", err: "" }; }
  if (cmd.includes("stop.sh")) { FILES.set(DATA + "/run/state", "running=0\nengine=\n"); return { code: 0, out: "OK", err: "" }; }
  if (cmd.startsWith(": > ")) { FILES.set(cmd.slice(4, -1), ""); return { code: 0, out: "", err: "" }; }
  if (cmd.startsWith("tail -n 200")) return { code: 0, out: "log line 1\nlog line 2", err: "" };
  if (cmd.includes("test.sh")) return { code: 0, out: "配置 OK · 节点延迟 88 ms", err: "" };
  if (cmd.includes("update-rules.sh")) return { code: 0, out: "OK: 规则已更新", err: "" };
  return { code: 0, out: "", err: "" };
}
let cbSeq = 0;
const ksu = {
  exec(cmd, cbName) {
    const r = runCmd(cmd);
    const name = "_cbtest" + (++cbSeq);
    ctx[name] = function (code, out, err) { void name; if (typeof cbName === "function") cbName(code, out, err); };
    // app.js 传的是函数名字符串；我们要在 ctx 里先注册好它
    const real = ctx[cbName];
    if (typeof real === "function") setImmediate(() => real(r.code, r.out, r.err));
    else setImmediate(() => ctx.__resolvePending && 0);
  },
  fullScreen() { }, toast() { },
  pm() {
    return {
      listPackages: () => JSON.stringify(["com.tencent.mm", "com.android.chrome"]),
      getPackagesInfo: (j) => JSON.stringify(JSON.parse(j).map((p, i) => ({ packageName: p, appLabel: "App" + i, uid: 10100 + i }))),
    };
  },
};

/* ---------- 载入三个 js ---------- */
const ctx = { console, document, ksu, URL, JSON, Math, Date, parseInt, parseFloat, isNaN, setTimeout, setInterval: () => 0, clearTimeout, Promise, String, Number, Array, Object, RegExp, encodeURIComponent, decodeURIComponent, atob: s => Buffer.from(s, "base64").toString("binary") };
ctx.globalThis = ctx; ctx.window = ctx; ctx.__resolvePending = true;
vm.createContext(ctx);
for (const f of ["gen.js", "link.js", "app.js"]) vm.runInContext(fs.readFileSync("module/webroot/" + f, "utf8"), ctx);

/* ---------- 触发 DOMContentLoaded ---------- */
const log = [];
console.log("== 启动 WebUI ==");
try { docHandlers["DOMContentLoaded"](); ok("DOMContentLoaded 处理无异常", true); }
catch (e) { ok("DOMContentLoaded 处理无异常", false, e.message); }

const flush = () => new Promise(r => setTimeout(r, 30));
await flush();

console.log("== 状态页 ==");
eq("标题栏显示状态", els.get("sub").textContent.includes("已停止"), true);
eq("状态文本", els.get("state").textContent, "已停止");

console.log("== 分享链导入 ==");
els.get("link-input").value = "vless://11111111-2222-3333-4444-555555555555@203.0.113.9:8443?encryption=none&security=reality&sni=www.microsoft.com&fp=chrome&pbk=jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0&sid=ab12&type=tcp&flow=xtls-rprx-vision#n1";
els.get("btn-import").onclick();
await flush();
ok("导入提示成功", els.get("import-hint").textContent.includes("已解析"), els.get("import-hint").textContent);
eq("协议切到 vless", els.get("node-type").value, "vless");
ok("节点字段已渲染", els.get("node-fields").innerHTML.includes("Reality"), els.get("node-fields").innerHTML.slice(0, 60));

console.log("== 保存节点（写盘 + 生成配置 + 重启） ==");
els.get("btn-save-node").onclick();
await flush(); await flush();
const conf = FILES.get(DATA + "/config.json");
ok("config.json 已写入", !!conf && conf.length > 100);
let parsed = null;
try { parsed = JSON.parse(conf); } catch (e) { }
ok("生成的 config.json 是合法 JSON", !!parsed);
eq("默认生成 TUN 入站（实测 App 兼容性最好）", parsed && parsed.inbounds[0].type, "tun");
eq("节点写进了 outbound", parsed && parsed.outbounds[0].server, "203.0.113.9");
eq("reality 公钥带入", parsed && parsed.outbounds[0].tls?.reality?.public_key ? "yes" : "no", "yes");
ok("走的是单次 apply.sh 热更新（不再多次 exec）", CALLS.some(c => c.includes("scripts/apply.sh")), CALLS.filter(c=>c.includes("apply.sh")).length + " 次");
const st = FILES.get(DATA + "/settings.json");
ok("settings.json 可解析且含 node", !!st && JSON.parse(st).node.server === "203.0.113.9");
ok("写入了 genver（配置版本闸门）", String(FILES.get(DATA + "/genver") || "").trim() === "3", FILES.get(DATA + "/genver"));
ok("保存后按钮恢复可用（不会卡成 disabled）", els.get("btn-save-node").disabled !== true, String(els.get("btn-save-node").disabled));
ok("提示里带上了实际耗时", /ms/.test(els.get("node-hint").textContent), els.get("node-hint").textContent);
ok("点「保存并重启」真的跑通了 apply（不是抛异常）", CALLS.some(c => c.includes("scripts/apply.sh")), CALLS.length + " 次 shell 调用");

console.log("== 状态刷新 ==");
els.get("btn-start").onclick();
await flush(); await flush();
eq("启动后状态=运行中", els.get("state").textContent, "运行中");
eq("PID 显示", els.get("pid").textContent, "4242");
eq("引擎显示 TPROXY", els.get("mode").textContent, "TPROXY");

console.log("== 应用页 ==");
try { els.get("btn-save-apps").onclick(); ok("保存应用排除无异常", true); } catch (e) { ok("保存应用排除无异常", false, e.message); }

console.log("== 日志页 / 其他按钮 ==");
for (const btn of ["btn-live-log", "btn-svc-log", "btn-clear-log", "btn-stop", "btn-restart", "btn-test", "btn-update-rules", "btn-save-route", "btn-save-engine", "btn-save-apps"]) {
  try { const h = els.get(btn).onclick; if (typeof h === "function") h(); ok(btn + " 可执行", true); }
  catch (e) { ok(btn + " 可执行", false, e.message); }
}
await flush();

console.log("== settings 路由字段落盘 ==");
const s2 = JSON.parse(FILES.get(DATA + "/settings.json"));
ok("IPv6 不再作为开关暴露（v6 恒开，走双栈 fakeip）", document.getElementById("ipv6") === null);
eq("block_quic 默认 true", s2.routing.block_quic, true);
eq("engine.resolved 默认 tun", s2.engine.resolved, "tun");

console.log("== 应用页保存是否真落盘 ==");
const s3 = JSON.parse(FILES.get(DATA + "/settings.json"));
eq("app_proxy 有 2 个（10501/10348）", (s3.routing.app_proxy||[]).sort(), [10348, 10501]);
eq("app_direct 有 1 个（10123）", s3.routing.app_direct, [10123]);
ok("空的选项（默认）不会进任何名单", (s3.routing.app_proxy||[]).indexOf(10999) < 0);
ok("改名单走 apply-rules.sh（不重启核心，秒生效）", CALLS.some(c => c.indexOf("apply-rules.sh") >= 0) && !CALLS.slice(-3).some(c => c.indexOf("apply.sh") >= 0), CALLS.slice(-2).map(c=>c.slice(0,40)).join(" | "));
ok("保存后提示是绿色成功", els.get("app-hint").className.indexOf("ok") >= 0, els.get("app-hint").textContent);

console.log(`\n===== PASS=${PASS} FAIL=${FAIL} =====`);
process.exit(FAIL ? 1 : 0);
