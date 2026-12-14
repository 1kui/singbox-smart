#!/usr/bin/env node
/* ============================================================================
 * tools/gen-parity.mjs —— 配置生成等价性守门员
 *
 * 干什么：
 *   对同一份 settings.json，分别用
 *     ① module/webroot/gen.js 的 buildConfig()（WebUI 那条路，node:vm 里跑）
 *     ② sbctl genconfig（Rust 那条路）
 *   生成两份 sing-box 配置，做「语义比较」（对象键排序后逐个字段比，数组按顺序比），
 *   并把两份都用 sing-box check 过一遍（rule-set 路径重写到仓库 module/rules/）。
 *
 * 为什么要它：
 *   配置生成从 JS 搬到 Rust 是摆脱 WebView 的关键一步，但两边一旦语义漂移，
 *   真机上表现是「点了保存配置没变 / 国内域名不走直连 / fakeip 全量拒绝」这类
 *   要连手机才能发现的故障。这个脚本把这类回归拦在提交阶段。
 *
 * 用法：
 *   node tools/gen-parity.mjs                      # 6 组必需用例
 *   node tools/gen-parity.mjs --all                # 6 组必需 + 协议/脏数据附加用例
 *   node tools/gen-parity.mjs --dump-settings DIR  # 只把用例写出来，给别的脚本用
 *
 * 环境变量：
 *   SBCTL      sbctl 可执行文件；不指定则依次找 module/bin/sbctl、rust/target/{release,debug}/sbctl
 *   SINGBOX    sing-box 可执行文件；不指定则找 .work/sing-box-1.14.9-linux-amd64/sing-box
 *
 * 注意：本机没有 cargo，x86_64 的 sbctl 只能在 CI（或设备上直接跑 aarch64 版本）拿到；
 *       CI 里跑：cargo build --release（host target）后
 *       SBCTL=rust/target/release/sbctl node tools/gen-parity.mjs
 * ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = '/data/adb/singbox-smart';       // 与 gen.js / main.rs 里的常量一致
const RULES_DIR = path.join(ROOT, 'module/rules'); // 仓库里真实存在的 rule-set 文件

/* ------------------------------------------------------------------ 用例
 * 全部用文档地址 192.0.2.10（TEST-NET-1）与假密码：仓库是公开的，
 * 绝不能出现真实服务器 IP / 密码。
 */
const NODE_TROJAN = {
  type: 'trojan', tag: 'proxy', server: '192.0.2.10', server_port: 443, password: 'fake-pw',
};

/** 6 组必需用例：tun/tproxy × 分流/全局 × 广告开/关 */
export const REQUIRED_CASES = [
  {
    name: '01-tun-split-ads-on',
    why: 'TUN + 分流 + 广告过滤（最常见的默认组合）',
    settings: {
      engine: { mode: 'tun', stack: 'gvisor' },
      node: NODE_TROJAN,
      routing: { mode: 'split', block_ads: true },
    },
  },
  {
    name: '02-tun-global-ads-off',
    why: 'TUN + 全局 + 无广告过滤（clash_mode 走 GlobalProxy、rule_set 少一条）',
    settings: {
      engine: { mode: 'tun' },
      node: NODE_TROJAN,
      routing: { mode: 'global', block_ads: false },
    },
  },
  {
    name: '03-tproxy-split-ads-on',
    why: 'TPROXY + 分流 + 广告过滤（AAAA 必须 reject、多出 tproxy-force 入站）',
    settings: {
      engine: { mode: 'tproxy', tproxy_port: 17890, force_port: 17995 },
      node: NODE_TROJAN,
      routing: { mode: 'split', block_ads: true },
    },
  },
  {
    name: '04-tproxy-global-ads-off',
    why: 'TPROXY + 全局 + 无广告过滤',
    settings: {
      engine: { mode: 'tproxy' },
      node: NODE_TROJAN,
      routing: { mode: 'global', block_ads: false },
    },
  },
  {
    name: '05-tun-split-ads-on-vless-reality-apps',
    why: 'TUN + 分流 + 广告 + VLESS/REALITY/gRPC + 应用名单 + 手动名单 + 额外直连 IP + IPv6',
    settings: {
      engine: { mode: 'tun', stack: 'system' },
      node: {
        type: 'vless', tag: 'proxy', server: '192.0.2.10', server_port: 8443,
        uuid: '11111111-2222-3333-4444-555555555555', flow: 'xtls-rprx-vision',
        sni: 'example.com', reality: true,
        reality_public_key: 'hS4j28E11gcPRh90K3I7-fgr0pbBKuthh8oIaSmS2SA', reality_short_id: 'ab12',
        utls: true, fingerprint: 'firefox', transport: 'grpc', grpc_service: 'grpcsvc',
      },
      routing: {
        mode: 'split', block_ads: true, ipv6: true,
        dns_cn: 'https://223.5.5.5/dns-query',
        app_proxy: [10086, 10087, 10087],
        app_direct: [10000],
        exclude_uids: [10001, 10086],
        exclude_ips: ['198.51.100.0/24', '203.0.113.7'],
        force_proxy: ['example.org', '*.wild.example', '203.0.113.9', '# 注释行', ''],
        force_direct: ['intra.example.net', '198.51.100.9/32'],
        ad_domains: ['ads.example.com', 'tracker.example.net'],
        bypass_domains: ['ascl.top', 'lan'],
      },
    },
  },
  {
    name: '06-tproxy-split-ads-on-vless-ws-insecure',
    why: 'TPROXY + 分流 + 广告 + VLESS/WS + SNI + insecure + 自定义端口/DNS',
    settings: {
      engine: { mode: 'tproxy', tproxy_port: 17899, force_port: 17996, api_port: 17893, log_level: 'debug' },
      node: {
        type: 'vless', tag: 'proxy', server: '192.0.2.10', server_port: 2087,
        uuid: '66666666-7777-8888-9999-000000000000',
        sni: 'ws.example.com', insecure: true, allow_insecure: true,
        utls: false, transport: 'ws', ws_path: '/ray', ws_host: 'ws.example.com',
      },
      routing: { mode: 'split', block_ads: true, dns_cn: '119.29.29.29' },
    },
  },
];

/** 附加用例：协议族、传输层、auto 引擎、脏数据（--all 才跑） */
export const EXTRA_CASES = [
  {
    name: 'x7-dns-doh-domain',
    why: 'dns_cn 填域名形式 DoH（必须自动补 dns-boot 引导解析器，否则核心起不来）',
    settings: {
      engine: { mode: 'tun', stack: 'gvisor' },
      node: NODE_TROJAN,
      routing: { mode: 'split', block_ads: false, dns_cn: 'https://dns.example.cn/dns-query' },
    },
  },
  {
    name: 'x1-ss-2022',
    why: 'shadowsocks 2022（没有 TLS 段，method/password 直出）',
    settings: {
      engine: { mode: 'tun' },
      node: { type: 'ss', tag: 'proxy', server: '192.0.2.10', server_port: 8388,
              method: '2022-blake3-aes-128-gcm', password: 'YWJjZGVmZ2hpamtsbW5vcA==' },
      routing: { mode: 'split' },
    },
  },
  {
    name: 'x2-vmess-ws',
    why: 'vmess + ws（security/alter_id 默认值分支）',
    settings: {
      engine: { mode: 'tproxy' },
      node: { type: 'vmess', tag: 'proxy', server: '192.0.2.10', server_port: 443,
              uuid: '22222222-3333-4444-5555-666666666666', alter_id: 2,
              security: 'aes-128-gcm', transport: 'ws', ws_path: '/vm' },
      routing: { mode: 'split', block_ads: false },
    },
  },
  {
    name: 'x3-hysteria2-obfs',
    why: 'hysteria2 + obfs（强制 TLS、不带 utls）',
    settings: {
      engine: { mode: 'tun' },
      node: { type: 'hysteria2', tag: 'proxy', server: '192.0.2.10', server_port: 443,
              password: 'fake-hy2-pw', sni: 'hy.example.com', obfs: 'salamander',
              obfs_password: 'fake-obfs' },
      routing: { mode: 'split' },
    },
  },
  {
    name: 'x4-tuic',
    why: 'tuic（congestion_control/udp_relay_mode 固定值）',
    settings: {
      engine: { mode: 'tproxy' },
      node: { type: 'tuic', tag: 'proxy', server: '192.0.2.10', server_port: 443,
              uuid: '33333333-4444-5555-6666-777777777777', password: 'fake-tuic-pw' },
      routing: { mode: 'direct' },
    },
  },
  {
    name: 'x5-auto-resolved',
    why: 'engine.mode=auto + resolved=tproxy（resolved 兜底是 tproxy，不是 tun）',
    settings: {
      engine: { mode: 'auto', resolved: 'tproxy' },
      node: NODE_TROJAN,
      routing: { mode: 'split' },
    },
  },
  {
    name: 'x6-dirty-types',
    why: '脏数据：字符串端口、app 名单混入非法值、block_ads="false" 字符串、null 字段',
    settings: {
      engine: { mode: 'tun', tproxy_port: '17900', force_port: '17997', api_port: '0', log_level: '' },
      node: { type: 'trojan', tag: '', server: '192.0.2.10', server_port: '443',
              password: 'fake-pw', sni: null, utls: true },
      routing: {
        mode: 'split', block_ads: 'false',
        app_direct: ['10010', 'x', 0, -1, 10011, '10010'],
        app_proxy: [10011, 10012, 'abc'],
        exclude_ips: ['', '192.0.2.0/24'],
        force_proxy: 'not-an-array',
      },
    },
  },
];

/* ------------------------------------------------------- gen.js（JS 那一路） */
function loadGenJs() {
  const src = fs.readFileSync(path.join(ROOT, 'module/webroot/gen.js'), 'utf8');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  if (!ctx.SBGen || typeof ctx.SBGen.buildConfig !== 'function') {
    throw new Error('module/webroot/gen.js 没导出 SBGen.buildConfig');
  }
  return ctx.SBGen;
}

/* --------------------------------------------------- sbctl（Rust 那一路） */
function findSbctl(explicit) {
  const cands = [
    explicit,
    process.env.SBCTL,
    path.join(ROOT, 'module/bin/sbctl'),
    path.join(ROOT, 'rust/target/release/sbctl'),
    path.join(ROOT, 'rust/target/debug/sbctl'),
  ].filter(Boolean);
  for (const c of cands) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { /* 继续找 */ }
  }
  return null;
}

function findSingbox(explicit) {
  const cands = [
    explicit,
    process.env.SINGBOX,
    path.join(ROOT, '.work/sing-box-1.14.9-linux-amd64/sing-box'),
    path.join(ROOT, 'module/bin/sing-box'),
  ].filter(Boolean);
  for (const c of cands) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { /* 继续找 */ }
  }
  return null;
}

/* -------------------------------------------------------------- 语义比较 */
function diffJson(a, b, at = '$', out = []) {
  const ta = Array.isArray(a) ? 'array' : a === null ? 'null' : typeof a;
  const tb = Array.isArray(b) ? 'array' : b === null ? 'null' : typeof b;
  if (ta !== tb) { out.push(`${at}: 类型不一致（gen.js=${ta} / sbctl=${tb}）`); return out; }
  if (ta === 'array') {
    if (a.length !== b.length) {
      out.push(`${at}: 数组长度不一致（gen.js=${a.length} / sbctl=${b.length}）`);
    }
    for (let i = 0; i < Math.min(a.length, b.length); i++) diffJson(a[i], b[i], `${at}[${i}]`, out);
    return out;
  }
  if (ta === 'object') {
    for (const k of Object.keys(a)) if (!(k in b)) out.push(`${at}.${k}: 只有 gen.js 有（${short(a[k])}）`);
    for (const k of Object.keys(b)) if (!(k in a)) out.push(`${at}.${k}: 只有 sbctl 有（${short(b[k])}）`);
    for (const k of Object.keys(a)) if (k in b) diffJson(a[k], b[k], `${at}.${k}`, out);
    return out;
  }
  if (a !== b) out.push(`${at}: gen.js=${JSON.stringify(a)} / sbctl=${JSON.stringify(b)}`);
  return out;
}
const short = (v) => {
  const s = JSON.stringify(v);
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
};

/* --------------------------------------------------- sing-box check（可选） */
// 真机上 rule-set 在 /data/adb/singbox-smart/rules/；本机/CI 里仓库里那份才是真的，
// 所以校验前把路径重写到 module/rules/，其余内容一字不动。
function checkConfig(singbox, cfgPath) {
  if (!singbox) return { ok: null, msg: '没有 sing-box 可执行文件，跳过' };
  const txt = fs.readFileSync(cfgPath, 'utf8');
  const rewritten = txt.split(`${DATA_DIR}/rules/`).join(`${RULES_DIR}/`);
  const tmp = cfgPath.replace(/\.json$/, '') + '.chk.json';
  fs.writeFileSync(tmp, rewritten);
  const r = spawnSync(singbox, ['check', '-c', tmp], { encoding: 'utf8' });
  fs.unlinkSync(tmp);
  if (r.status === 0) return { ok: true, msg: 'check 通过' };
  return { ok: false, msg: `check 失败：${(r.stderr || '').trim().split('\n').slice(0, 4).join(' | ')}` };
}

/* ------------------------------------------------------------------ 主流程 */
function parseArgs(argv) {
  const opt = { all: false, dumpSettings: null, sbctl: null, singbox: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') opt.all = true;
    else if (a === '--dump-settings') opt.dumpSettings = argv[++i];
    else if (a.startsWith('--sbctl=')) opt.sbctl = a.slice(8);
    else if (a === '--sbctl') opt.sbctl = argv[++i];
    else if (a.startsWith('--singbox=')) opt.singbox = a.slice(10);
    else if (a === '--singbox') opt.singbox = argv[++i];
    else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('* =====')[1] ? '见文件头注释' : ''); process.exit(0); }
    else { console.error(`未知参数: ${a}`); process.exit(2); }
  }
  return opt;
}

function main() {
  const opt = parseArgs(process.argv.slice(2));
  const cases = opt.all ? [...REQUIRED_CASES, ...EXTRA_CASES] : REQUIRED_CASES;

  // 只导出用例（给没有 cargo 的机器用：先 dump 出 settings，再拿它们喂 Rust 侧的单测）
  if (opt.dumpSettings) {
    fs.mkdirSync(opt.dumpSettings, { recursive: true });
    for (const c of cases) {
      fs.writeFileSync(path.join(opt.dumpSettings, `${c.name}.json`), JSON.stringify(c.settings, null, 2) + '\n');
    }
    console.log(`已写出 ${cases.length} 组 settings → ${opt.dumpSettings}`);
    return 0;
  }

  const sbctl = findSbctl(opt.sbctl);
  if (!sbctl) {
    console.error('找不到 sbctl（试过 module/bin/sbctl、rust/target/{release,debug}/sbctl）。');
    console.error('本机没有 cargo 时：SBCTL=<x86_64 的 sbctl> node tools/gen-parity.mjs，或用 --dump-settings 先导出用例。');
    console.error('注意：仓库里的 sbctl 是 aarch64-linux-android 的，只能在设备上跑。');
    return 2;
  }
  const singbox = findSingbox(opt.singbox);
  const gen = loadGenJs();

  const runDir = path.join(ROOT, '.work/gen-parity');
  fs.mkdirSync(runDir, { recursive: true });

  console.log(`sbctl   : ${sbctl}`);
  console.log(`sing-box: ${singbox || '(无，跳过 check)'}`);
  console.log(`用例    : ${cases.length} 组${opt.all ? '（含附加）' : '（必需 6 组）'}\n`);

  let fail = 0;
  for (const c of cases) {
    const settingsPath = path.join(runDir, `${c.name}.settings.json`);
    const rustOut = path.join(runDir, `${c.name}.sbctl.json`);
    fs.writeFileSync(settingsPath, JSON.stringify(c.settings, null, 2) + '\n');

    // gen.js 侧：深拷贝一份再喂进去（gen.js 的 merge 不改原对象，但 normalize 是原地 map）
    const jsCfg = gen.buildConfig(JSON.parse(JSON.stringify(c.settings)));
    const jsOut = path.join(runDir, `${c.name}.genjs.json`);
    fs.writeFileSync(jsOut, JSON.stringify(jsCfg, null, 2) + '\n');

    // sbctl 侧：--no-check 是有意的 —— 校验由本脚本用重写后的路径单独做，
    // 否则 /data/adb/singbox-smart/rules 在开发机上不存在，会误报失败
    const r = spawnSync(sbctl, ['genconfig', settingsPath, rustOut, '--no-check'], { encoding: 'utf8' });
    if (r.status !== 0 || !fs.existsSync(rustOut)) {
      console.log(`✗ ${c.name}  —— sbctl genconfig 失败（exit=${r.status}）`);
      console.log(`  ${(r.stdout || '') + (r.stderr || '')}`.replace(/\n/g, '\n  '));
      fail++;
      continue;
    }

    const rustCfg = JSON.parse(fs.readFileSync(rustOut, 'utf8'));
    const diffs = diffJson(jsCfg, rustCfg);
    const chkJ = checkConfig(singbox, jsOut);
    const chkR = checkConfig(singbox, rustOut);

    if (diffs.length === 0 && chkR.ok !== false) {
      const chkNote = chkR.ok === null ? 'check 跳过' : 'check 通过';
      console.log(`✓ ${c.name}  —— 语义一致（${chkNote}）｜${c.why}`);
      continue;
    }
    fail++;
    console.log(`✗ ${c.name}  —— ${diffs.length ? `${diffs.length} 处不一致` : 'sing-box check 未通过'}｜${c.why}`);
    for (const d of diffs.slice(0, 20)) console.log(`    ${d}`);
    if (diffs.length > 20) console.log(`    ...（共 ${diffs.length} 处，完整配置见 ${runDir}）`);
    if (chkJ.ok === false) console.log(`    gen.js 侧 ${chkJ.msg}`);
    if (chkR.ok === false) console.log(`    sbctl 侧 ${chkR.msg}`);
  }

  console.log(`\n结果：${cases.length - fail}/${cases.length} 组通过${fail ? `，${fail} 组失败` : ''}`);
  return fail ? 1 : 0;
}

// 只有在直接运行时才跑主流程（被 import 时只导出用例）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
