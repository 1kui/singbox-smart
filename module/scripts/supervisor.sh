#!/system/bin/sh
# ============================================================
# supervisor.sh —— 常驻守护（由 service.sh 在开机时派生，init 血统）
#   为什么要它：sing-box 若是 WebUI shell 的子进程，面具 App 一关/一被系统回收，
#   整个会话没了，sing-box 跟着死。守护进程独立于 App，负责拉起与自愈。
#   约定：$DATA_DIR/enabled  = 1 想开 / 0 想关（用户意图，WebUI 只改这个）
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh

SUPF=$RUNDIR/supervisor.pid
echo $$ > "$SUPF"
log "supervisor 启动 pid=$$（父进程 $(cat /proc/$PPID/cmdline 2>/dev/null | tr '\0' ' ')）"

fails=0
while :; do
  want=$(cat "$DATA_DIR/enabled" 2>/dev/null)
  case "$want" in ''|*[!01]*) want=0 ;; esac

  if [ "$want" = "1" ]; then
    if ! sb_running; then
      if [ "$fails" -lt 5 ]; then
        log "supervisor: 未在运行，拉起（第 $((fails+1)) 次）"
        if sh "$MODDIR/scripts/start.sh" >>"$SERVICELOG" 2>&1; then
          fails=0
        else
          fails=$((fails+1))
          log "supervisor: 拉起失败($fails/5)，$((fails*10))s 后再试"
          sleep $((fails * 10))
          continue
        fi
      else
        # 连续失败就别再折腾了，写清楚原因给用户看
        { echo "running=0"; echo "err=连续启动失败 5 次，已停止自动重试；请检查配置或看 logs/service.log"; } > "$RUNDIR/state"
      fi
    else
      fails=0
      if [ -f "$RUNDIR/want_stop" ]; then rm -f "$RUNDIR/want_stop"; fi
    fi
  else
    if sb_running; then
      log "supervisor: 用户要求停止，执行 stop.sh"
      sh "$MODDIR/scripts/stop.sh" >>"$SERVICELOG" 2>&1
    fi
  fi
  sleep 2   # 2 秒一轮：WebUI 点开/关时的体感延迟就来自这里
done
