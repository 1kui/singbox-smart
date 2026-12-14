#!/system/bin/sh
# ============================================================
# service.sh —— KSU 开机钩子（只做三件事，其余交给 Rust daemon）
#   1) 等开机完成  2) 按自启开关置 enabled  3) 拉起 sbctl daemon
# ============================================================
MODDIR=${0%/*}
[ -f "$MODDIR/bin/sbctl" ] || MODDIR=/data/adb/modules/singbox-smart
DATA=/data/adb/singbox-smart
B="$MODDIR/bin/sbctl"
[ -x "$B" ] || exit 0
mkdir -p "$DATA/run" "$DATA/logs" "$DATA/rules" 2>/dev/null

i=0
while [ "$(getprop sys.boot_completed)" != "1" ] && [ $i -lt 120 ]; do sleep 2; i=$((i+1)); done
sleep 3

# 自启开关：读 runtime.env（KEY=VALUE，不解析 JSON）
AUTOSTART=1
[ -f "$DATA/runtime.env" ] && . "$DATA/runtime.env"
if [ "$AUTOSTART" = "0" ]; then
  echo 0 > "$DATA/enabled"
  echo "$(date '+%F %T') service: autostart=0，不自动开代理" >> "$DATA/logs/service.log"
else
  [ -f "$DATA/enabled" ] || echo 1 > "$DATA/enabled"
fi

# 拉起 daemon（幂等）
P="$DATA/run/supervisor.pid"
if [ -f "$P" ] && kill -0 "$(cat "$P" 2>/dev/null)" 2>/dev/null; then exit 0; fi
if command -v setsid >/dev/null 2>&1; then
  setsid "$B" daemon >/dev/null 2>&1 &
else
  nohup "$B" daemon >/dev/null 2>&1 &
fi
exit 0
