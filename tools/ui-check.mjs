// UI 一致性静态检查：HTML/CSS/JS 三方不打架
import fs from "node:fs";
const html = fs.readFileSync("module/webroot/index.html", "utf8");
const css = fs.readFileSync("module/webroot/style.css", "utf8");
const app = fs.readFileSync("module/webroot/app.js", "utf8");
let bad = 0;
const fail = (m) => { console.log("FAIL " + m); bad++; };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasClass = (c) => new RegExp("\\." + esc(c) + "[\\s,{:.]").test(css);

// 1) HTML class 必须有样式
const classes = new Set();
[...html.matchAll(/class="([^"]+)"/g)].forEach((m) => m[1].split(/\s+/).forEach((c) => c && classes.add(c)));
const noStyle = [...classes].filter((c) => !hasClass(c));
if (noStyle.length) fail("HTML 里的 class 没样式: " + noStyle.join(", "));
else console.log("OK   HTML class 全部有样式 (" + classes.size + " 个)");

// 2) JS 引用的 id 必须在 HTML
const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const jsIds = [...new Set([...app.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))];
const missId = jsIds.filter((i) => !ids.has(i));
if (missId.length) fail("JS 引用了不存在的 id: " + missId.join(", "));
else console.log("OK   JS 引用的 " + jsIds.length + " 个 id 都存在");

// 3) JS 动态渲染的 class 必须有样式
for (const c of ["approw", "appsel", "list-row"]) if (!hasClass(c)) fail("JS 渲染的 class 缺样式: ." + c);
if (!bad) console.log("OK   JS 动态渲染的 class 都有样式");

// 4) 资源版本号必须一致（防 WebView 缓存旧脚本）
const pageVer = (/window\.SB_PAGE_VER = "([^"]+)"/.exec(html) || [])[1];
const assetVer = (/var ASSET_VER = "([^"]+)"/.exec(app) || [])[1];
const qs = [...html.matchAll(/(?:src|href)="([a-z.]+)\?v=([^"]+)"/g)].map((m) => m[2]);
if (!pageVer || !assetVer) fail("缺少版本号（SB_PAGE_VER / ASSET_VER）");
else if (pageVer !== assetVer) fail(`页面版本 ${pageVer} != 脚本版本 ${assetVer}`);
else if (qs.some((v) => v !== pageVer)) fail("静态资源 ?v= 与页面版本不一致: " + qs.join(","));
else console.log("OK   页面/脚本/资源版本一致 (" + pageVer + ")");

// 5) 危险 CSS（降级即可，不报错，只提示）
const risky = ["backdrop-filter", "position: sticky"].filter((k) => css.includes(k));
if (risky.length) console.log("INFO 依赖较新 CSS（不支持时自动降级）: " + risky.join(", "));

process.exit(bad ? 1 : 0);
