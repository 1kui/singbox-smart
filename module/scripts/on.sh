#!/system/bin/sh
# 开代理：置 enabled=1 + 确保 daemon + 启动核心（Rust 实现）
DATA=/data/adb/singbox-smart
B=/data/adb/modules/singbox-smart/bin/sbctl
[ -f "$B" ] || { echo "ERR: 缺少 bin/sbctl（请安装 CI 构建的模块包 v1.0.1+）"; exit 1; }
[ -x "$B" ] || chmod 0755 "$B" 2>/dev/null
[ -x "$B" ] || { echo "ERR: bin/sbctl 不可执行（chmod 失败）"; exit 1; }
mkdir -p "$DATA/run"
echo 1 > "$DATA/enabled"
P="$DATA/run/supervisor.pid"
if [ -f "$P" ] && kill -0 "$(cat "$P" 2>/dev/null)" 2>/dev/null; then :; else
  if command -v setsid >/dev/null 2>&1; then setsid "$B" daemon >/dev/null 2>&1 &
  else nohup "$B" daemon >/dev/null 2>&1 & fi
  sleep 1
fi
exec "$B" start
