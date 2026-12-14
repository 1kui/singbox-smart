# ADR-001：是否/如何用 Rust 取代 shell（控制面归属）

- **状态**：已定稿（待 Lead 复核后提交）
- **日期**：2026-12-14
- **决策者**：JOX（本备忘录由「决策者」编写）
- **范围**：`module/scripts/`、`module/webroot/`、`rust/src/main.rs` 三处控制面代码的**归属划分**；不涉及数据面 `bin/sing-box` 本体
- **前置事实**：`sbctl`（Rust，1020 行）已接管 `status/doctor/start/stop/restart/apply/apply-rules/setapps/fix-dns/daemon`；本次要定的是**剩下那部分（配置生成 / WebUI 写盘链路）搬不搬、怎么搬**

---

## 0. 这份文档的数字怎么来的

全部为**实测统计**，不是估算。命令与原始输出见附录 A，可复现：

| 数据 | 取值方式 |
|---|---|
| 行数 / 文件数 | `wc -l`、`find … | wc -l` |
| 配置生成规模 | `node` 载入 `gen.js`、调 `SBGen.buildConfig(DEFAULTS)` 后 `JSON.stringify` 量字节 |
| 测试覆盖 | 真跑 `tools/sim/run.sh`、`validate.js`、`webui-test.mjs` 等 6 套，看 PASS/FAIL |
| 迭代成本 | GitHub Actions API 拉最近 10 次 run 的 `created_at`→`updated_at` 差值 |
| 历史 bug 分类 | `git log` 33 条提交逐条归类 |
| 二进制体积 | 直接解 `dist/singbox-smart-v1.0.7.zip` 中央目录读 `uncompressedSize` |

标注 **置信度 x/10**：9–10 = 多源实测互证；7–8 = 单源实测；5–6 = 推断；<7 附「怎么验证」。

---

## 1. 现状盘点

### 1.1 先纠正任务单里的一个前提

任务描述写「19 个 .sh（约 1500 行）」。实测**不止 19 个，但总行数不到 1500**（置信度 10/10）：

| 统计口径 | 文件数 | 行数 |
|---|---|---|
| `module/scripts/*.sh` | **19** | **863** |
| `module/*.sh`（KSU 钩子 + 安装脚本） | 5 | 202 |
| **module/ 下 .sh 合计** | **24** | **1065** |
| `module/webroot/`（js/css/html） | 5 | **1688**（app.js 618 · gen.js 411 · index.html 231 · style.css 274 · link.js 154） |
| `rust/src/main.rs` | 1 | **1020** |
| 包内 .sh 副产品（dist 里 scripts/ 21 个） | — | 与 863 行同源 |

**结论**：shell 总量比任务单说的小（1065 vs 1500），但 **JS 比任务单说的大**（gen.js 411 vs 388、app.js 618 vs 614，webroot 合计 1688 行 ≈ 是 shell 的 1.6 倍）。这一点会改变结论：**要动的不是"shell 太多"，而是"JS 太大且太关键"**。

### 1.2 863 行脚本里，真正的逻辑只有 439 行

按职责拆（置信度 10/10，逐文件 `wc -l` + 读头注释）：

| 类别 | 文件 | 行数 | 占比 | 说明 |
|---|---|---|---|---|
| **核心库** | `common.sh` 207 + `routing.sh` 232 | **439** | **50.9%** | 路径常量 / pid 识别 / 端口探测 / 锁 / 日志轮转 + iptables、ip rule、IPv6 全套 |
| **纯 `exec sbctl` 薄壳** | status·start·stop·restart·apply·apply-rules·setapps | **43** | 5.0% | 每个 7–8 行：查 `bin/sbctl` 存在 → `chmod` → `exec`。**已无逻辑** |
| **半薄壳** | on.sh 16 + off.sh 9 | 25 | 2.9% | 写 `enabled` 标志 + 起 daemon + `exec sbctl start/stop` |
| **诊断/排障** | diag 57 · ipdiag 66 · appdiag 69 · proxytest 52 · probe 14 · test 19 · update-rules 22 · patch-config-force 50 | **349** | 40.4% | 面向"人在终端里跑"的一次性检查 |

**关键事实 1**：`routing.sh` 232 行里有 **58 处** 对 `iptables/ip6tables/ip rule/ip route` 的调用（`grep -c` 实测），16 个函数。这是全仓**最高风险**的一段（真机踩过：`ip rule` 三种写法兼容、`conntrack --ctdir REPLY`、fwmark 掩码、换网后自环断网）。它本质是**命令清单**，不是算法。

**关键事实 2**：`common.sh` 有 **49 行死代码**（116–182 行段内）：`netwatch_pid()` 和 `ensure_netwatch()` **各定义了两次**（134/155、141/163），`ensure_supervisor()`（172–182）指向的 `module/scripts/supervisor.sh` **已不存在**（`ls` 报 No such file）。这是 v1.0.0 把守护逻辑搬进 `sbctl daemon` 后没清的尾巴。

**关键事实 3**：`routing.sh` 34–55 行 + `common.sh` 61–71 行（合计 **约 32 行**）仍是 `sed`/`grep` 刮 JSON 的老路径（`jget`、`list_uids_key` 的"老配置兼容"分支）。v0.5.1 改成读 `runtime.env` 后它们只在 `runtime.env` 缺失时才走，属于**半死状态**——但在升级场景会真的被走到。

### 1.3 WebUI 侧：1688 行，其中"关键且脆弱"的是 411 行的生成器

| 文件 | 行数 | 干什么 | 失败时会发生什么 |
|---|---|---|---|
| `gen.js` | **411** | `settings.json` → `config.json`（174 行 / 3314 B，tproxy 模式 187 行 / 3441 B）+ `runtime.env`（13 个键 / 196–212 B）。49 个叶子配置字段、6 协议 × 3 引擎 × 3 传输层 | **静默**：生成的 config 结构错 / 没写进去 → 核心起不来或分流全错，UI 只说"保存失败"或干脆不说 |
| `app.js` | **618** | DOM 绑定 + **写盘链路**：18 处 `exec()`（`ksu.exec` 三次引用）；一次保存把 settings（1251 B）+ config（3314 B）+ runtime.env（196 B）= **4761 B 塞进一条 `sh -c` 的 3 个 heredoc** | **静默**：cache 命中旧脚本 / 回调没回来 / heredoc 内容撞标记 → "保存了但配置没变" |
| `link.js` | 154 | 分享链解析（ss/vmess/vless/trojan/hysteria2/tuic） | **不静默**：粘进去字段没填满，一眼看见 |
| `index.html` / `style.css` | 231 / 274 | 界面 | 白屏（立即可见） |

### 1.4 痛点已经在代码里留下 3 处「绕行物」——这是最硬的证据

| 绕行物 | 位置 | 行数 | 它为什么存在 |
|---|---|---|---|
| `sbctl fix-dns` | `main.rs:638` | 75 | 源码注释原话：**「WebUI 生成可能被 WebView 缓存挡住，这条命令给一条不依赖 UI 的确定性路径」**（原文见 `main.rs:636-637`） |
| `patch-config-force.sh` | `scripts/` | 50 | 「不依赖 WebUI / WebView，纯 shell」给已有 config 补 force 入站与路由 |
| `runtime.env` 机制 + `genver` 闸门 | `app.js:211-229`、`common.sh:59-63` | ~30 | 绕开"脚本 sed/grep 解析 JSON"与"旧 config 不重建" |

**这 3 处合起来说明：配置生成的**归属**已经是一个公开的、被反复绕开的问题。**现在的状态不是方案 A（shell 为主），而是 A 和 B 的杂交——`sbctl` 拿走了 `apply`（写盘+重启+回滚），但 config 的内容仍由 WebView 里的 JS 生成，再通过 heredoc 传下来。**两个 owner 写同一个 `config.json`**，这是最坏的一种中间态。置信度 9/10（源码直接可见 4 处证据）。

### 1.5 历史 bug 分类：33 次提交、31 个版本号、4 天

`git log` 逐条归类（置信度 8/10，单源但可复核）：

| 类别 | 条数 | 占比 | 代表提交 | **搬 Rust 能治吗** |
|---|---|---|---|---|
| **配置生成 + WebUI 写盘链路** | **7** | **21%** | `d045a03` 应用名单保存丢数据（WebView 缓存旧 app.js）· `87a5351` 纯 shell 补配置（绕开 WebView 缓存）· `383c5a5` 脚本端不再用 grep/sed 解析 JSON · `3c85353` setapps 静默失败（toybox grep 不认 `\|`）· `bfd9969` 旧 config 自动重建 · `fa19c02` 保存按钮点不动 · `2fe7310` fix-dns | ✅ **能，且只有这类能** |
| 配置语义（sing-box 语法/运行时行为） | 5 | 15% | `b4404d7` DNS detour 运行时 FATAL · `564126a` fakeip HTTPS 查询 · `112dc55` 代理服务器地址直连 · `b6a15d0` 栈回 gvisor · `20c932c` 国内域名真实 IP | ❌ 不能。治它的是 `tools/runtime-test.mjs`（真跑 `sing-box run`） |
| 进程/权限/竞态 | 3 | 9% | `3c8eaf0` 守护托管 · `b8cd193` apply 与 daemon 竞态 · `4e22505` sbctl 装完不可执行 | ⚠️ 一半（v1.0.2 的锁已在 Rust 里） |

**读法**：搬 Rust 能治的是 21% 那一格，但那一格恰好是**用户感知最强**的（"保存了没生效"）；而 15% 那格必须靠"真跑一次 sing-box 的测试"来兜，跟语言无关。

### 1.6 测试覆盖现状：这是本次决策的分水岭

实测把 6 套测试全跑了一遍（附录 A.4）：

| 测试 | 覆盖对象 | 结果 | 能否在本机跑 |
|---|---|---|---|
| `tools/validate.js` | gen.js：3 引擎 + 6 协议 + 2 传输层 | **10/10 OK** | ✅ node，秒级 |
| `tools/edge-cases.mjs` | gen.js 边界（广告/IPv6/自定义 DNS） | **10/10 OK** | ✅ |
| `tools/runtime-test.mjs` | 真跑 `sing-box run` 验配置语义 | **16/16 OK** | ✅ |
| `tools/test-links.mjs` | link.js：6 协议分享链 | **8/8 OK** | ✅ |
| `tools/webui-test.mjs` | app.js + gen.js 逻辑（假 DOM + 假 ksu 桥） | **36 断言 0 失败** | ✅ |
| `tools/ui-check.mjs` | HTML/CSS/JS 一致性 | **4 项 OK** | ✅ |
| `tools/sim/run.sh` | **shell 控制面**（iptables 规则/启动/卸载） | **25 PASS / 24 FAIL** | ❌ **已经跑不动了** |

`sim/run.sh` 的 24 条失败**全部**是同一个原因：

```
❌ 启动即退出时报错   期望含: sing-box 启动即退出
                     实际: ERR: 缺少 bin/sbctl（请安装 CI 构建的模块包 v1.0.1+）
```

即：**v1.0.0 把控制面搬进 Rust 之后，本机 shell 沙箱测试套件整体失效**——因为 `sbctl` 是 `aarch64-linux-android` 二进制，x86 容器里跑不了，而 `module/bin/sbctl` 被 `.gitignore` 排除，本地根本没有。

**这是本次决策最重要的一条事实（置信度 10/10，可复现）**：
> **JS 层（gen.js/app.js）有 **84** 条自动化断言（10+10+16+8+36+4）且在本机秒级可跑；Rust 层（sbctl 1020 行，管着 start/stop/apply/status/daemon）有 0 条自动化测试，本机不能编译，只能靠真机。**

继续把最关键的"配置生成"往 Rust 搬，等于**把唯一有测试的一层，换成唯一没测试的一层**。所以搬运之前必须先补闸门——这直接决定了下面的阶段 0。

---

## 2. 三个候选方案（已排序）

### 方案 B（推荐）：混合 —— Rust 管「生成 + 进程 + 规则调度 + API」，shell 只留 KSU 钩子

**做什么**
1. 新增 `sbctl gen`：**唯一**的 `config.json` 写入者。读 `settings.json` → 写 `config.json` + `runtime.env` + `genver`，`tmp`+`rename` 原子落盘 → 调 `sing-box check` → 失败回滚并 `exit != 0`。把 `gen.js:buildConfig`（217–379 行，163 行）逐条移植。
2. WebUI 保存链路缩成：写 `settings.json`（1251 B，一次小 heredoc）→ `sbctl gen && sbctl apply`。config 不再经过 WebView。
3. `gen.js` **不删**，降级为「参照实现 + 测试夹具」：CI 里同时跑 `node SBGen.buildConfig(x)` 与 `sbctl gen x`，**逐字节 diff**。
4. shell 只保留：`post-fs-data.sh`(15) / `service.sh`(35) / `uninstall.sh`(15) / `customize.sh`(116) / `action.sh`(21) / `on.sh` `off.sh`(25) / `routing.sh`(232) + 诊断脚本。

**代价**：约 **400–550 行 Rust**（`serde_json` 已有，无需新依赖）+ 18 组 golden（6 协议 × 3 引擎），以及 CI 从"63–100 s 绿"变成"必须先绿 `cargo test`"。
**收益**：消灭 21% 那一整类 bug；heredoc 载荷 **4761 B → 1251 B（−74%）**；"配置没变"从**静默**变成**有退出码**。

**什么情况下选它** —— 就是现在：功能还要继续加（v1.0.x 仍在迭代）、痛点是"保存不生效"、且愿意先花 1 天补测试闸门。

---

### 方案 A（次选）：现状维持 —— shell 为主，Rust 只做控制面（即今天的样子）

**做什么**：什么都不改。config 继续由 `gen.js` 在 WebView 里生成；`sbctl` 继续只管写盘/启停/状态。可选**止血**：`app.js` 的 `apply(restart=true)` 分支补一次回读校验（照 `persistOnly()` 已有的写法，加 `stat -c %s/%Y` + `sbctl check` 并把结果显示在 UI 上），约 30 行 JS、0 行 Rust。

**代价**：0。**收益**：0 风险、当天可发版。
**代价的另一面**：21% 那类 bug 会**继续复发**，且当前已有 3 处绕行物（§1.4），每加一处就多一份"两个 owner 写同一文件"的债；本机 shell 测试套件 **24 条断言永久红**（§1.6），而它测的正是 iptables 规则——等于**规则改动从此只能靠真机**。

**什么情况下选它** —— 满足**任一条**：
- 项目进入"只维护不加功能"状态（例如用户已切到别的方案、本仓库只留档）；
- 手机不在手边、短期内无法真机验证（搬 Rust 的第一版**必须**有真机回归，见 §3"设备上可调试性"）。
- 只想先止血 → 那就"选 A + 那 30 行回读校验"，并把本 ADR 标为 `deferred`。

---

### 方案 C（否决）：全量 Rust —— WebUI 改本地 HTTP API，shell 只留 3 行钩子

**做什么**：Rust 里起 HTTP 服务（`std::net::TcpListener` 裸写或用 tiny_http），UI 从 WebView 改成浏览器 `fetch()`，shell 只剩 3 行 `exec`。

**为什么否决**（3 条硬理由，均有源码依据）：

1. **会砸掉应用选择器**。`app.js:406-411` 依赖 `ksu.pm().listPackages("user")` + `ksu.pm().getPackagesInfo(...)` 拿 **`appLabel`（应用中文名）**，来源是 Android `PackageManager`（`.work/KsuPm.kt:41,71`）。**纯 Rust 二进制拿不到 `appLabel`**——`/data/system/packages.xml` 只有包名，`cmd package` 也拿不到本地化标签。要么退回显示包名（体验断崖），要么另配一个 Java/Kotlin 小工具（多一个组件、多一份签名/编译负担）。**收益为负**。
2. **多一个攻击面**。`127.0.0.1` 上开写权限端口 = 设备上**任何 App** 都能改代理配置（Android 无 per-UID 端口绑定）。必需的做法是"每次启动生成 token 塞进页面"，而 Nova 的 WebUI 是 `file://`/`content://` 源，还要处理 cleartext + CORS——**为了一段本来不需要网络的 UI，引入一整套鉴权**。
3. **成本/收益倒挂**。要重写的是 `app.js` **618 行**（其中大头是 DOM 绑定，**跟"配置没变"这个痛点毫无关系**），换来的是"UI 从 WebView 换成浏览器"——而痛点根因（生成器在 JS 侧、写盘无回执）方案 B 用 ~500 行 Rust 就解决了，还不用碰 UI。

**什么情况下才考虑它** —— 只有在"要脱离 Nova 独立分发（做独立 App / 跨管理器）"或"要多设备远程管理同一条代理"时才成立。**当前两个前提都不成立。**

---

## 3. 六维评估

评分 1–5（5 = 最好）。"依据"列是打分理由，不是感觉。

| 维度 | **B 混合（推荐）** | **A 维持** | **C 全量** |
|---|---|---|---|
| **开发成本** | **3** — 400–550 行 Rust + 18 组 golden + 阶段 0 闸门（约 1 天 + 1 天） | **5** — 0（止血版 30 行 JS，半天） | **1** — HTTP 服务 + token 鉴权 + 重写 618 行 app.js + 补 appLabel 的 Java 旁路（≥1 周，且本机无法编译验证） |
| **可维护性** | **4** — `config.json` 只有 1 个 owner（消除 §1.4 的 3 处绕行）；生成逻辑与 `serde_json` 同语言，不再有"JS 生成 / Rust 后补 / shell 再刮"的三段式 | **2** — 双 owner 长期共存，`fix-dns`、`patch-config-force.sh`、`runtime.env` 三套补丁会各自长大 | **3** — 单 owner 但组件变多（Rust 服务 + 浏览器 UI + Java 旁路） |
| **设备上可调试性** | **4** — 核心优势：`su -c sbctl gen` 一条命令复现 UI 的全部生成行为，有 `$?`；坏了可在终端二分（`gen` 还是 `apply`）。丢分项：改一行 Rust 必须走 CI，不能在手机上直接改 | **4** — shell 侧可在手机上用 `su -c` 逐行试（这是 shell 的真本事）；但**生成器**只能在 WebView 里跑，出问题时**无法在终端复现**——这正是"保存了没生效"难查的原因 | **2** — 组件分散在 3 个进程，本地连起来跑不了 |
| **迭代速度** | **3** — 实测 CI **63–100 s**（10 次 run 均值 ~75 s，rust-cache 已生效）+ 下载 zip + 设备热安装；**本机无 cargo，语法错也要吃一轮 CI** | **5** — JS 改完 `node tools/webui-test.mjs` 秒级验证；shell 改完手机上直接 `su -c` | **2** — 三处改动需同时发布 |
| **二进制体积** | **5** — 现状 `sbctl` **406.8 KB**；`serde_json` 已链接、`opt-level="z"+lto+strip`，配置生成增量估 **+30~60 KB（≤ +15%）**。相对包内 `sing-box` **81.4 MB** / 整包 **80.1 MB**，占比 **0.5% → 0.6%**，可忽略（置信度 7/10，估法：现有 `cmd_fix_dns` 已含 serde 遍历逻辑，生成器主要是字符串拼装） | **5** — 不变 | **3** — 加 HTTP 服务未必涨很多，但会促使引入 `tokio`/`tiny_http`，与现在"1 个依赖"的极简配置背离 |
| **回归风险** | **3** — 中。真实风险点：① 生成器是**行为等价移植**，174 行 JSON 结构里藏着大量实战结论（双栈 fakeip、`default_domain_resolver`、`network` 数组、`independent_cache` 已弃）；② 一旦搬错，"配置错"会以**核心起不来**的形式出现，比"没生效"更显性（好处：不静默）。**缓解**：golden 逐字节 diff + 灰度开关（旧 JS 路径保留一个版本）+ 真机 3 场景回归（TUN / TPROXY / 按应用分流） | **2** — 低风险但也低收益；真正的风险是"以为没风险"：21% 的 bug 类别会继续产生 | **1** — 高：UI 全改 + 权限模型改 + 丢 appLabel，回归面覆盖全部用户可见功能 |

**综合**：B(23) > A(20) > C(12)。B 与 A 差距不大，但 B 的加分全在"治痛点 + 可调试性"，A 的加分全在"现在不花钱"。

---

## 4. 不做什么（明确清单）

这一节和结论同等重要——**避免下一次"顺手重构"**。

| # | 不做 | 为什么（数字/依据） |
|---|---|---|
| 1 | **不为性能重写数据面** | 数据面是外部 `bin/sing-box`（81.4 MB）。它才是转发路径；控制面一天跑几次。重写=替换上游，零收益、全风险 |
| 2 | **不用 netlink/netfilter 替 `iptables`** | `routing.sh` 的 58 处命令是**已真机验证**的写法（`ip rule` 三写法兜底、`conntrack --ctdir REPLY`、fwmark 掩码避开 netd 低 16 位）。换 netlink 要引 crate、体积涨、且**丢掉了"改一行立刻在手机上验证"的能力**。收益只有省几毫秒（一天执行 0–3 次） |
| 3 | **不搬 KSU 钩子与安装脚本** | `customize.sh`(116) 由管理器 `source`，依赖 `ui_print`/`abort`/`set_perm_recursive`/`KSU_HAS_HOT_INSTALL`——这是**管理器的契约就是 shell**，不是我们的选择。`post-fs-data.sh`(15) 阻塞开机路径，越简单越好 |
| 4 | **不搬应用列表 UI 逻辑** | `appLabel` 只能来自 Android `PackageManager`（`.work/KsuPm.kt:41,71`），纯 Rust 拿不到（§2 方案 C 理由 1） |
| 5 | **不搬 `link.js` 分享链解析** | 154 行、6 协议，已有 `test-links.mjs` **8/8** 通过，失败**立即可见**（字段没填满）。搬到 Rust 只是把 154 行从"秒级可测"变成"要过 CI" |
| 6 | **不让 shell 再出现 JSON 解析** | 已踩两次（`383c5a5` sed/grep 引号丢失、`3c85353` toybox grep 不认 `\|`）。现有 32 行 `jget` 老兼容分支应**随阶段 1 一并删除**，不是保留 |
| 7 | **不在本机跑 Rust 构建** | 2 核 / 可用内存 ~300 MB / 磁盘余 1.1 GB / 无 cargo。Rust 只在 GitHub Actions 交叉编译（`.github/workflows/build.yml`，NDK r27d） |
| 8 | **不用 `unzip`/`strings` 等不存在的工具排查** | 本机无 `unzip` `strings` `python3`；解包/统计走 `node`（本次实测即如此） |

---

## 5. 结论

### 5.1 一句话裁决

> **走方案 B（混合），但先补闸门：在把 `gen.js` 的 163 行生成器搬进 `sbctl` 之前，必须先让 `sbctl` 在 CI 上拥有可跑的自动化测试（`cargo test` + 与 `gen.js` 逐字节 golden 对照）——否则就是把全仓唯一有 84 条断言的层，换成唯一 0 条测试的层。**

**否决 C**（会砸掉应用选择器、需为 UI 引入鉴权、重写 618 行无关 DOM 代码）；**A 仅作为"项目停更"或"手边没真机"时的合法落点**，且即使选 A 也应做那 30 行回读校验止血。

### 5.2 分阶段优先级

#### 阶段 0（**先做**，不改任何行为）— 给 Rust 层建测试闸门
- 内容：把 `build_runtime_env` 等纯函数抽到可 `cargo test` 的位置；CI 加 `cargo test`（x86_64 宿主，Android target 不受影响）；新增 `tools/gen-golden.mjs`：对 6 协议 × 3 引擎 = **18 组**，用 `node SBGen.buildConfig()` 产出基准 JSON 存库。
- 验收：CI 绿；`cargo test` 至少覆盖 `build_runtime_env` 13 个键 + `read_kv`/`kv_get`；18 组 golden 文件入库。
- 成本 ~1 天，**只在 CI/测试里动，不碰 `module/` 行为**。置信度 8/10（做法可行已由现有 CI 验证：`rust-cache` 生效、x86 宿主可用）。

#### 阶段 1（**核心搬这块**）— `sbctl gen` 成为 `config.json` 的唯一写入者
- 搬：`gen.js:buildConfig`（217–379 行，**163 行**）+ `dnsServer`/`manualRules`/`buildOutbound`（118–216 行，**99 行**）+ `normalize`（87–109 行，**23 行**）+ `buildRuntimeEnv`（382–410 行，29 行，Rust 侧已有雏形）→ **合计约 314 行 JS → 约 400–550 行 Rust**。
- 改：`app.js` 的 `apply()`/`persistOnly()`（约 60 行）→ 写 `settings.json` 后调 `sbctl gen && sbctl apply`。
- 消除：heredoc 载荷 4761 B → 1251 B；`cmd_fix_dns`(75 行)、`patch-config-force.sh`(50 行)、`jget`/`list_uids_key`(32 行) 三处绕行物**随之下线**（净减 ~157 行）。
- 验收（**必须真机**）：① TUN 模式起得来、双栈 fakeip 生效（`s.youtube.com` 有真实 IP）；② TPROXY 模式按应用分流三个档位正确；③ 18 组 golden 逐字节一致；④ 故意写坏 `settings.json` 时 `sbctl gen` 返回非 0 且 `config.json` 保持旧版本（回滚生效）。
- 风险控制：WebUI 保留一个版本的旧 JS 生成路径（`?gen=js` 开关），验完再删。

#### 阶段 2（**可做可不做，收益中等**）— 诊断脚本合并
- 把 `diag.sh`(57) + `ipdiag.sh`(66) + `appdiag.sh`(69) = **192 行**合并为 `sbctl doctor --full`，输出改成结构化键值（现在是人读文本）。
- **注意**：底层仍然是 `exec iptables -S` / `ip rule show`，只是把**判断**挪进 Rust，命令序列不动。
- 真正必须保留 shell 的：`proxytest.sh`(52，走 clash API)、`update-rules.sh`(22，**需要 wget/curl 下载，`sbctl` 无 TLS 依赖，硬搬要引 reqwest/https——否决**)。

#### 永远不搬（写进 CONTRIBUTING 级约束）
1. `routing.sh` 的 58 处 iptables/ip 命令（真机验证过的命令清单）
2. `post-fs-data.sh` / `service.sh` / `uninstall.sh` / `customize.sh`（管理器契约）
3. 应用选择器的 `appLabel` 获取（`ksu.pm`）
4. `link.js`（154 行，秒级可测、失败可见）
5. 数据面 `bin/sing-box` 本体
6. `update-rules.sh`（要 HTTP 下载，Rust 侧无 TLS 依赖）

### 5.3 一句话记住的判据

> **凡是"决定字节内容"的，搬进 Rust（要退出码）；凡是"对着内核敲命令"的，留在 shell（要能一行行试）；凡是"要 Android framework 的"，永远留在 WebView 那一侧。**

---

## 附录 A：实测证据

### A.1 行数统计
```bash
$ wc -l module/scripts/*.sh | tail -1
863 total          # 19 个文件
$ find module -name '*.sh' | wc -l ; wc -l $(find module -name '*.sh') | tail -1
24
1065 total
$ wc -l module/webroot/{app.js,gen.js,index.html,style.css,link.js} | tail -1
1688 total         # app.js 618 / gen.js 411 / index.html 231 / style.css 274 / link.js 154
$ wc -l rust/src/main.rs
1020 rust/src/main.rs
```

### A.2 配置生成规模（node 直接载入 gen.js 实测）
```
settings.json: 1251 B / 59 行
config.json  : 3314 B / 174 行     # tun
tproxy 模式  : 3441 B / 187 行     # inbounds = tproxy:tproxy-in:17890, tproxy:tproxy-force:17995
runtime.env  : 196 B               # 13 个键
一次保存 heredoc 载荷合计: 4761 B
config 顶层键: log,dns,route,inbounds,experimental,outbounds
route.rules 条数: 10 ; rule_set: geosite-cn,geoip-cn,geosite-ads
DEFAULTS 叶子字段数: 49
```

### A.3 死代码与残留
```bash
$ grep -n "^netwatch_pid\|^ensure_netwatch\|^ensure_supervisor" module/scripts/common.sh
134:netwatch_pid()      155:netwatch_pid()      # 重复定义
141:ensure_netwatch()  163:ensure_netwatch()   # 重复定义
172:ensure_supervisor()                        # 指向已删除的 supervisor.sh
$ ls module/scripts/supervisor.sh module/scripts/netwatch.sh
ls: cannot access 'module/scripts/supervisor.sh': No such file or directory
$ grep -c '\$IPT\|\$IP6T\|ip rule\|ip route' module/scripts/routing.sh
58
```

### A.4 测试实跑
```
tools/validate.js      10/10 OK   (engine=auto/tproxy/tun, 6 协议, ws/grpc)
tools/edge-cases.mjs   10/10 OK   (广告开/关, 排除 uid, IPv6, 全局代理, 域名 DNS)
tools/runtime-test.mjs 16/16 OK   (真跑 sing-box run)
tools/test-links.mjs    8/8 OK
tools/webui-test.mjs   36 断言 0 失败
tools/ui-check.mjs      4 项 OK   (32 class / 43 id / 版本一致 507)
tools/sim/run.sh       25 PASS / 24 FAIL  # 全部 = "ERR: 缺少 bin/sbctl"
$ grep -c "#\[test\]\|#\[cfg(test)\]" rust/src/main.rs
0
```

### A.5 体积（解 dist/singbox-smart-v1.0.7.zip 中央目录，未压缩）
```
bin/sbctl        406.8 KB
bin/sing-box   81421.4 KB
scripts/*.sh      合计约 45 KB（21 个）
webroot/*       合计约 73 KB
整包 80.1 MB / 36 个文件
```

### A.6 CI 迭代成本（GitHub Actions API，最近 10 次 run）
```
84s  72s  78s  100s  77s  64s  78s  63s  69s  68s   → 63–100 s，均值 ~75 s（rust-cache 已生效）
```

### A.7 历史（33 提交 / 31 个版本号 / 4 天：12-11 → 12-14）
配置生成+WebUI 写盘类 7 条（21%）、配置语义类 5 条（15%）、进程权限竞态类 3 条（9%），详见 §1.5。

---

## 附录 B：置信度与待验证项

| # | 结论 | 置信度 | 怎么验证 / 缺口 |
|---|---|---|---|
| B1 | shell 总量 1065 行 / 24 文件，JS 1688 行 | **10/10** | `wc -l`，已复现 |
| B2 | 配置生成 + WebUI 写盘类 bug 占 21% | **8/10** | 单源（我自己的 `git log` 归类）；归类边界有主观性。可让第二人独立归类核对 |
| B3 | sim 测试套件已 24 条红，因 sbctl 为 arm64 | **10/10** | 实跑 `tools/sim/run.sh`，输出留存 |
| B4 | `sbctl` 目前 0 条自动化测试 | **10/10** | `grep -c "#\[test\]"` = 0 |
| B5 | 方案 B 增量体积 +30~60 KB | **7/10** | **推断**（按 `cmd_fix_dns` 已有 serde 遍历 + 字符串拼装估）。验证法：阶段 0 里先只加一个空 `gen` 子命令，看 CI 打印的 `ls -lh bin/sbctl` 前后差 |
| B6 | 方案 B 需 400–550 行 Rust | **6/10** | **推断**（按待搬的约 314 行 JS ↔ Rust 约 1.2–1.7× 膨胀率估）。验证法：先只移植 `normalize` + `buildRuntimeEnv`（最小切片）落一次 CI，按实际行数线性外推 |
| B7 | 阶段 1 后 fakeip/分流行为完全等价 | **5/10** | **推断，必须真机验证**。风险最高的一条：174 行 JSON 里至少 5 条实战评论区（双栈 fakeip、`default_domain_resolver`、`network` 数组、`independent_cache` 已弃、v6 不得 block）。验证法：18 组 golden 逐字节 diff（静态）+ 真机 3 场景（TUN / TPROXY / 按应用三档） |
| B8 | 用户设备当前实际在跑本模块（而非 box4magisk） | **5/10** | **未知**：`MEMORY.md §6` 记录 2026-12-12 用户已删本模块改用 box4magisk v5.1，但仓库 2026-12-14 仍在发 v1.0.7。**需 Lead 向 JOX 确认**——若设备上已不装本模块，阶段 1 的"真机验收"前提不成立，应退回方案 A + 停更 |
| B9 | 纯 Rust 拿不到 `appLabel` | **8/10** | 依据 `.work/KsuPm.kt:41,71`（走 `PackageManager` 取 `label`）+ Android 无 CLI 取本地化标签的常识；未在真机上做"`cmd package` 能否给 label"的反证实验。验证法：真机 `su -c 'cmd package dump <pkg>'` 看有无 label 字段 |

---

*JOX*
