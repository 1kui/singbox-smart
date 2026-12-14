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
  const lite = z.includes("-lite");          // 精简包：不含 sing-box（安装时复用/下载）
  try {
    const entries = verifyZip(p);
    const names = entries.map((e) => e.name);
    const must = lite ? MUST.filter((m) => m !== "bin/sing-box") : MUST;
    const missing = must.filter((m) => !names.includes(m));
    if (missing.length) throw new Error("缺少: " + missing.join(", "));
    // 执行位检查（曾因 zip 不记录权限，装完 sbctl 不可执行 → “缺少 bin/sbctl”）
    const noExec = entries.filter(
      (e) => (/^bin\//.test(e.name) || /\.sh$/.test(e.name)) && (e.mode & 0o111) === 0
    );
    if (noExec.length) throw new Error("以下文件缺少执行位: " + noExec.map((e) => e.name).join(", "));
    if (lite) {
      if (names.includes("bin/sing-box")) throw new Error("精简包不该包含 bin/sing-box");
      if (statSync(p).size > 3_000_000) throw new Error("精简包体积异常（应 < 3MB）");
    } else {
      const bin = entries.find((e) => e.name === "bin/sing-box");
      if (!bin || bin.usize < 5_000_000) throw new Error("bin/sing-box 体积异常");
    }
    console.log(`${z}  OK  ${entries.length} 个条目  ${(statSync(p).size / 1048576).toFixed(2)}MB`);
  } catch (e) {
    bad++;
    console.error(`${z}  FAIL  ${e.message}`);
  }
}
process.exit(bad ? 1 : 0);
