// 校验 dist/ 下的 zip：结构完整 + 必须文件齐全
import { readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyZip } from "./zip.mjs";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const zips = readdirSync(DIST).filter((f) => f.endsWith(".zip"));
if (!zips.length) { console.error("dist/ 里没有 zip"); process.exit(1); }

const MUST = [
  "module.prop", "customize.sh", "service.sh", "post-fs-data.sh", "action.sh", "uninstall.sh",
  "bin/sing-box", "scripts/common.sh", "scripts/routing.sh", "scripts/start.sh",
  "webroot/index.html", "webroot/app.js", "webroot/gen.js", "webroot/link.js",
  "config/settings.json", "rules/geosite-cn.srs", "rules/geoip-cn.srs"
];

let bad = 0;
for (const z of zips) {
  const p = join(DIST, z);
  try {
    const entries = verifyZip(p);
    const names = entries.map((e) => e.name);
    const missing = MUST.filter((m) => !names.includes(m));
    if (missing.length) throw new Error("缺少: " + missing.join(", "));
    const bin = entries.find((e) => e.name === "bin/sing-box");
    if (!bin || bin.usize < 5_000_000) throw new Error("bin/sing-box 体积异常");
    console.log(`${z}  OK  ${entries.length} 个条目  ${(statSync(p).size / 1048576).toFixed(2)}MB`);
  } catch (e) {
    bad++;
    console.error(`${z}  FAIL  ${e.message}`);
  }
}
process.exit(bad ? 1 : 0);
