// 本地校验：用真实 sing-box 二进制 check 生成的配置（仅开发用，不进模块）
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
require('../module/webroot/gen.js');
const G = globalThis.SBGen;

const sample = G.normalize({
  node: { type: 'vless', server: '1.2.3.4', server_port: 443, uuid: '11111111-2222-3333-4444-555555555555',
          flow: 'xtls-rprx-vision', sni: 'www.microsoft.com', reality: true,
          reality_public_key: 'jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0', reality_short_id: 'ab', utls: true, fingerprint: 'chrome' }
});
const bin = process.argv[2] || './.work/sing-box-1.14.9-linux-amd64/sing-box';
const variants = [];
for (const mode of ['auto', 'tproxy', 'tun']) {
  const s = JSON.parse(JSON.stringify(sample)); s.engine.mode = mode;
  variants.push(['engine=' + mode, G.buildConfig(s)]);
}
// 各协议
for (const t of ['vmess', 'ss', 'trojan', 'hysteria2', 'tuic']) {
  const s = JSON.parse(JSON.stringify(sample)); s.node.type = t; s.node.reality = false; s.node.method='aes-128-gcm'; s.node.password='testpass123'; s.node.uuid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  variants.push(['proto=' + t, G.buildConfig(s)]);
}
// ws / grpc
for (const tr of ['ws', 'grpc']) {
  const s = JSON.parse(JSON.stringify(sample)); s.node.transport = tr; s.node.ws_host = 'a.example.com';
  variants.push(['transport=' + tr, G.buildConfig(s)]);
}
let bad = 0;
for (const [name, cfg] of variants) {
  const f = path.join(__dirname, '../.work/cfg-' + name.replace(/[^a-z0-9]/gi, '_') + '.json');
  cfg.route.rule_set.forEach(r => { r.path = path.join(__dirname, '../module/rules', path.basename(r.path)); });
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
  try {
    execFileSync(bin, ['check', '-c', f], { stdio: 'pipe' });
    console.log('OK   ' + name);
  } catch (e) {
    bad++;
    console.log('FAIL ' + name + '\n' + (e.stderr ? e.stderr.toString().slice(0, 800) : e.message));
  }
}
process.exit(bad ? 1 : 0);
