#!/system/bin/sh
# 看门狗：sing-box 意外退出时自动拆防火墙、恢复直连，避免"规则还在、代理没了"导致断网
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh
log "watchdog 启动 (pid $$)"
while :; do
  sleep 30
  if ! sb_running; then
    log "watchdog: sing-box 不在运行，回滚防火墙并恢复直连"
    fw_down
    iprule_down
    [ -f "$RUNDIR/ipv6_off" ] && { ipv6_up; rm -f "$RUNDIR/ipv6_off"; }
    rm -f "$PIDF"
    { echo "running=0"; echo "err=sing-box 异常退出（watchdog 已恢复直连）"; } > "$RUNDIR/state"
    rm -f "$RUNDIR/watchdog.pid"
    exit 0
  fi
  rotate_log
done
