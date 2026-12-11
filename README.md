# sing-box 智能分流（KSU / SukiSU Nova 模块）

给 **联想拯救者 Y700 三代（TB321FU / SM8650 / 6.1.124-android14-11）** 写的 KSU 模块：
把 sing-box 以 root 身份跑成**透明代理**，实现「**国内直连 / 国外走代理**」的全机智能分流，
**系统里不出现 VPN 图标**（不经过 `VpnService`，任何 App 的 VPN 检测都看不到）。

管理器：**SukiSU Nova**（也兼容 KernelSU / SukiSU Ultra，走标准 KSU 模块规范）。

---

## 它到底怎么工作

```
App 发包
  │
  ├─ iptables mangle OUTPUT ── 打 fwmark 0x1000000（root/排除 App 直接 RETURN）
  │        │
  │        └─ 策略路由 table 10001 → local default dev lo（包回到本机回环）
  │                 │
  │                 └─ iptables mangle PREROUTING → TPROXY → sing-box :17890
  │
  └─ sing-box 按规则分流：geosite-cn / geoip-cn → direct；其余 → 你的节点
```

* 只用 **iptables legacy + 策略路由**，不碰 nft / eBPF；fwmark 选高位单 bit，避开 netd 占用的低 16 位网络 ID。
* DNS：被 TPROXY 一并通过 `sniff + hijack-dns` 收进 sing-box；国内域名用 223.5.5.5 直连解析，国外域名走代理侧 DoH。
* 可选（默认开）：**阻断 QUIC（UDP 443）**，让浏览器/视频回落 TCP，弱网更稳。
* 可选（默认关）：**IPv6**。关的时候整栈禁用（`disable_ipv6=1` + `ip -6 rule unreachable`），比只挡 53 端口干净。
* 另一种引擎：**TUN**（sing-box 自己 `auto_route` 建虚拟网卡）。TPROXY 不可用时的兜底，WebUI 里可切。

---

## 安装

1. 下载 `dist/singbox-smart-vX.Y.Z.zip`（或 Releases 里的产物）。
2. Nova 管理器 → 模块 → **从本地安装** → 选 zip。
3. **不用重启**：模块已申请 Nova 热安装（`MODULE_HOT_INSTALL_REQUEST=true`），装完直接打开 WebUI 即可。想开机自动生效就下次重启一次。
4. 打开模块的 **WebUI**（Nova 模块卡片 → 网页图标），填节点信息 → 保存。

> 首次开机不会自动生效：`config.json` 要等你在 WebUI 里保存一次才会生成（脚本会明确提示"缺少配置文件"）。

## WebUI 功能

| 页 | 能干什么 |
|---|---|
| 状态 | 运行状态/PID/引擎/版本；启动·停止·重启；开机自启；引擎切换（自动/TPROXY/TUN） |
| 节点 | VLESS(含 Reality/WS/gRPC)、VMess、Shadowsocks、Trojan、Hysteria2、TUIC；保存后自动重启 |
| 分流 | 智能分流 / 全局代理 / 全局直连；两侧 DNS；IPv6；阻断 QUIC；更新规则库 |
| 应用 | 按 UID 排除「不走代理」的 App（读系统 packages.list） |
| 日志 | sing-box 日志尾部、服务日志、清空 |

## 目录

```
/data/adb/modules/singbox-smart/     模块本体（升级会被替换，别在这存东西）
├── bin/sing-box                     sing-box 官方 android-arm64 二进制
├── scripts/                         common/routing/start/stop/status/probe/test/update-rules
├── webroot/                         WebUI（index.html + app.js + gen.js）
└── rules/                           内置 geosite-cn.srs / geoip-cn.srs

/data/adb/singbox-smart/             运行数据（升级不丢）
├── settings.json                    WebUI 的配置（节点、DNS、排除 App…）
├── config.json                      生成出来的 sing-box 配置
├── rules/                           规则库（可在 WebUI 里更新）
└── logs/                            sing-box.log / service.log / stderr.log
```

## 排障

| 现象 | 看哪里 / 怎么办 |
|---|---|
| 点了启动没反应 | WebUI→日志→「看服务日志」；或 `su -c 'sh /data/adb/modules/singbox-smart/scripts/start.sh'` 看输出 |
| 提示"本机 iptables 不支持 TPROXY" | 切 TUN 模式；或把诊断脚本输出发我 |
| 启动了但网页打不开 | 先 `sh scripts/stop.sh` 恢复直连，再看 sing-box.log 里的节点报错（多半是 UUID/密码/SNI 填错） |
| 完全没网 | `sh scripts/stop.sh` 会同时拆 iptables、删 ip rule、恢复 IPv6 |
| sing-box 崩溃后没网 | 内置看门狗每 30s 检查，进程没了会自动拆规则恢复直连 |
| 某个 App 不走代理 | 应用页勾选它（按 UID 排除） |

**一键恢复直连**（任何异常时）：

```sh
su -c 'sh /data/adb/modules/singbox-smart/scripts/stop.sh'
```

## 开发

```sh
node tools/build.mjs              # 下载 sing-box(android-arm64) + 自检 + 打 zip 到 dist/
node tools/validate.js            # 用真实 sing-box 二进制 check 生成的所有配置变体
```

* `tools/validate.js` 会覆盖 6 种协议 / 3 种引擎 / 2 种传输层，全部 `sing-box check` 通过才算过。
* CI（`.github/workflows/build.yml`）：push 打 artifact，打 tag 自动发 Release。

## 致谢

* [SagerNet/sing-box](https://github.com/SagerNet/sing-box) — 核心
* [CHIZI-0618/box4magisk](https://github.com/CHIZI-0618/box4magisk)、[taamarin/box_for_magisk](https://github.com/taamarin/box_for_magisk) — tproxy/iptables 实战写法参考（fwmark 避让 netd、conntrack REPLY、QUIC 阻断）
* [SukiSU-Nova](https://github.com/SukiSU-Nova/SukiSU-Nova) — 管理器与 WebUI API

## 自测（把鼠标点到会出问题的地方）

```sh
bash tools/test-all.sh        # 一条命令跑完下面四套
```

| 套件 | 干什么 | 现状 |
|---|---|---|
| `tools/validate.js` | 6 协议 × 3 引擎 × 2 传输层，用真 sing-box 二进制 `check` | 10/10 |
| `tools/edge-cases.mjs` | 无 SNI / Reality / 排除 UID / 开 IPv6 / 域名型 DoH / TUN±IPv6 | 9/9 |
| `tools/test-links.mjs` | 8 种分享链解析 → 生成配置 → `check` | 8/8 |
| `tools/webui-test.mjs` | 假 DOM + 假 `ksu` 桥，真跑 app.js（导入→保存→生成→重启→状态） | 27/27 |
| `tools/sim/` | 桩 iptables/ip/sing-box，沙箱里真跑 start/stop/status/action/watchdog/uninstall | 35/35 |
