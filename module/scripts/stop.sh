#!/system/bin/sh
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh
STATE=$RUNDIR/state

if [ -f "$RUNDIR/watchdog.pid" ]; then kill "$(cat "$RUNDIR/watchdog.pid" 2>/dev/null)" 2>/dev/null; rm -f "$RUNDIR/watchdog.pid"; fi

p=$(sb_pid)
if [ -n "$p" ]; then
  kill "$p" 2>/dev/null
  i=0
  while [ $i -lt 10 ] && kill -0 "$p" 2>/dev/null; do sleep 1; i=$((i+1)); done
  kill -9 "$p" 2>/dev/null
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
