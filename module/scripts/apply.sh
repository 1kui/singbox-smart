#!/system/bin/sh
# ============================================================
# apply.sh —— 热更新：一次 shell 调用装完配置并重启核心
#   用法：sh apply.sh <settings.json> <config.json>
#   WebUI 走这条路径（原来要 6~8 次 exec，每次都要新起一个 root shell）
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh

SET_IN=$1
CONF_IN=$2
_now_ms() { _n=$(date +%s%N 2>/dev/null | tr -cd '0-9'); case "$_n" in ''|*[!0-9]*) echo 0 ;; *) echo $((_n / 1000000)) ;; esac; }
T0=$(_now_ms)

[ -f "$SET_IN" ]  || { echo "ERR: 缺少 settings 输入"; exit 1; }
[ -f "$CONF_IN" ] || { echo "ERR: 缺少 config 输入"; exit 1; }
[ -s "$CONF_IN" ] || { echo "ERR: config 为空"; exit 1; }

mkdir -p "$RUNDIR" "$LOGDIR" 2>/dev/null
mv -f "$SET_IN" "$SETTINGS" 2>/dev/null || cp -f "$SET_IN" "$SETTINGS"
mv -f "$CONF_IN" "$CONF" 2>/dev/null || cp -f "$CONF_IN" "$CONF"
echo 3 > "$DATA_DIR/genver"
echo 1 > "$DATA_DIR/enabled"      # 用户意图：开

# 1) 先停（毫秒级）
sh "$MODDIR/scripts/stop.sh" >/dev/null 2>&1

# 2) 让守护拉起（守护已在线 → ≤200ms 反应）；守护不在就自己起
if ensure_supervisor; then
  i=0
  while [ $i -lt 60 ]; do            # 等守护把核心拉起来（最坏 3s）
    if sb_running; then
      # 进程活了再顺手确认端口（最多再等 300ms，确认不到也放行，避免为了 50ms 卡住用户）
      j=0
      while [ $j -lt 6 ]; do
        grep -q '"type"[[:space:]]*:[[:space:]]*"tun"' "$CONF" && break
        sb_port_open "$(tproxy_port)" && break
        _sl; j=$((j+1))
      done
      # 状态文件是 start.sh 写的，可能比进程晚几十毫秒；等它一下再回报，免得 UI 读到“已停止”
      k=0
      while [ $k -lt 20 ] && ! grep -q 'running=1' "$RUNDIR/state" 2>/dev/null; do _sl; k=$((k+1)); done
      MS=$(( $(_now_ms) - ${T0:-0} ))
      echo "OK: 已应用并重启 ${MS}ms（守护托管）"
      log "apply 完成 ${MS}ms"
      exit 0
    fi
    _sl; i=$((i+1))
  done
  log "apply: 守护未在 3s 内拉起，改为直接启动"
fi

SBC_SKIP_CHECK=1 sh "$MODDIR/scripts/start.sh" >/dev/null 2>&1
if sb_running; then
  MS=$(( $(_now_ms) - ${T0:-0} ))
  echo "OK: 已应用并重启 ${MS}ms"
  log "apply 完成(直起) ${MS}ms"
  exit 0
fi
echo "ERR: 重启失败，见 logs/service.log"
exit 1
