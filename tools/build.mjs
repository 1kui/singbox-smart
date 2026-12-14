// 构建：补依赖 → 打 zip → 校验
// 用法：node tools/build.mjs [--arch=arm64] [--no-download]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, statSync, copyFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { makeZip, verifyZip } from "./zip.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MOD = join(ROOT, "module");
const DIST = join(ROOT, "dist");
const WORK = join(ROOT, ".work");

const SB_VER = process.env.SB_VER || "v1.14.9";
const ARCH = (process.argv.find((a) => a.startsWith("--arch=")) || "--arch=arm64").split("=")[1];
const NO_DL = process.argv.includes("--no-download");
const ABITAG = ARCH === "arm64" ? "android-arm64" : "android-arm";

function log(...a) { console.log("[build]", ...a); }

function findFile(dir, name) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { const r = findFile(p, name); if (r) return r; }
    else if (e.name === name && statSync(p).size > 5_000_000) return p;
  }
  return null;
}

/* ---------- 1. sing-box 二进制 ---------- */
function ensureBinary() {
  const out = join(MOD, "bin", "sing-box");
  mkdirSync(join(MOD, "bin"), { recursive: true });   // 空目录不进 git，必须自己建
  if (existsSync(out) && statSync(out).size > 5_000_000) {
    log("二进制已存在:", out, (statSync(out).size / 1048576).toFixed(1) + "MB");
    return;
  }
  if (NO_DL) throw new Error("缺少 module/bin/sing-box 且指定了 --no-download");
  mkdirSync(WORK, { recursive: true });
  const tar = join(WORK, `sing-box-${ARCH}.tar.gz`);
  const url = `https://github.com/SagerNet/sing-box/releases/download/${SB_VER}/sing-box-${SB_VER.replace(/^v/, "")}-${ABITAG}.tar.gz`;
  log("下载", url);
  execFileSync("curl", ["-fsSL", "--retry", "3", "--max-time", "600", "-o", tar, url], { stdio: "inherit" });
  log("包大小:", statSync(tar).size, "B");
  log("解包");
  execFileSync("tar", ["-xzf", tar, "-C", WORK], { stdio: "inherit" });
  log("解包后 .work:", readdirSync(WORK).join(" | "));
  const found = findFile(WORK, "sing-box");
  if (!found) throw new Error("解包后找不到 sing-box 二进制，.work 内容: " + readdirSync(WORK).join(", "));
  log("使用:", found);
  copyFileSync(found, out);
  execFileSync("chmod", ["0755", out]);
  log("二进制就绪:", (statSync(out).size / 1048576).toFixed(1) + "MB");
}

/* ---------- 1b. 规则库 ---------- */
function ensureRules() {
  const dir = join(MOD, "rules");
  mkdirSync(dir, { recursive: true });
  const need = [["sing-geosite", "geosite-cn"], ["sing-geoip", "geoip-cn"], ["sing-geosite", "geosite-category-ads-all"]];
  for (const [repo, name] of need) {
    const out = join(dir, name + ".srs");
    if (existsSync(out) && statSync(out).size > 1000) { log("规则已存在:", name, statSync(out).size + "B"); continue; }
    if (name === "geosite-category-ads-all") { /* 广告库，随便小一点也接受 */ }
    if (NO_DL) throw new Error("缺少规则 " + name + " 且指定了 --no-download");
    const url = `https://raw.githubusercontent.com/SagerNet/${repo}/rule-set/${name}.srs`;
    log("下载规则", url);
    execFileSync("curl", ["-fsSL", "--retry", "3", "--max-time", "120", "-o", out, url], { stdio: "inherit" });
    const head = readFileSync(out).slice(0, 3).toString("latin1");
    if (head !== "SRS") throw new Error(name + ".srs 魔数不对: " + head);
  }
}

/* ---------- 2. 文件名/权限整理 ---------- */
function normalize() {
  const needX = ["customize.sh", "uninstall.sh", "service.sh", "post-fs-data.sh", "action.sh", "bin/sing-box"];
  for (const f of needX) {
    const p = join(MOD, f);
    if (existsSync(p)) execFileSync("chmod", ["0755", p]);
  }
  for (const f of ["scripts"]) {
    const d = join(MOD, f);
    if (existsSync(d)) {
      execFileSync("sh", ["-c", `chmod 0755 ${JSON.stringify(d)}/*.sh 2>/dev/null || true`]);
    }
  }
  // updateJson 留空则删掉，避免管理器去拉空地址
  const mp = join(MOD, "module.prop");
  let txt = readFileSync(mp, "utf8");
  txt = txt.split("\n").filter((l) => !/^updateJson=\s*$/.test(l)).join("\n");
  writeFileSync(mp, txt.endsWith("\n") ? txt : txt + "\n");
}

/* ---------- 3. 语法自检 ---------- */
function selfCheck() {
  // Rust 控制面（CI 先编译再打包；本地构建需要先 cargo build）
  if (!existsSync(join(MOD, "bin/sbctl"))) {
    log("警告: module/bin/sbctl 不存在（本地构建请先跑 tools/build-rust.sh）");
  }
  const mustHave = [
    "module.prop", "customize.sh", "service.sh", "post-fs-data.sh", "action.sh", "uninstall.sh",
    "bin/sing-box", "scripts/common.sh", "scripts/routing.sh", "scripts/start.sh", "scripts/stop.sh",
    "scripts/status.sh", "scripts/restart.sh", "scripts/probe.sh", "scripts/test.sh", "scripts/update-rules.sh", "scripts/on.sh", "scripts/off.sh", "scripts/ipdiag.sh", "scripts/appdiag.sh", "scripts/setapps.sh", "scripts/proxytest.sh", "scripts/apply-rules.sh", "scripts/patch-config-force.sh",
    "webroot/index.html", "webroot/app.js", "webroot/gen.js", "webroot/style.css",
    "config/settings.json", "rules/geosite-cn.srs", "rules/geoip-cn.srs"
  ];
  if (existsSync(join(MOD, "bin/sbctl"))) mustHave.push("bin/sbctl");
if (existsSync(join(MOD, "bin/sbproxy"))) mustHave.push("bin/sbproxy");   // 自研内核（实验）   // CI 编译产物
  const missing = mustHave.filter((f) => !existsSync(join(MOD, f)));
  if (missing.length) throw new Error("缺少文件: " + missing.join(", "));
  // shell 语法
  for (const f of ["customize.sh", "service.sh", "post-fs-data.sh", "action.sh", "uninstall.sh"]) {
    execFileSync("sh", ["-n", join(MOD, f)]);
  }
  for (const f of ["common.sh", "routing.sh", "start.sh", "stop.sh", "status.sh", "restart.sh", "probe.sh", "test.sh", "update-rules.sh", "on.sh", "off.sh", "ipdiag.sh", "appdiag.sh", "setapps.sh", "proxytest.sh", "apply-rules.sh", "patch-config-force.sh"]) {
    execFileSync("sh", ["-n", join(MOD, "scripts", f)]);
  }
  // json 语法
  JSON.parse(readFileSync(join(MOD, "config/settings.json"), "utf8"));
  // module.prop 基本字段
  const prop = readFileSync(join(MOD, "module.prop"), "utf8");
  for (const k of ["id=", "name=", "version=", "versionCode=", "author=", "description="]) {
    if (!prop.includes(k)) throw new Error("module.prop 缺少 " + k);
  }
  const id = /^id=(.*)$/m.exec(prop)[1].trim();
  if (!/^[a-zA-Z][a-zA-Z0-9._-]+$/.test(id)) throw new Error("module.prop id 非法: " + id);
  log("自检通过，id =", id);
  return id;
}

/* ---------- 4. 打包 ---------- */
function pack(id, opts = {}) {
  const lite = !!opts.lite;
  const prop = readFileSync(join(MOD, "module.prop"), "utf8");
  const ver = /^version=(.*)$/m.exec(prop)[1].trim();
  mkdirSync(DIST, { recursive: true });
  const out = join(DIST, `${id}-${ver}${lite ? "-lite" : ""}.zip`);
  if (existsSync(out)) rmSync(out);
  const r = makeZip(MOD, out, {
    skip: (p) =>
      p.startsWith("bin/sing-box-arm") ||
      p.endsWith(".DS_Store") ||
      p.startsWith("bin/dl.bin") ||
      (lite && p === "bin/sing-box")          // 精简包：不带 26MB 二进制，安装时复用/下载
  });
  const entries = verifyZip(out);
  log(`打包完成${lite ? "（精简）" : ""}: ${out}  文件数=${r.count}  体积=${(r.size / 1048576).toFixed(2)}MB`);
  const big = entries.filter((e) => e.usize > 1_000_000);
  for (const b of big) log("  大文件:", b.name, (b.usize / 1048576).toFixed(1) + "MB");
  return out;
}

ensureBinary();
ensureRules();
ensureCn6();

/** 国内 IPv6 段 → sing-box source rule-set（geoip-cn.srs 只有 IPv4，缺 v6 是硬伤） */
function ensureCn6() {
  const out = join(MOD, "rules/cn6.json");
  if (existsSync(out) && statSync(out).size > 5000) {
    log("cn6 规则已存在:", (statSync(out).size / 1024).toFixed(1) + "KB");
    return;
  }
  const url = "https://raw.githubusercontent.com/gaoyifan/china-operator-ip/ip-lists/china6.txt";
  log("下载国内 IPv6 段:", url);
  const txt = execFileSync("curl", ["-sfL", "--max-time", "40", url], {
    encoding: "utf8", maxBuffer: 8 << 20,
  });
  const cidrs = [...new Set(txt.split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#")))].sort();
  if (!cidrs.length) throw new Error("china6.txt 为空");
  writeFileSync(out, JSON.stringify({ version: 1, rules: [{ ip_cidr: cidrs }] }) + "\n");
  log("cn6 规则生成:", cidrs.length, "条");
}
normalize();
const id = selfCheck();
const only = process.argv.includes("--lite-only") ? "lite"
          : process.argv.includes("--full-only") ? "full" : "both";
const made = [];
if (only !== "lite") made.push(pack(id));
if (only !== "full") made.push(pack(id, { lite: true }));
writeFileSync(join(DIST, "LATEST.txt"), made[made.length - 1].split("/").pop() + "\n");
for (const z of made) log("产物:", z.split("/").pop(), (statSync(z).size / 1048576).toFixed(2) + "MB");
log("OK");
