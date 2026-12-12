#!/system/bin/sh
. /data/adb/modules/singbox-smart/scripts/common.sh
STATE=$RUNDIR/state
p=$(sb_pid)
# 版本号缓存：原来每 5 秒轮询都要 fork 一次 sing-box（白烧 CPU/电）
_ver=$(cat "$DATA_DIR/version.txt" 2>/dev/null)
if [ -z "$_ver" ]; then
  _ver=$("$BIN" version 2>/dev/null | head -1 | sed 's/sing-box version //')
  [ -n "$_ver" ] && echo "$_ver" > "$DATA_DIR/version.txt" 2>/dev/null
fi
echo "kernel=$(uname -r)"
echo "version=$_ver"
# 端口状态只探一次（每次探测都要读 /proc/net/tcp*）
_open=0
sb_port_open "$(tproxy_port)" && _open=1
if [ -n "$p" ]; then
  echo "running=1"
  echo "pid=$p"
elif [ "$_open" = 1 ]; then
  echo "running=1"
  echo "pid=?"
  echo "note=进程未识别但端口在监听"
else
  echo "running=0"
  echo "pid="
fi
if [ "$_open" = 1 ]; then echo "port=$(tproxy_port)/open"; else echo "port=$(tproxy_port)/closed"; fi
if [ -f "$STATE" ]; then
  grep -v -e '^running=' -e '^pid=' "$STATE"
fi
_srv=$(sed -n 's/.*"server"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SETTINGS" 2>/dev/null | head -1)
_prt=$(sed -n 's/.*"server_port"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$SETTINGS" 2>/dev/null | head -1)
[ -n "$_srv" ] && echo "node=$_srv:$_prt"
# 运行中但 pid 对不上 → 明确报错
if [ -n "$p" ] && [ ! -f "$CONF" ]; then echo "err=配置文件丢失"; fi
exit 0
