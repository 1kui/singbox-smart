#!/bin/bash
# 一键跑全部校验（需要先 node tools/build.mjs 拿到 sing-box 二进制，或设 SB_BIN）
set -u
cd "$(dirname "$0")/.." || exit 1
SB_BIN="${SB_BIN:-./.work/sing-box-1.14.9-linux-amd64/sing-box}"
fail=0
run() { echo; echo "########## $1"; shift; "$@" || { echo ">>> 失败: $*"; fail=1; }; }

if [ -x "$SB_BIN" ]; then
  run "配置变体校验 (6 协议 × 3 引擎 × 2 传输层)" node tools/validate.js
  run "边界配置校验" node tools/edge-cases.mjs
  run "运行时校验（真跑 sing-box run，抓 check 查不出的错）" node tools/runtime-test.mjs
  run "分享链解析校验" bash -c "SB_BIN=$SB_BIN node tools/test-links.mjs"
else
  echo "跳过 sing-box 相关校验（没有 $SB_BIN，先跑 node tools/build.mjs）"
fi
run "WebUI 逻辑测试（假 DOM + 假 ksu 桥）" node tools/webui-test.mjs
pkill -f "\.work/sim/" 2>/dev/null; sleep 1   # 清掉上一次跑剩的桩进程，否则会误判 already running
run "模块脚本沙箱测试（桩 iptables/ip/sing-box）" bash -c '
  rm -rf .work/sim/box && bash tools/sim/setup.sh "$PWD/.work/sim/box" >/dev/null && bash tools/sim/run.sh "$PWD/.work/sim/box"'

echo; [ "$fail" = 0 ] && echo "===== 全部通过 =====" || { echo "===== 有失败项 ====="; exit 1; }
