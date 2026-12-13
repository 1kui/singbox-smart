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
_is_tun=0
# 注意：这里必须带引号，否则匹配不到 JSON 里的 "type": "tun"（曾经的显示 bug）
if grep -q '"type"[[:space:]]*:[[:space:]]*"tun"' "$CONF" 2>/dev/null; then
  _is_tun=1; echo "engine=tun"
elif grep -q '"type"[[:space:]]*:[[:space:]]*"tproxy"' "$CONF" 2>/dev/null; then
  echo "engine=tproxy"
fi
if [ "$_is_tun" = 1 ]; then
  ip link show 2>/dev/null | grep -q "tun" && _open=1     # TUN 模式看网卡而不是端口
else
  sb_port_open "$(tproxy_port)" && _open=1
fi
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
if [ "$_is_tun" = 1 ]; then
  if [ "$_open" = 1 ]; then echo "port=tun/open"; else echo "port=tun/closed"; fi
else
  if [ "$_open" = 1 ]; then echo "port=$(tproxy_port)/open"; else echo "port=$(tproxy_port)/closed"; fi
fi
# 资源占用与运行时长（学 box4magisk 的 status）
if [ -n "$p" ] && [ -r "/proc/$p/status" ]; then
  _mem=$(awk '/^VmRSS:/{print $2}' "/proc/$p/status" 2>/dev/null)
  [ -n "$_mem" ] && echo "mem=$(( _mem / 1024 ))MB"
  _st=$(awk '{print $22}' "/proc/$p/stat" 2>/dev/null)
  _up=$(awk '{print int($1)}' /proc/uptime 2>/dev/null)
  _hz=$(getconf CLK_TCK 2>/dev/null); [ -n "$_hz" ] || _hz=100
  if [ -n "$_st" ] && [ -n "$_up" ]; then
    _el=$(( _up - _st / _hz )); [ "$_el" -lt 0 ] && _el=0
    if [ "$_el" -ge 3600 ]; then echo "uptime=$(( _el / 3600 ))h"
    elif [ "$_el" -ge 60 ]; then echo "uptime=$(( _el / 60 ))m"
    else echo "uptime="$_el"s"; fi
  fi
fi
if [ -f "$STATE" ]; then
  grep -v -e '^running=' -e '^pid=' "$STATE"
fi
_srv=$(sed -n 's/.*"server"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SETTINGS" 2>/dev/null | head -1)
_prt=$(sed -n 's/.*"server_port"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$SETTINGS" 2>/dev/null | head -1)
[ -n "$_srv" ] && echo "node=$_srv:$_prt"
# 运行中但 pid 对不上 → 明确报错
if [ -n "$p" ] && [ ! -f "$CONF" ]; then echo "err=配置文件丢失"; fi
exit 0
