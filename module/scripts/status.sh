#!/system/bin/sh
. /data/adb/modules/singbox-smart/scripts/common.sh
STATE=$RUNDIR/state
p=$(sb_pid)
echo "kernel=$(uname -r)"
echo "version=$("$BIN" version 2>/dev/null | head -1 | sed 's/sing-box version //')"
if [ -n "$p" ]; then
  echo "running=1"
  echo "pid=$p"
elif sb_port_open; then
  echo "running=1"
  echo "pid=?"
  echo "note=进程未识别但端口在监听"
else
  echo "running=0"
  echo "pid="
fi
if sb_port_open "$(tproxy_port)"; then echo "port=$(tproxy_port)/open"; else echo "port=$(tproxy_port)/closed"; fi
if [ -f "$STATE" ]; then
  grep -v -e '^running=' -e '^pid=' "$STATE"
fi
_srv=$(sed -n 's/.*"server"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SETTINGS" 2>/dev/null | head -1)
_prt=$(sed -n 's/.*"server_port"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$SETTINGS" 2>/dev/null | head -1)
[ -n "$_srv" ] && echo "node=$_srv:$_prt"
# 运行中但 pid 对不上 → 明确报错
if [ -n "$p" ] && [ ! -f "$CONF" ]; then echo "err=配置文件丢失"; fi
exit 0
