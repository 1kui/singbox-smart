#!/system/bin/sh
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh
STATE=$RUNDIR/state

# 注意：这里不杀 supervisor —— 关了代理守护还要在，才能下次一键再开

p=$(sb_pid)
# 进程认不出但端口还在监听 → 用 pidof 兜底，别留下孤儿进程占着端口
if [ -z "$p" ] && sb_port_open; then
  p=$(pidof sing-box 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' | head -1)
  [ -n "$p" ] && log "stop: 端口仍在监听，按 pidof 兜底找到 pid=$p"
fi
if [ -n "$p" ]; then
  kill "$p" 2>/dev/null
  i=0
  while [ $i -lt 40 ] && kill -0 "$p" 2>/dev/null; do _sl; i=$((i+1)); done   # 最多等 2s
  kill -0 "$p" 2>/dev/null && kill -9 "$p" 2>/dev/null
  log "已停止 pid=$p"
fi
rm -f "$PIDF"
fw_down 2>/dev/null
iprule_down 2>/dev/null
[ -f "$RUNDIR/ipv6_off" ] && { ipv6_up 2>/dev/null; rm -f "$RUNDIR/ipv6_off"; }
{ echo "running=0"; echo "engine="; } > "$STATE"
drop_lock
echo "OK: stopped"
exit 0
