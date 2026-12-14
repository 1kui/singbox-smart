# shell → Rust 分阶段迁移计划（控制面收敛到 sbctl）

> 仓库：`1kui/singbox-smart`
> **基线 A**：`main @ 2fe7310`（2026-12-14 13:50）—— 本文开工时的状态
> **基线 B**：`main @ cb95453`（2026-12-14 14:10，`feat(sbctl): genconfig…`，implementer 提交）—— 本文定稿时的状态，**P1 主体已落地**
> 目标设备：联想 Y700 三代（TB321FU / SM8650 / SukiSU Nova v3）｜数据面 `sing-box 1.14.9`
> 本文只做计划，不含代码改动（唯一写入物就是本文件）。所有行数/失败数/命令输出均为**本次实测**，记录见附录 B。

---

## 0. 基线事实（先对齐数字，再谈迁移）

### 0.1 代码体量（`wc -l` 实测，非估算）

| 层 | 文件数 | 行数（基线 A） | 行数（基线 B） | 说明 |
|---|---|---|---|---|
| 控制面 shell（`module/scripts/*.sh`） | 19 | **863** | 863 | 任务背景写"约 1500 行"，实测 863 |
| 模块根 shell（`module/*.sh`） | 5 | **202** | 202 | `customize.sh` 116 · `service.sh` 35 · `action.sh` 21 · `post-fs-data.sh` 15 · `uninstall.sh` 15 |
| 控制面 shell 合计 | 24 | **1065** | 1065 | |
| WebUI JS（`module/webroot/*.js`） | 3 | **1183** | 1183 | `app.js` 618 · `gen.js` **411**（任务背景写 388，已增长）· `link.js` 154 |
| Rust（`rust/src/main.rs`） | 1 | **1020** | **1934** | 基线 B 新增 `genconfig` 段（+926 行） |
| 测试/构建 JS（`tools/*.mjs`,`*.js`） | 11 → 12 | 1000 | **1380** | 基线 B 新增 `tools/gen-parity.mjs`（380 行） |
| 测试 shell（`tools/test-all.sh`,`tools/sim/*`） | 5 | 298 | 298 | 桩：`iptables`/`ip`/`sing-box`/`setsid` |

### 0.2 测试基线（容器内实跑，两次）

| 套件 | 命令 | 基线 A | 基线 B（今日定稿时） |
|---|---|---|---|
| 配置变体（6 协议 × 引擎 × 传输层） | `node tools/validate.js` | 10/10 OK | 10/10 OK |
| 边界配置 | `node tools/edge-cases.mjs` | 10/10 OK | 10/10 OK |
| UI 三方一致性 | `node tools/ui-check.mjs` | 4 OK + 1 INFO | 4 OK + 1 INFO |
| WebUI 真跑（假 DOM + 假 ksu 桥） | `node tools/webui-test.mjs` | PASS=36 FAIL=0 | PASS=36 FAIL=0 |
| **JS↔Rust 配置等价性** | `node tools/gen-parity.mjs` | 不存在 | **无法运行（无 sbctl 二进制）** |
| 模块脚本沙箱 | `bash tools/test-all.sh` | **PASS=25 FAIL=24** | **PASS=25 FAIL=24** |

**沙箱套件 49 条断言里 24 条失败**（`bash tools/test-all.sh 2>&1 | tail -45` 可复现），两类根因：

1. `bin/sbctl` 是 CI 产物且已 `.gitignore`，干净检出里不存在 → 所有薄壳脚本（`start.sh`/`stop.sh`/`off.sh`/`apply.sh`…）直接 `ERR: 缺少 bin/sbctl`；
2. 断言文本仍指向**迁移前的 shell 实现**（"配置由旧版本生成"、"请改用 TUN 模式"、"supervisor 托管"、`scripts/supervisor.sh` 等），Rust 版本根本不产出这些字符串。

**新增（基线 B）最关键的一条**：`genconfig` 已经写出来了，但**从未编译过**——本机无 `cargo`（`MEMORY.md §3`），仓库无 `rust/target/`，`module/bin/sbctl` 只存在于 CI。`tools/gen-parity.mjs` 因此**一次都没跑过**。这决定了两件事：
- 本文所有涉及 sbctl 的验收断言都标注 **【CI】**；
- P0（造 x86 测试产物）不是"优化项"，是**一切验收的前提**。

### 0.3 已经确认的"两套实现各写一份"事实

| 事实 | 证据 | 影响 |
|---|---|---|
| `gen.js` 与 `sbctl genenv` 都在写 `runtime.env`，且**默认值不一致** | `gen.js:391` `"STACK=" + (s.engine.stack \|\| "gvisor")` vs `main.rs:322` `unwrap_or("system")` | `settings.json` 少一个 `engine.stack` 字段时，TUN 栈是 gvisor/system 的随机结果（**基线 B 仍未修**） |
| `build_runtime_env` **吃的是原始 settings，不是 normalize 后的** | `main.rs:282-337` 直读 `s["routing"]["app_proxy"]`；`gen.js:382-401` 先 `normalize` 再输出 | 两种写法产出的 `APP_PROXY`/`APP_DIRECT` 不同（去重、`exclude_uids` 并入、非正值过滤全都不一样）→ `routing.sh:41-53` 的 `list_uids` 结果不同 |
| `build_runtime_env` 的端口用 `as_u64()` | `main.rs:315-317`；`gen.js:387-389` 用已 `parseInt` 的 `n.engine.tproxy_port` | `settings.json` 里写成字符串 `"17900"` 时 Rust 静默退回 `17890`（**gen-parity 只比 config.json，测不到这条**） |
| `app_proxy` 不去重是**双方一致的既定行为**（不是 bug） | `gen.js:106-107` 只过滤不去重；`main.rs` normalize 内有注释"app_proxy 不去重（gen.js 也只过滤，不去重），保持一致" | 若要修必须**两侧同改 + 同步 `gen-parity` 期望**，否则等价性门禁立刻红 |
| `genver` 闸门只在 JS 里 | `app.js:211-226` 读 `DATA/genver` 比对 `GENVER=3`；Rust 全仓无 `genver` | 生成器搬到 Rust 而闸门留在 JS → "配置过期"没人负责重建 |
| WebUI 页面 origin 是 `https://mui.kernelsu.org` | `notes/singbox-smart-module.md:§4`（实读 `WebViewInterface.kt`），`allowFileAccess=false` | **P3 的"本地 HTTP API"会被混合内容拦掉**，详见 §3-P3 |

---

## 1. 全量清单表（逐个文件 `wc -l`，不是估算）

### 表 1-A：`module/scripts/*.sh`（19 个，863 行）

| # | 文件 | 行数 | 现职责 | 迁移目标 | 阶段 | 优先级 |
|---|---|---|---|---|---|---|
| 1 | `routing.sh` | **232** | 全部 iptables/策略路由：`fw_up/fw_down`、`iprule_up/down/purge`、`has_tproxy`、`tun_node_ok`、`ipv6_up/down`、`fw_cleanup_all` | `sbctl rules-up` / `rules-down` / `rules-sync`（含 `--dry-run`） | P2 | 高 |
| 2 | `common.sh` | **207** | 路径常量、`PATH` 兜底、`log/logi`、`dl_file`、`sb_pid`（四层存活判定）、`sb_port_open`、`sup_pid`、`ensure_netwatch/ensure_supervisor`、`take_lock`、`rotate_log` | 拆解：`log`→`Logger`（已有）、`dl_file`→`update-rules` 自带下载链、存活判定→已在 Rust（`find_pid`/`port_listening`）、`take_lock`→已有；`netwatch/supervisor` 已被 `daemon` 取代 → 删 | P2 | 高 |
| 3 | `appdiag.sh` | **69** | 按应用分流排障：名单、config 里有无 `tproxy-force`、`iptables -S` 的 uid 规则、核心/规则状态、日志计数、按 uid 找进程 | `sbctl diag apps [uid]` | P2 | 中 |
| 4 | `ipdiag.sh` | **66** | 策略路由能力体检：三种 `ip rule add` 写法、两种 `ip route add` 写法、TPROXY/owner 支持、清理复原 | `sbctl diag route`（并入 `doctor --deep`） | P2 | 中 |
| 5 | `diag.sh` | **57** | 通用环境体检（内核/设备/tun/工具链/netfilter/路由/DNS/残留进程） | `sbctl doctor --deep` | P3 | 低 |
| 6 | `proxytest.sh` | **52** | 端到端节点连通性：clash API `/version`、`/proxies/proxy/delay`、直连对照、出站统计 | `sbctl proxytest [host]`（Rust 用 `TcpStream` 手写 HTTP GET 到 `127.0.0.1`） | P3 | 中 |
| 7 | `patch-config-force.sh` | **50** | `awk` 往已有 `config.json` 里塞 `tproxy-force` 入站 + 路由规则（WebUI 不可用时的救济） | **废弃**：`genconfig` 全量重建 + `fix-dns` 已覆盖 | P1 | 高（先删） |
| 8 | `update-rules.sh` | **22** | 下载 `geosite-cn.srs`/`geoip-cn.srs`，校验 `SRS` 魔数 + >1000B | `sbctl update-rules` | P2 | 中 |
| 9 | `test.sh` | **19** | 配置 `check` + clash API 延迟探测 → 单行结论 | `sbctl test [host]` | P3 | 中 |
| 10 | `on.sh` | **16** | 置 `enabled=1` + 幂等拉起 `daemon` + `sbctl start` | `sbctl on` | P2 | 高 |
| 11 | `probe.sh` | **14** | 探测 `tproxy`/`tun` 能力，输出 `recommend=`（KV） | `sbctl probe`（KV 字段名不变） | P2 | 中 |
| 12 | `off.sh` | **9** | 置 `enabled=0` + `sbctl stop` | `sbctl off` | P2 | 高 |
| 13 | `apply.sh` | **8** | 薄壳：`exec sbctl apply <settings> <config>` | 保留到 P3；P4 删（WebUI 改 `sbctl rpc`） | P4 | 低 |
| 14 | `apply-rules.sh` | **7** | 薄壳：`exec sbctl apply-rules` | 同上 | P4 | 低 |
| 15 | `setapps.sh` | **7** | 薄壳：`exec sbctl setapps` | 同上 | P4 | 低 |
| 16 | `start.sh` | **7** | 薄壳：`exec sbctl start` | 同上 | P4 | 低 |
| 17 | `stop.sh` | **7** | 薄壳：`exec sbctl stop`（`uninstall.sh:9` 也调它） | 同上（卸载路径特殊，见 R14） | P4 | 低 |
| 18 | `status.sh` | **7** | 薄壳：`exec sbctl status`（`app.js:349` 唯一状态来源） | 同上 | P4 | 低 |
| 19 | `restart.sh` | **7** | 薄壳：`exec sbctl restart` | 同上 | P4 | 低 |

### 表 1-B：模块根 shell（5 个，202 行）

| 文件 | 行数 | 现职责 | 迁移目标 | 阶段 | 说明 |
|---|---|---|---|---|---|
| `customize.sh` | **116** | 安装：架构判定、二进制补齐/在线下载兜底、规则复制、**不覆盖**已有 `settings.json`、权限、热安装、`sbctl` 自检 | **保留 shell** | — | 安装器必须最小依赖；只需与 zip 执行位门禁对齐 |
| `service.sh` | **35** | 开机钩子：等 `sys.boot_completed`、读 `runtime.env` 的 `AUTOSTART`、置 `enabled`、拉起 `sbctl daemon` | **保留 shell**（init 血统不可替代） | — | 只把"读 runtime.env"改成 `sbctl boot-check` |
| `action.sh` | **21** | 模块卡片「执行」按钮：用 `common.sh` 的 `sb_running` 判断后调 `stop.sh`/`start.sh` | `exec sbctl toggle`（3~5 行） | P2 | 依赖 `common.sh` → 删它之前必须先改这里 |
| `post-fs-data.sh` | **15** | 建目录、补 `/dev/net/tun` 软链、清残留锁 | **保留 shell** | — | 早期阻塞阶段，越简单越好 |
| `uninstall.sh` | **15** | 停服务、拆 iptables/ip rule、恢复 IPv6、杀进程 | **保留 shell** | — | 卸载时二进制可能已半删，纯 shell 更安全（R14） |

### 表 1-C：WebUI 与 Rust

| 文件 | 行数 | 现职责 | 迁移目标 | 阶段 |
|---|---|---|---|---|
| `webroot/gen.js` | **411** | `settings.json → config.json` 生成器 + `buildRuntimeEnv`，被浏览器与 4 个 node 工具共用 | → `sbctl genconfig`（**已完成**）；文件 P4 删 | P1 实现 ✅ / P4 删 |
| `webroot/app.js` | **618** | WebUI 逻辑：表单、`ksu.exec` 桥、`refreshStatus` KV 解析、`ensureFreshConfig` 闸门、保存/应用 | 保留（只做 DOM），通路改 `sbctl rpc` | P3/P4 |
| `webroot/link.js` | **154** | 6 协议分享链解析（vless/vmess/ss/trojan/hy2/tuic） | → `sbctl link-import <url>`；P4 删 | P4 |
| `rust/src/main.rs` | **1020 → 1934** | 既有 12 个子命令 + 新增 `genconfig`（`build_config`/`normalize_settings`/`gen_defaults`/`manual_rules`/`dns_server`，等价 gen.js） | 扩到 §2 的完整命令面 | P1 ✅ / P2–P4 |

**要搬走的逻辑**：863 + 202（除 3 个保留的 166 行）+ 411 + 154 ≈ **1464 行**；搬完后 shell 只剩 `customize/service/post-fs-data/uninstall`（181 行）+ `routing.sh`（P2 后无调用方，下版本删）。

**`gen.js` 的下游消费者（P4 必须一起处理，逐个点名）**：`tools/validate.js:5`、`tools/edge-cases.mjs:7`、`tools/runtime-test.mjs:14`、`tools/test-links.mjs:9`、`tools/sim/setup.sh:15`、`tools/webui-test.mjs:119`、`tools/gen-parity.mjs:201`、`tools/verify-dist.mjs:14`、`tools/build.mjs:104`、`module/webroot/index.html:227`、`module/webroot/app.js:3`。

---

## 2. 目标命令面（契约先行）

> **契约以已实现的代码为准，不以本文提案为准。**
> 原因：`tools/gen-parity.mjs:347` 已经在调 `sbctl genconfig <settings> <out> --no-check`（**位置参数**），改签名要连带改工具，收益为零。本文原提案的 `--settings/--out` 形式**已废弃**。

### 2.1 子命令总表

| 命令 | 输入 | 输出（stdout） | 退出码 | 副作用 | 状态 |
|---|---|---|---|---|---|
| `status` | 无 | KV（见 2.2） | 0（**停止时也必须 0**） | 无 | 已有 |
| `doctor` | 无 | 人类可读；`env K=V` 逐行 | 0 | 无 | 已有（P3 扩 `--deep/--json`） |
| `genenv` | 无（读 `DATA/settings.json`） | `KEY=VALUE`（须与 `gen.js:382-401` 同语义） | 0/1 | 无 | 已有，**语义待修（R7）** |
| `genconfig` | `<settings.json> [out.json] [--no-check]` | `OK: 已生成 <路径>（sing-box check 通过）` / `WARN: 找不到 sing-box…` | 0 成功／1 任意失败 | 写 `out.json`（先写 `.tmp` → check → rename；失败**丢弃 tmp、原文件不动**） | **已实现 ✅** |
| `check` | `[config.json]`（缺省 `DATA/config.json`） | 失败时 `ERR: sing-box check 未通过` | 0/1 | 只读 | 已有 ✅（支持显式路径） |
| `apply` | `<settings.json> <config.json>`（双文件） | 末行以 `OK: 已应用` 开头 | 0/1 | 写 settings/config/runtime.env/enabled + 停→起 | 已有（P1 待加单文件入口） |
| `apply-rules` | 无 | `OK: 规则已刷新` / `当前是 TUN 模式：…` | 0/1 | 只重刷 iptables | 已有 |
| `rules-up` / `rules-down` / `rules-sync` | `--engine tun\|tproxy --tproxy-port N --force-port N --app-proxy 1,2 --app-direct 3 --block-quic 0\|1 [--dry-run]` | `--dry-run` 时**只打印将执行的 `iptables`/`ip` 命令行**（每行一条，顺序即执行顺序） | 0/1 | 改内核状态 | **P2 新增** |
| `setapps` | `proxy\|direct <uid\|包名...> [--clear]` | `OK: app_proxy = [...]` | 0/1 | 改 settings+runtime.env+热刷 | 已有 |
| `fix-dns` | 无 | `OK: DNS 规则已修正…` | 0/1 | 改 config.json（check 失败自动回滚） | 已有 |
| `daemon` | 无 | 常驻，无输出 | — | 常驻守护 | 已有 |
| `on` / `off` / `toggle` | 无 | `OK: …` | 0/1 | `enabled` + 起/停 + 幂等拉 daemon | **P2 新增** |
| `probe` | 无 | KV：`tproxy=0\|1`、`tun=0\|1`、`recommend=tun\|tproxy`、`kernel=`、`iptables=` | 0 | 探测后**必须复原** | **P2 新增** |
| `update-rules` | `[--mirror <url>]` | `OK: 规则已更新` / `ERR: n/2 成功` | 0/1 | 写 `rules/*.srs` | **P2 新增** |
| `test [host]` | 可选域名 | 单行 `配置 OK · 节点延迟 88 ms` | 0/1 | 只读 | **P3 新增** |
| `proxytest [host]` | 可选域名 | 多行报告 | 0/1 | 只读 | **P3 新增** |
| `diag apps\|route [uid]` | 子模式 | 多行报告 | 0 | 只读 | **P2 新增** |
| `rpc` | stdin 一个 JSON `{"cmd":"status","args":{…}}` | stdout **单行 JSON** `{"ok":true,"data":{…}}` / `{"ok":false,"err":"…"}` | 0（业务失败也用 `ok` 表达） | 视子命令 | **P3 新增** |
| `serve [--port 17893]` | — | 绑 `127.0.0.1` HTTP+JSON（**仅调试，不作 WebUI 通路**） | — | 常驻 | **P3 新增（可选）** |
| `ensure` | 无 | `OK: 配置已是最新` / `OK: 已重建配置` | 0 | 取代 `app.js:211 ensureFreshConfig` 的 genver 闸门 | **P4 新增** |
| `link-import` | `<url>` 或 stdin | 单行 JSON（字段同 `settings.json` 的 `node`） | 0/1 | 无 | **P4 新增** |
| `version` | 无 | `sbctl <ver>` | 0 | 无 | 已有 |

**环境变量（已实现，写进契约）**

| 变量 | 作用 | 证据 |
|---|---|---|
| `SBCTL_SINGBOX` | 覆盖 sing-box 二进制位置（CI/脚本用） | `main.rs:1487-1493` |
| `SBCTL` / `SINGBOX` | `tools/gen-parity.mjs` 侧指定被测/校验二进制 | `gen-parity.mjs:22-23` |

**统一约定（所有命令）**

- 成功路径**最后一行**必须以 `OK:` 开头；失败以 `ERR: ` 开头且退出码非 0 —— `app.js:310,335` 只认 `out.indexOf("OK:") >= 0`。
- 未知 `--flag` 必须报错并给 `用法:`（已实现风格：`parse_genconfig_args` 返回 `Err("未知参数: …")`），不许静默忽略。
- 每条命令都必须"无参数可跑"或给用法提示；`panic="abort"`（`Cargo.toml:15`）会静默 134，等于白屏。
- 只读命令（`status/doctor/probe/genenv/genconfig/test/proxytest/link-import/check`）**不得获取锁**。
- `genconfig`/`genenv`/`link-import`/`rules-*` **不得依赖 `/data/adb` 存在**：给显式路径参数（`genconfig` 已满足；`genenv` 目前**只读 `DATA/settings.json`，尚不能指定路径 → P1 缺口**）。

### 2.2 `status` 的 KV 契约（**硬约束，不得变更**）

消费方：`module/webroot/app.js:348-384`。它的解析器只有 4 行：

```js
// app.js:358-362（原文）
var st = {};
(r.out || "").split("\n").forEach(function (ln) {
  var i = ln.indexOf("=");
  if (i > 0) st[ln.slice(0, i)] = ln.slice(i + 1);
});
```

由此推出**必须满足的 6 条**：

| # | 规则 | 违反后果 | 证据 |
|---|---|---|---|
| K1 | 每行 `KEY=VALUE`，**按第一个 `=` 切**；`VALUE` 允许再含 `=` | 值被截断 | 解析器 `indexOf("=")` |
| K2 | `KEY` 不能含空格、不能为空（`i > 0`） | 该行被丢弃 | 同上 |
| K3 | 键名固定集合：`kernel` `version` `running` `pid` `mem` `uptime` `engine` `port` `node` `err` `note`；**只许新增，不许删改** | UI 字段空白 | `app.js:363-381` 逐个取用 |
| K4 | `running` 只能是 `1` 或 `0`；`^running=` 在整份输出里**恰好出现 1 次** | 状态判断错乱；沙箱断言 `grep -c '^running=' == 1` 失败 | `app.js:363` `st.running === "1"`；`tools/sim/run.sh:73` |
| K5 | `port` 的值必须含字面量 `open` 或 `closed`（`tun/open`、`17890/closed` 都行） | "· 监听中/未监听" 恒为未监听 | `app.js:372` `/open/.test(st.port)` |
| K6 | 停止时也必须 **exit 0 且 stdout 非空**；`err`/`note` 只许**单行**（建议 ≤160 字符） | UI 显示"状态未知"、整页空白 | `app.js:350-356`；`app.js:381` |

`main.rs:340-406` 现状核对：`kernel/version/running/pid/mem/uptime/engine/port/node/err` 齐全，`running=` 只出现一次，`port` 形如 `tun/open`、`17890/closed` —— **K1–K6 全部满足**。搬迁时不要"顺手美化"。

> 附带缺口：停止态 `version=` 为空（`main.rs:347-361` 只有当 `version.txt` 存在或核心可执行时才填），UI 显示 `-`。建议 `apply` 落 `version.txt`，或停止态读一次 `bin/sing-box version`。

### 2.3 其他 KV 契约

| 命令 | 格式 | 消费方 |
|---|---|---|
| `probe` | `tproxy=0\|1`、`tun=0\|1`、`recommend=tun\|tproxy`、`kernel=<单行>`、`iptables=<单行>` | `app.js:244-251`（只解析 `^recommend=(.*)$`） |
| `check` | 成功无输出；失败 `ERR: …` | `fix-dns` 内部、`test.sh` |
| `doctor` | 人类可读 + `env K=V` 逐行 | 人；P3 转 `rpc` |

### 2.4 锁与副作用矩阵（防 R3 复发）

| 命令 | 取 `sbproxy.lock` | 取 `apply.lock` | 允许停/起核心 |
|---|---|---|---|
| `start` / `stop` / `restart` | ✅ | ❌ | ✅ |
| `apply` | ✅（内部经 start/stop） | ✅（全程持有） | ✅ |
| `genconfig` / `genenv` | ❌ | ❌ | ❌（只写文件） |
| `rules-up` / `rules-down` / `apply-rules` | ❌ | ❌ | ❌ |
| `status` / `doctor` / `probe` / `check` / `test` / `rpc`（只读子命令） | ❌ | ❌ | ❌ |
| `daemon` | ❌（只读锁做退让，`main.rs:878-900`） | 只读 | ✅（经 start/stop） |

**单写者原则**：`config.json`、`runtime.env`、`genver` 在任一发布版本里**只允许一个写者**。P1 完成后写者必须是 sbctl；`gen.js` 只作回滚用（`SB_GEN=js`），CI 加静态断言禁止 JS 侧再写 `runtime.env`（G9）。

---

## 3. 四个阶段（每阶段可独立发布、独立回滚）

### P0（前置，CI 改造，不动产品行为）—— **最高优先，后验一切的前提**

**目标**：让"x86 上能跑 sbctl"成为可能。不做这个，下面每条断言都只能上真机（迭代慢 5–10 倍，R5）。

| 编号 | 验收断言（命令 → 期望输出） |
|---|---|
| **P0-1【CI】** | `cd rust && cargo build --release && ./target/release/sbctl version` → `sbctl 0.1.0`（host target 产物**仅测试用，不进 zip**） |
| **P0-2【CI】** | `./sbctl genconfig module/config/settings.json /tmp/c.json --no-check && node -e 'JSON.parse(require("fs").readFileSync("/tmp/c.json","utf8"));console.log("JSON-OK")'` → `JSON-OK`（证明不依赖 `/data/adb`） |
| **P0-3【CI】** | `cargo build --release --target aarch64-linux-android` 成功且 `file rust/target/aarch64-linux-android/release/sbctl \| grep -o aarch64` → `aarch64`（**1934 行新代码从未交叉编译过，这是第一个要过的坎**） |
| **P0-4【本机】** | 陈旧断言清账：`grep -c -e "supervisor.sh" -e "配置由旧版本生成" -e "请改用 TUN 模式" tools/sim/run.sh` → `0`（改成 Rust 语义或标 `SKIP(已废弃)`） |
| **P0-5【本机/CI】** | `bash tools/test-all.sh 2>&1 \| tail -1` → `===== 全部通过 =====`（基线 25/49 → 全绿，作为后续"没回归"的比较基准） |

> P0-3 若失败（编译器/依赖/`unwrap` 之类），P1 视为**未完成**，不得进入 P2。当前 `Cargo.toml` 只有 `serde_json = "1"`，无 build script，风险主要在 926 行新代码的编译正确性。

---

### P1 —— 配置生成搬进 Rust（`gen.js` → `sbctl genconfig`）

**现状（基线 B）**：`genconfig` 主体 + `tools/gen-parity.mjs` **已由 implementer 落地**（`cb95453`）。本节 = **独立复核清单 + 剩余缺口**，不是从零开始。

**已实现（复核要点）**

| 项 | 实现位置 | 复核方法 |
|---|---|---|
| `normalize_settings`（DEFAULTS 深合并、`js_int` 端口兜底、`exclude_uids`→`app_direct` 去重、`app_proxy` 只过滤不去重） | `main.rs` normalize 段 | 读代码 + P1-1/P1-2 用例 |
| `build_config`（DNS 三段分层、`tproxy-force` 入站、route 顺序、`clash_api`/`cache_file`） | `main.rs` `build_config` | `gen-parity` 语义 diff + P1-5 |
| 失败不落盘（`.tmp` → `check` → `rename`） | `main.rs:1524-1585` | P1-9 |
| `SBCTL_SINGBOX` 覆盖 + `check` 支持显式路径 | `main.rs:1487-1493`、`1612-1622` | P0-2 |
| 等价性工具（6 必需 + 6 附加，含脏数据用例） | `tools/gen-parity.mjs` | P1-1/P1-2 |

**剩余缺口（必须补，否则 P1 不能算完）**

| # | 缺口 | 证据 | 修法 |
|---|---|---|---|
| G-a | `build_runtime_env` 的 `STACK` 默认仍是 `system`（`gen.js` 是 `gvisor`） | `main.rs:322` vs `gen.js:391` | 改默认值 + 补 P1-7 断言 |
| G-b | `build_runtime_env` 吃原始 settings（未 normalize），端口用 `as_u64()` | `main.rs:282-337` | 改为 `build_runtime_env(&normalize_settings(&raw))`，端口走 `js_int` |
| G-c | `genconfig` 不写 `runtime.env` / `genver` | 全仓无 `genver` | `genconfig` 增 `--write-env`（或 `apply` 统一写），`GENVER` 3→4 |
| G-d | `apply` 仍只收双文件，无单文件入口 | `main.rs` `"apply" =>` 要求 `rest.len() < 2` 报错 | 加 `apply <settings.json>`（内部调 `genconfig`） |
| G-e | `genenv` 不能指定 settings 路径（只读 `DATA/`），CI 无法直接测 | `main.rs:1899` 起 | 加可选位置参数 |
| G-f | CI 未接 `gen-parity`；`test-all.sh` 也没调它 | `tools/test-all.sh` 无该行 | P0-5 之后把 G4 接进 `build.yml` |
| G-g | `gen-parity` 没有"变异自检"（工具本身失效时会静默全绿） | `gen-parity.mjs` 无 `--mutate` | 加 `--mutate=<path>`：故意改一个字段必须报差异 |

**验收断言（14 条）**

| 编号 | 命令 | 期望输出 | 当前状态 |
|---|---|---|---|
| **P1-1【CI】** | `SBCTL=rust/target/release/sbctl node tools/gen-parity.mjs` | `结果：6/6 组通过`，exit 0 | 未跑过（无产物） |
| **P1-2【CI】** | `SBCTL=rust/target/release/sbctl node tools/gen-parity.mjs --all` | `结果：12/12 组通过` | 未跑过 |
| **P1-3【CI】** | `SBCTL=… node tools/gen-parity.mjs --mutate=dns.final` | `MUTATION-DETECTED`，exit 0（**反证门禁没瞎**） | **工具缺该功能** |
| **P1-4【CI】** | `./sbctl genconfig .work/s.json .work/c1.json --no-check && ./sbctl genconfig .work/s.json .work/c2.json --no-check && diff .work/c1.json .work/c2.json && echo IDEMPOTENT` | `IDEMPOTENT`（无时间戳/随机量） | 待跑 |
| **P1-5【CI】** | 45 例矩阵（3 引擎 × 3 协议 × 5 名单组合）：`SBCTL=… node tools/gen-parity.mjs --matrix` | `结果：45/45 组通过` | 工具目前只有 12 例 → **需扩** |
| **P1-6【CI】** | `for f in .work/gen-parity/*.sbctl.json; do $SINGBOX check -c "$f" \|\| echo "FAIL $f"; done; echo DONE` | 只有 `DONE` | 未跑 |
| **P1-7【CI】** | 最小 settings 的 runtime.env 等价（`genenv` 加路径参数前，用 `cp .work/min.json $DATA/settings.json` 代替）：<br>`echo '{"node":{"type":"ss","server":"1.2.3.4","server_port":8388,"method":"aes-128-gcm","password":"pw"}}' > .work/min.json`<br>`./sbctl genenv .work/min.json > .work/rt-rust.txt`<br>`node -e 'require("./module/webroot/gen.js");process.stdout.write(globalThis.SBGen.buildRuntimeEnv(JSON.parse(require("fs").readFileSync(".work/min.json"))))' > .work/rt-js.txt`<br>`diff .work/rt-rust.txt .work/rt-js.txt && echo RT-SAME` | `RT-SAME` | **必红**（G-a：`STACK=system` vs `gvisor`） |
| **P1-8【CI】** | 脏类型端口：`echo '{"engine":{"tproxy_port":"17900","force_port":"17997"},"node":{"type":"trojan","server":"192.0.2.10","server_port":"443","password":"x"}}' > .work/dirty.json && ./sbctl genenv .work/dirty.json > .work/rt2-rust.txt && node -e 'require("./module/webroot/gen.js");process.stdout.write(globalThis.SBGen.buildRuntimeEnv(JSON.parse(require("fs").readFileSync(".work/dirty.json"))))' > .work/rt2-js.txt && diff .work/rt2-rust.txt .work/rt2-js.txt && grep -q '^TPROXY_PORT=17900$' .work/rt2-rust.txt && echo RT-SAME` | `RT-SAME` | **必红**（G-b：`as_u64()` 对字符串返回 None → 退回 17890） |
| **P1-9【CI】** | 失败不落盘：`cp .work/c1.json .work/keep.json && SBCTL_SINGBOX=/bin/false ./sbctl genconfig .work/s.json .work/keep.json; echo exit=$?; cmp .work/c1.json .work/keep.json && echo UNTOUCHED` | `exit=1` + `UNTOUCHED` | 已实现，待跑 |
| **P1-10【CI】** | 空 settings / 未知协议：`echo '{}' > .work/e.json; ./sbctl genconfig .work/e.json .work/e.out.json --no-check; echo "exit=$?"` → `exit=0`；`echo '{"node":{"type":"anytls"}}' > .work/bad.json; ./sbctl genconfig .work/bad.json .work/b.out.json --no-check; echo "exit=$?"` → `ERR: 生成配置失败: 未知协议: anytls` + `exit=1` | 同左 | 已实现（`main.rs:800`），待跑 |
| **P1-11【CI】** | genver：`./sbctl genconfig .work/s.json .work/c.json --write-env && cat $DATA/genver` | `4`（`GENVER` 从 `app.js:12` 迁到 Rust 常量） | **未实现（G-c）** |
| **P1-12【CI】** | 状态 KV 不回归：`./sbctl status \| node tools/kv-check.mjs` | `KV-OK keys=running,pid,engine,port,kernel,version`，exit 0 | **工具待建**（P3-3 同一份实现，见下） |
| **P1-13【本机】** | 现有三套件不回归：`node tools/validate.js && node tools/edge-cases.mjs && node tools/runtime-test.mjs` | 10/10、10/10、12/12，exit 0 | ✅ 今日实测通过 |
| **P1-14【本机】** | 单写者：`grep -rln "runtime.env" module/webroot/*.js \| wc -l` | `0`（P1 发布时 JS 侧只剩 `SB_GEN=js` 回滚分支，不参与默认路径） | 待改 |

**退出条件**：P1-1～P1-14 全绿 + 真机一次「WebUI 保存 → 启动 → 状态监听中」+ `fix-dns` 仍能救回 fakeip 分层。
**回滚**：`SB_GEN=js`（`app.js` 读它决定走 `SBGen.buildConfig` 还是 `sbctl genconfig`）；`gen.js` 至少保留一个发布版本；`genver` 回退到 3 会让旧 config 被判"需要重建"（安全方向）。

---

### P2 —— 规则生成搬进 Rust（`routing.sh` → `sbctl rules-*`）

**范围**：`routing.sh:1-232` 全部 + `common.sh` 的存活/探测部分 + `probe.sh`/`on.sh`/`off.sh`/`update-rules.sh`/`appdiag.sh`/`ipdiag.sh`/`action.sh`。

**关键设计点：`--dry-run` 只打印命令，不执行。** 于是"生成逻辑是否正确"变成纯文本对比：不需要 root、不需要 iptables 桩、CI 与真机都能跑。

**已固化的 golden（附录 A）**：TPROXY、`app_proxy=[10123,10124]`、`app_direct=[10145]`、`block_quic=1` 下，`routing.sh fw_up` 的**最终状态命令序列 40 行**（连跑两次 `diff` 为空，实测）；`iprule_up` 命令序列 **11 行**。

**验收断言（12 条）**

| 编号 | 命令 | 期望输出 |
|---|---|---|
| **P2-1【CI】** | `./sbctl rules-up --engine tproxy --tproxy-port 17890 --force-port 17995 --app-proxy 10123,10124 --app-direct 10145 --block-quic 1 --dry-run > .work/new.log && grep -v -e ' -D ' -e ' -F ' -e ' -X ' .work/new.log > .work/new-final.log && diff docs/plan/golden/fw-up-tproxy.log .work/new-final.log && echo RULES-SAME` | `RULES-SAME`（40 行逐行一致） |
| **P2-2【CI】** | `./sbctl rules-up … --block-quic 0 --dry-run \| grep -c SBX_QUIC` | `0` |
| **P2-3【CI】** | `./sbctl rules-up … --app-proxy 10123,10124 --dry-run \| grep -c -- '--on-port 17995'` | `2`（tcp+udp 各一） |
| **P2-4【CI】** | `./sbctl rules-up … --app-proxy '' --app-direct '' --dry-run \| grep -c -- '--on-port 17995'` | `0`（名单空 → 不下 force 规则） |
| **P2-5【CI】** | `./sbctl rules-down --dry-run \| grep -e ' -D ' -e ' -F ' -e ' -X ' \| grep -c 'SBX_PRE\|SBX_OUT\|SBX_QUIC'` | `≥6`（三条链都有拆除，对齐 `routing.sh:202-217`） |
| **P2-6【CI】** | `./sbctl rules-up … --dry-run > .work/a.log && ./sbctl rules-up … --dry-run > .work/b.log && diff .work/a.log .work/b.log && echo DETERMINISTIC` | `DETERMINISTIC`（**UID 必须按数值排序**，不能随 JSON 顺序） |
| **P2-7【本机/CI】** | `bash tools/sim/setup.sh /tmp/box >/dev/null && bash tools/sim/run.sh /tmp/box 2>&1 \| tail -1` | `PASS=<n> FAIL=0`，`n ≥ 49`（P0-4 修好的 49 条全绿） |
| **P2-8【本机】** | 语义断言（今日 sim 同款，全部保留）：`-t mangle -I PREROUTING -j SBX_PRE`、`--set-xmark 0x1000000/0x1000000`、`--tproxy-mark 0x1000000/0x1000000`、`fwmark 0x1000000/0x1000000 table 10001 pref 15900`、`local 0.0.0.0/0 dev lo table 10001` | 每条命中 ≥1 |
| **P2-9【CI】** | `./sbctl probe` | 含 `tproxy=0\|1` 与 `recommend=tun\|tproxy`（字段名与 `app.js:247` 一致） |
| **P2-10【真机】** | `./sbctl on && ./sbctl status \| grep '^running=' && ./sbctl off && ./sbctl status \| grep '^running='; echo exit=$?` | `running=1` → `running=0`，`exit=0` |
| **P2-11【真机】** | `./sbctl update-rules && ls /data/adb/singbox-smart/rules/*.srs \| wc -l`；坏源：`./sbctl update-rules --mirror file:///dev/null; echo exit=$?` | `OK: 规则已更新` + `2`；然后 `ERR: 0/2 成功` + `exit=1` |
| **P2-12【CI】** | 双实现并存：`SBCTL_RULES=0 ./sbctl rules-up …` | 走 legacy 分支，输出含 `legacy`，`service.log` 里出现 `routing.sh` |

**退出条件**：P2-1～P2-12 全绿 + 真机 TPROXY 下 Google 走代理、国内直连、`iptables -t mangle -S` 与迁移前逐条一致。
**回滚**：`SBCTL_RULES=0` 走 legacy；`routing.sh` **本阶段不删**（留到 P4 之后一个版本）；`sbctl 0.3.0`。

---

### P3 —— WebUI 通路：`ksu.exec` 直调多脚本 → `sbctl rpc`（JSON over exec）

> **先纠正任务原文的一个技术判断**：计划里"WebUI 改本地 HTTP API"直做**大概率不可行**。
> 依据：`notes/singbox-smart-module.md:§4`（实读 `WebViewInterface.kt`）—— webroot 页面 origin 是 **`https://mui.kernelsu.org`**，`allowFileAccess=false`。
> 从 https 页面 `fetch("http://127.0.0.1:PORT")` 属**混合内容**，Chromium/WebView 默认**直接阻断**（active mixed content），Nova 没给页面开关。
> 因此 P3 拆两条轨，主线不依赖 WebView 配置：

- **P3-A（主线，零风险）**：`sbctl rpc` —— 仍是 `ksu.exec` 一条命令，但只调**一个**进程、传一份 JSON、回一份 JSON。收益：WebUI 不再知道 19 个脚本的存在；"保存并应用"从"3 段 heredoc + 1 个脚本"简化为一次 rpc。
- **P3-B（可选，仅调试）**：`sbctl serve --port 17893` 绑 `127.0.0.1`，给 `adb shell curl`/桌面浏览器/未来原生前端用；**只有真机探测为 `mixed_content=ok` 时**才允许 WebUI 走它。

**验收断言（10 条）**

| 编号 | 命令 | 期望输出 |
|---|---|---|
| **P3-0【真机】** | 打开 `index.html?probe=1`，页面把结果写 `DATA/probe-result.txt`；`adb shell su -c 'cat /data/adb/singbox-smart/probe-result.txt'` | `mixed_content=blocked`（预期 → P3-A）或 `mixed_content=ok`（可走 P3-B）；**两种都算通过，但必须落盘留证** |
| **P3-1【CI】** | `echo '{"cmd":"status"}' \| ./sbctl rpc \| node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.exit(typeof o.running!=="number"?1:(console.log("RPC-OK"),0)})'` | `RPC-OK`（**单行** JSON，含 `running`/`engine`/`port`） |
| **P3-2【CI】** | `echo '{"cmd":"nope"}' \| ./sbctl rpc; echo "exit=$?"` | `{"ok":false,"err":"未知命令: nope"}` + `exit=0`（业务失败不炸桥） |
| **P3-3【CI】** | 状态解析单一实现：`./sbctl status \| node tools/kv-check.mjs` | `KV-OK keys=running,pid,engine,port,kernel,version`，exit 0 |
| **P3-4【本机】** | `grep -c 'indexOf("=")' module/webroot/kv.js` 与 `grep -c 'st\[ln.slice(0, i)\]' module/webroot/kv.js` | 各 `1`（解析器只此一份；`app.js` 改 `SBKV.parse(r.out)`；`tools/kv-check.mjs` 用 `vm` 载入同一文件） |
| **P3-5【本机】** | `node tools/webui-test.mjs` | `PASS≥36 FAIL=0`（假 ksu 桥从"匹配脚本名"改成"匹配 `sbctl rpc` + 回 JSON"，断言语义不变） |
| **P3-6【本机】** | `node tools/ui-check.mjs` | `OK   页面/脚本/资源版本一致 (<ver>)`（新增 `kv.js` 必须同时进 `index.html` 的 `?v=` 与 `ASSET_VER`，否则 WebView 缓存旧脚本——R10） |
| **P3-7【本机】** | webui-test 注入 `{code:1,out:"",err:"bridge 不可用"}` | `#state` 文本 === `状态未知`（不抛异常、不白屏，对齐 `app.js:350-356`） |
| **P3-8【本机】** | webui-test 注入 `{code:1,out:"",err:"timeout"}` | `#hint` 含 `读取状态失败` |
| **P3-9【CI】** | `./sbctl serve --port 17893 &` 后 `curl -s --max-time 3 http://127.0.0.1:17893/status \| head -c 40` | 前缀 `{"ok":true,"data":{"running":`（P3-B 可用性） |
| **P3-10【CI】** | 只读不抢锁：`./sbctl apply … &` 期间 `./sbctl status; echo exit=$?` | `exit=0`（不排队等 `apply.lock`） |

**退出条件**：WebUI 所有按钮只经 `sbctl rpc`；`grep -c 'scripts/[a-z-]*\.sh' module/webroot/app.js` → `0`。
**回滚**：`app.js` 保留 `USE_RPC=false` 分支（老的 `exec("sh …/status.sh")`）一个版本。

---

### P4 —— 去 JS 依赖（`gen.js`/`link.js` 下架，WebUI 只剩 DOM）

**范围**：删 `gen.js`(411)、`link.js`(154)、7 个薄壳脚本(50 行)、`patch-config-force.sh`(50)；`ensureFreshConfig` → `sbctl ensure`；`apply(false)` 的"只写文件"路径 → `sbctl genconfig`；11 个 `gen.js` 消费者（§1 表 1-C 下方清单）逐个改。

**验收断言（10 条）**

| 编号 | 命令 | 期望输出 |
|---|---|---|
| **P4-1【本机】** | `test -f module/webroot/gen.js; echo "gen.js exit=$?"; test -f module/webroot/link.js; echo "link.js exit=$?"` | 都是 `exit=1` |
| **P4-2【本机】** | `grep -rc "SBGen\|SBLink" module/webroot/ \| grep -v ':0' \| wc -l` | `0` |
| **P4-3【本机】** | `grep -c 'scripts/[a-z-]*\.sh' module/webroot/app.js` | `0` |
| **P4-4【真机】** | 无 WebUI 冷启动：`rm -f /data/adb/singbox-smart/{config.json,genver,runtime.env} && cp .work/min.json /data/adb/singbox-smart/settings.json && ./sbctl apply /data/adb/singbox-smart/settings.json && ./sbctl status \| grep '^running='` | 末行 `OK: 已应用…` + `running=1` |
| **P4-5【CI】** | 闸门搬家：`echo 0 > $DATA/genver && ./sbctl ensure && cat $DATA/genver` | `OK: 已重建配置` + `4` |
| **P4-6【本机】** | `./sbctl link-import 'vless://11111111-2222-3333-4444-555555555555@203.0.113.9:8443?security=reality&pbk=hS4j28E11gcPRh90K3I7-fgr0pbBKuthh8oIaSmS2SA&sid=ab12&type=tcp'` | 单行 JSON，`type=vless`、`reality=true`；`node tools/test-links.mjs` → `8/8 OK` |
| **P4-7【本机】** | `node -e 'import("./tools/zip.mjs").then(m=>{const fs=require("fs");const f=fs.readdirSync("dist").find(n=>n.endsWith(".zip"));const n=m.verifyZip("dist/"+f).map(x=>x.name);console.log(n.filter(x=>/gen\.js$\|link\.js$/.test(x)).length)})' --input-type=module` | `0` |
| **P4-8【本机】** | `grep -c 'webroot/gen.js' tools/verify-dist.mjs` | `0`（MUST 列表已更新，否则 CI 误报"缺 gen.js"） |
| **P4-9【本机/CI】** | `bash tools/test-all.sh 2>&1 \| tail -1` | `===== 全部通过 =====` |
| **P4-10【本机】** | `grep -rc "module/webroot/gen.js" tools/*.mjs tools/*.js tools/sim/*.sh \| grep -v ':0' \| wc -l` | `0`（`validate.js`/`edge-cases.mjs`/`runtime-test.mjs`/`test-links.mjs`/`sim/setup.sh`/`gen-parity.mjs` 全部改为从 `sbctl genconfig` 或 golden 取配置） |

**退出条件**：`module/webroot/` 只剩 `index.html`/`app.js`/`kv.js`/`style.css`；`module/scripts/` 只剩 `routing.sh`（已无调用方，下版本删）。
**回滚**：P4 是唯一"删文件"阶段 → 发布前打 tag `v1.1.0-pre-p4`；回滚 = 重装上一版 zip（`settings.json` 在 DATA 侧不受影响，`genver` 会让配置自动重建）。

---

### 3.5 验收条数汇总

| 阶段 | 断言条数 | 本机可跑 | 需 CI（x86/aarch64 产物） | 需真机 | 今日已能过 |
|---|---|---|---|---|---|
| P0 前置 | **5** | 2 | 3 | 0 | 2（P0-4/P0-5 待修） |
| P1 配置生成 | **14** | 2 | 11 | 1 | 1（P1-13） |
| P2 规则生成 | **12** | 4 | 6 | 2 | 0 |
| P3 通路 | **10** | 4 | 4 | 1（P3-0 兼具决策） | 0 |
| P4 去 JS | **10** | 7 | 2 | 1 | 0 |
| **合计** | **51 条断言** | 19 | 26 | 5 | 3 |

> P1 的 11 条里，**P1-7、P1-8、P1-11 目前必红**（对应缺口 G-a/G-b/G-c），P1-3/P1-5 需要扩工具，P1-1/P1-2 只要编译通过就有较大概率直接绿（实现时已按 `gen.js` 逐条对齐，且脏数据用例覆盖得不错）。

---

## 4. 回归与回滚策略

### 4.1 每阶段怎么单独发布

| 阶段 | 版本 | 发布物 | 并存开关 | 观察期 |
|---|---|---|---|---|
| P0 | 不发版（CI only） | — | — | — |
| P1 | `v1.1.0` | `sbctl 0.2.0` + 保留 `gen.js` | `SB_GEN=js` | 1 次真机完整流程 |
| P2 | `v1.2.0` | `sbctl 0.3.0` + 保留 `routing.sh` | `SBCTL_RULES=0` | 2 天（跨一次切网/飞行模式） |
| P3 | `v1.3.0` | `sbctl 0.4.0` + `kv.js` | `USE_RPC=false` | 真机全按钮点一遍 |
| P4 | `v1.4.0` | `sbctl 0.5.0`，删 `gen.js`/`link.js`/薄壳 | 无（靠 tag 回退） | 1 周 |

**发布纪律**：每阶段只合一个 PR，PR 正文贴出本文该阶段的**全部断言输出**（不是"我测了"）；阶段之间不夹带重构（`MEMORY.md §5.4`）。

### 4.2 回滚矩阵

| 故障 | 回滚动作（一个命令） | 数据风险 |
|---|---|---|
| 新 `genconfig` 生成的配置起不来 | `SB_GEN=js` + `sbctl fix-dns` | 无（`settings.json` 未动） |
| `rules-up` 装错导致断网 | `sbctl rules-down`；或 `SBCTL_RULES=0 sbctl restart`；兜底 `sh scripts/routing.sh; fw_down` | 无 |
| `rpc` 桥坏导致白屏 | `USE_RPC=false` | 无 |
| P4 出问题 | 重装 `v1.3.0` zip；`genver` 不一致 → 自动重建配置 | 无（`customize.sh:68-73` 不覆盖用户 settings） |
| 装完二进制不可执行 | `customize.sh:90-94` 兜底 `chmod 0755`；CI G1/G2 | 无 |
| 编译不过（P0-3 红） | 回退 `cb95453` 之后不发版；`gen.js` 路径照旧可用 | 无 |

### 4.3 CI 门禁（`build.yml` 增补）

| # | 门禁 | 实现 | 失败含义 | 起始 |
|---|---|---|---|---|
| **G1** | zip 执行位 | 现有 `tools/verify-dist.mjs:26-30`（`bin/` 与 `*.sh` 的 `mode & 0o111`） | 装完 `sbctl` 不可执行（历史事故） | 已有 |
| **G2** | `bin/sbctl` 存在 + aarch64 ELF + 体积合理 | 扩现有 inline 检查：读 entry 前 20 字节，`\x7fELF`、`class==2`、`e_machine==183`、`usize>100_000` | 漏打包 / 架构错 | 已有（扩充） |
| **G3** | 配置校验 | `validate.js` + `edge-cases.mjs` + `runtime-test.mjs` | 生成器回归 | 已有 |
| **G4** | **JS↔Rust 等价性** | `SBCTL=rust/target/release/sbctl node tools/gen-parity.mjs --all`（+ `--matrix`、`--mutate`） | 两套生成器语义漂移 | **P0/P1** |
| **G5** | **规则 golden** | `tools/rules-golden.sh`（P2-1/P2-6，比对附录 A 的 40 行） | iptables 生成漂移 | P2 |
| **G6** | **沙箱套件全绿** | `tools/test-all.sh` 末行必须 `全部通过` | 基线 25/49，先修绿再谈迁移 | **P0** |
| **G7** | 测试用 host 产物 | `cargo build --release`（host），仅给 G4/G5/G6 用，**不进 zip** | 任何 Rust 行为都无法验证 | **P0** |
| **G8** | 离线 check | 打包后在无网环境 `sing-box check -c`（`rule_set` 全 `type:local`） | 配置引用了远程资源 | P1 |
| **G9** | 单写者 | `grep -rln "runtime.env" module/webroot/*.js \| wc -l` → `0` | 两套实现又同时写同一文件 | P1 |
| **G10** | 版本漂移 | `tools/ui-check.mjs`（`ASSET_VER`==`SB_PAGE_VER`==所有 `?v=`）+ `module.prop` 版本==dist 文件名 | WebView 缓存旧 JS | 已有 |
| **G11** | 无真实凭据 | 全仓 `grep -rnE '([0-9]{1,3}\.){3}[0-9]{1,3}'` 只允许文档保留段（`192.0.2.*`/`203.0.113.*`/`198.51.100.*`/`1.2.3.4`/`127.0.0.1`） | 仓库公开（R15） | 已有习惯，落成门禁 |

---

## 5. 风险清单与缓解

| # | 风险 | 证据 | 影响 | 缓解 | 置信度 |
|---|---|---|---|---|---|
| **R1** | **配置生成只在 JS → 依赖 WebView**，"点了保存但 config.json 没变"，只能靠 `fix-dns` 兜底 | `app.js:211-226` 闸门 + `main.rs` 里 `fix-dns` 兜底命令存在本身即证据 | 用户以为已生效，实际没变 | `genconfig` 已落地（不经 WebView）；`app.js` 写盘后仍回读校验（`app.js:270-278`）；P1-9 保证"失败不落盘" | 9/10 |
| **R2** | zip 不记 Unix 权限 → 二进制装完不可执行 | `tools/zip.mjs:49-50` 手写 mode；`verify-dist.mjs:26-30` 断言；`customize.sh:90-94` 兜底 | 装完即 `ERR: 缺少 bin/sbctl` | 三层保留 + G1/G2 | 10/10 |
| **R3** | `apply` 与 `daemon` 抢启动核心 → 两实例抢端口 | `main.rs:619-629` `apply.lock`；`main.rs:878-900` daemon 退让 | 端口被占、反复重启 | `genconfig` 不许碰核心（§2.4）；P3-10 只读命令不取锁 | 9/10 |
| **R4** | fake IP 只能出站到代理；国内域名必须真实 IP，否则 `a resolve action is required` 全量拒绝 | `gen.js:247-259` 注释；`main.rs` DNS 段；`notes/pitfalls/singbox-fakeip-direct.md` | 全机断网 | `genconfig` 逐字保留 DNS 三段顺序；P1-5 矩阵必须含 tun/tproxy 各自的 AAAA 分支；`fix-dns` 保留 | 10/10 |
| **R5** | 2 核 / 1.1 GB / **无 cargo** → Rust 只能 CI 交叉编译，迭代慢 5–10 倍 | `MEMORY.md §3`；本容器 `cargo` 不存在；`rust/target/` 不存在 | 每轮验证等 CI；本地无法复现 | **P0-1/P0-7 造 host 产物**，逻辑单测/等价性/dry-run 全在 CI 且不依赖真机；阶段粒度按"一次 CI 往返"设计 | 10/10 |
| **R6** | `serde_json` 默认 `BTreeMap` → key 按字母序，与 `gen.js` 插入序不同 | `Cargo.toml:8` 无 `preserve_order` | "逐字节 diff 为空"这条永远失败，或诱人写脆弱文本 diff | **等价性工具已按语义比较**（`gen-parity` 排序后比），这是正确选择；逐字节仅作可选增益（要则开 `preserve_order`） | 9/10 |
| **R7** | `genenv` 与 `gen.js` 的 `runtime.env` **语义不一致**（`STACK` 默认 `system` vs `gvisor`；未 normalize；端口 `as_u64()` 吃不下字符串） | `main.rs:322`、`main.rs:282-337` vs `gen.js:382-401` | 换引擎后 TUN 栈随机；名单与 iptables 不一致；配置端口与实际监听端口不一致 | P1-7/P1-8 作为**必修断言**（当前必红）；`build_runtime_env(&normalize_settings)` | 9/10 |
| **R8** | 沙箱套件已坏（24/49 失败），`webui-test` 用**假** status 输出喂 UI | 实测 `PASS=25 FAIL=24`；`tools/webui-test.mjs:86` 伪造 `running=1\npid=4242…` | 迁移"没有回归"无从判断；KV 契约漂移被假数据掩盖 | P0-4/P0-5 先修绿；P3-3/P3-4 引入 `kv.js` + `kv-check` 单一实现；webui-test 的 status 改真调 `sbctl status` 的快照 | 10/10 |
| **R9** | WebUI origin 是 `https://mui.kernelsu.org` → `fetch("http://127.0.0.1")` 被混合内容阻断 | `notes/singbox-smart-module.md:§4` | 照字面做"本地 HTTP API" = 白做一轮 | P3 拆 A/B 两轨，主线 `rpc` over `ksu.exec`；P3-0 真机探测留证 | 8/10（规则确定，Nova 是否放宽待真机） |
| **R10** | WebView 缓存旧 `app.js` → 保存丢数据 | `app.js:366-368` 自带红字告警；`MEMORY.md §8-D` | 改了表单却存了旧值 | G10（已有）；P3 新增 `kv.js` 必须同步 bump `ASSET_VER`/`SB_PAGE_VER`/`?v=` | 9/10 |
| **R11** | Rust 侧无 schema，老 `settings.json` 缺字段 → 默认值静默错 | `customize.sh:68-73` 明确不覆盖用户 settings；`gen.js:12-71` 是唯一默认值来源 | 升级后行为漂移（如 `block_ads` 变 false 广告回来了） | `gen_defaults()` 已复刻；P1-2（`--all`）+ P1-10（空 settings）覆盖；DEFAULTS 只留 Rust 一份（JS 那份 P4 删） | 8/10 |
| **R12** | 无 `python3`/`zip`/`unzip`/`file`；`/tmp` 是 256 MB tmpfs 常满 | `MEMORY.md §3`；`tools/test-all.sh:6` 已把 `TMPDIR` 指到 `.work/tmp` | 新工具用 `unzip`/`file` 会在本地炸；tmpfs 写满 → curl exit 23 | 新工具一律 node（复用 `tools/zip.mjs` 的 `verifyZip`）；临时文件全进 `.work/`；G2 用 node 读 ELF 头 | 10/10 |
| **R13** | toybox `grep/awk/sed` 兼容性（GNU 扩展会静默出错） | `routing.sh:38`、`appdiag.sh:18` 注释；`notes §6-7` | 状态误判、规则误删 | 迁移方向天然缓解；仍留的 shell 保持现有写法，新断言用 `-e` 多模式而非 `\|` | 9/10 |
| **R14** | 卸载/残留：`uninstall.sh` 同时 source `MODDIR/scripts` 与 `DATA_DIR/scripts`；`common.sh:134-170` 有重复定义 + 引用不存在的 `supervisor.sh`/`netwatch.sh` | `uninstall.sh:6-11`、`common.sh:134-170` | 删 `common.sh` 时卸载路径静默失效 → 规则/IPv6 残留 | `uninstall.sh` 保持**自包含**（不 source `scripts/`），改用 `sbctl stop` + 直调 `iptables`；P2 顺手删重复段 | 9/10 |
| **R15** | 仓库公开，禁止写入真实服务器 IP/密码 | 用户明确要求 | 泄露凭据 | 用例统一用文档保留段（`192.0.2.10`/`203.0.113.*`/`198.51.100.*`）；G11 门禁化（`gen-parity` 用例已按此写） | 10/10 |
| **R16** | 文档漂移：README 写内核 `6.1.124`、任务写 `6.1.172`；"1500 行 shell"实测 1065；`gen.js` 388→411 | `README.md:4` vs `MEMORY.md §6`；§0.1 | 排期/影响面按错数字 | 本文 §0 作为唯一数字基线；README 在 P1 PR 里顺带更正 | 10/10 |
| **R17** | **新代码从未编译**：1934 行 `main.rs` 里 926 行是刚写的，仓库无 `rust/target`，本机无 cargo → `genconfig`/`gen-parity` 一次都没跑过 | `git show --stat cb95453`；`ls rust/target` → 不存在 | 潜在编译错误 / 运行时 panic（`panic="abort"` 会静默 134，UI 表现为白屏） | **P0-1/P0-3 是发布闸门**；P1-1/P1-2 编译后立刻跑；断言里要求的 `OK:`/`ERR:` 输出格式必须在实测后校正 | 10/10 |
| **R18** | **两人并行改同一文件**：`rust/src/main.rs` 由 implementer 正在改，本文可能给出与之冲突的签名/默认值建议 | `cb95453` + 本次 `list_agents` 显示 implementer 仍在跑 | 冲突合并、契约来回改 | 本文§2 明确"**契约以已实现代码为准**"；缺口清单（G-a…G-g）先与 implementer 对齐再动手；一次只一个人改 `main.rs` | 9/10 |

---

## 6. 待真机确认（只给验证动作，不给结论）

1. **混合内容**（决定 P3-A/B）：跑 P3-0，把 `probe-result.txt` 贴进 PR。
2. **Nova 回调稳定性**：`rpc` 上线后连续点 20 次"保存并应用"，`grep -c "rpc" service.log` 应等于 20（`notes` 记的是 v3.0.0 行为）。
3. **TUN 栈默认值**：R7 修好后真机 `grep STACK runtime.env` 应为 `gvisor`；再观察是否回退到 `system` 丢 DNS 劫持。
4. **`ip rule` 写法**（6.1.172）：`ipdiag.sh` 三种写法哪种通过；建议 `sbctl probe` 增加 `iprule=<A|B|C>` 直接给出答案。

---

## 附录 A：已固化的 golden 数据（本次实测）

**生成方法**（干净桩环境里跑**当前 shell 实现**，得到迁移前的"标准答案"）：

```sh
cd /data/dsh/home/y700singbox
BOX=$PWD/.work/goldbox
bash tools/sim/setup.sh "$BOX" >/dev/null          # 造 $BOX/bin/{iptables,ip,sing-box,setsid…} 桩
PATH="$BOX/bin:$PATH" \
SIM_IPT_LOG=$BOX/ipt.log SIM_IP_LOG=$BOX/ip.log SIM_IPT_STATE=$BOX/ipt.state \
sh -c '. "$1/adb/modules/singbox-smart/scripts/routing.sh"; : > "$SIM_IPT_LOG"; fw_up "$(tproxy_port)"' _ "$BOX"
grep -v -e ' -D ' -e ' -F ' -e ' -X ' "$BOX/ipt.log" > .work/golden-final-tproxy.log   # 只留最终状态
wc -l .work/golden-final-tproxy.log     # → 40
```

**`fw_up` 最终状态命令序列（40 行，`app_proxy=[10123,10124]`、`app_direct=[10145]`、`block_quic=1`）**，连跑两次 `diff` 为空（确定性已验证）：

```text
iptables -t mangle -N SBX_PRE
iptables -t mangle -A SBX_PRE -m conntrack --ctdir REPLY -j ACCEPT
iptables -t mangle -A SBX_PRE -d 0.0.0.0/8 -j RETURN
iptables -t mangle -A SBX_PRE -d 10.0.0.0/8 -j RETURN
iptables -t mangle -A SBX_PRE -d 100.64.0.0/10 -j RETURN
iptables -t mangle -A SBX_PRE -d 127.0.0.0/8 -j RETURN
iptables -t mangle -A SBX_PRE -d 169.254.0.0/16 -j RETURN
iptables -t mangle -A SBX_PRE -d 172.16.0.0/12 -j RETURN
iptables -t mangle -A SBX_PRE -d 192.168.0.0/16 -j RETURN
iptables -t mangle -A SBX_PRE -d 224.0.0.0/4 -j RETURN
iptables -t mangle -A SBX_PRE -d 240.0.0.0/4 -j RETURN
iptables -t mangle -A SBX_PRE -d 255.255.255.255/32 -j RETURN
iptables -t mangle -A SBX_PRE -m mark --mark 0x2000000/0x2000000 -p tcp -j TPROXY --on-port 17995 --tproxy-mark 0x1000000/0x1000000
iptables -t mangle -A SBX_PRE -m mark --mark 0x2000000/0x2000000 -p udp -j TPROXY --on-port 17995 --tproxy-mark 0x1000000/0x1000000
iptables -t mangle -A SBX_PRE -p tcp -j TPROXY --on-port 17890 --tproxy-mark 0x1000000/0x1000000
iptables -t mangle -A SBX_PRE -p udp -j TPROXY --on-port 17890 --tproxy-mark 0x1000000/0x1000000
iptables -t mangle -I PREROUTING -j SBX_PRE
iptables -t mangle -N SBX_OUT
iptables -t mangle -A SBX_OUT -m mark --mark 0x1000000/0x1000000 -j RETURN
iptables -t mangle -A SBX_OUT -o lo -j RETURN
iptables -t mangle -A SBX_OUT -m owner --uid-owner 0 -j RETURN
iptables -t mangle -A SBX_OUT -m owner --uid-owner 10145 -j RETURN
iptables -t mangle -A SBX_OUT -m owner --uid-owner 10123 -j MARK --set-xmark 0x3000000/0x3000000
iptables -t mangle -A SBX_OUT -m owner --uid-owner 10124 -j MARK --set-xmark 0x3000000/0x3000000
iptables -t mangle -A SBX_OUT -d 0.0.0.0/8 -j RETURN
iptables -t mangle -A SBX_OUT -d 10.0.0.0/8 -j RETURN
iptables -t mangle -A SBX_OUT -d 100.64.0.0/10 -j RETURN
iptables -t mangle -A SBX_OUT -d 127.0.0.0/8 -j RETURN
iptables -t mangle -A SBX_OUT -d 169.254.0.0/16 -j RETURN
iptables -t mangle -A SBX_OUT -d 172.16.0.0/12 -j RETURN
iptables -t mangle -A SBX_OUT -d 192.168.0.0/16 -j RETURN
iptables -t mangle -A SBX_OUT -d 224.0.0.0/4 -j RETURN
iptables -t mangle -A SBX_OUT -d 240.0.0.0/4 -j RETURN
iptables -t mangle -A SBX_OUT -d 255.255.255.255/32 -j RETURN
iptables -t mangle -A SBX_OUT -j MARK --set-xmark 0x1000000/0x1000000
iptables -t mangle -I OUTPUT -j SBX_OUT
iptables -A OUTPUT -d 127.0.0.1 -p tcp -m owner --uid-owner 0 --dport 17890 -j REJECT
iptables -N SBX_QUIC
iptables -A SBX_QUIC -p udp -d 198.18.0.0/15 -j REJECT --reject-with icmp-port-unreachable
iptables -I OUTPUT -j SBX_QUIC
```

**`iprule_up` 命令序列（11 行）**：

```text
ip rule del fwmark 0x1000000/0x1000000 table 10001
ip rule del fwmark 0x1000000 table 10001
ip rule del fwmark 0x1000000/0x1000000
ip rule show
ip route flush table 10001
ip rule add fwmark 0x1000000/0x1000000 table 10001 pref 15900
ip route add local 0.0.0.0/0 dev lo table 10001
ip rule show
ip route show table 10001
ip rule show
ip route show table 10001
```

**两条使用注意**

1. **不要拿"全量行数"当断言**：含拆除尝试的全量是 51–53 行，随桩状态浮动；只用过滤后的 40 行。
2. 沙箱里 `iprule_up` 退出码为 **1** 属预期（桩的 `ip rule show` 无输出 → 自检失败），不是 bug。

---

## 附录 B：本次实测环境与命令记录

- 机器：`/data/dsh/home/y700singbox`，`node v24.22.2`，`sing-box 1.14.9`（`.work/sing-box-1.14.9-linux-amd64/sing-box`，go1.26.11 linux/amd64）；**无 `cargo`**（所有 sbctl 断言标【CI】）。
- 第一次（基线 A）已跑：`tools/validate.js` 10/10、`tools/edge-cases.mjs` 10/10、`tools/ui-check.mjs` 4 OK、`tools/webui-test.mjs` PASS=36、`tools/test-all.sh` PASS=25 FAIL=24。
- 第二次（基线 B）已跑：同上，结果不变；新增确认 `rust/target/` 不存在、`tools/gen-parity.mjs` 无法运行（无 sbctl）。
- 探针：`node -e 'require("./module/webroot/gen.js")…'` 验证 `normalize` 对 `app_proxy` 不去重（`[10300,10300]`）、`buildRuntimeEnv` 出 `STACK=gvisor`；golden 生成见附录 A。
- 数字来源：`wc -l`（§0.1）、`git rev-parse --short HEAD`（`2fe7310` → `cb95453`）、`git show --stat cb95453`。
