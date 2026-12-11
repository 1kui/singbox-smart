#!/system/bin/sh
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh
STATE=$RUNDIR/state

p=$(sb_pid)
if [ -n "$p" ]; then
  kill "$p" 2>/dev/null
  i=0
  while [ $i -lt 20 ] && kill -0 "$p" 2>/dev/null; do sleep 0.2; i=$((i+1)); done
  kill -9 "$p" 2>/dev/null
  log "已停止 pid=$p"
fi
rm -f "$PIDF"
fw_down 2>/dev/null
iprule_down 2>/dev/null
ipv6_up 2>/dev/null
{ echo "running=0"; echo "engine="; } > "$STATE"
drop_lock
echo "OK: stopped"
exit 0
