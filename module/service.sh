#!/system/bin/sh
# ============================================================
# service.sh —— 开机自启（Nova/KSU late_start，后台执行）
# ============================================================
MODDIR=${0%/*}
[ -f "$MODDIR/scripts/common.sh" ] || MODDIR=/data/adb/modules/singbox-smart
. "$MODDIR/scripts/common.sh"

log "service.sh 启动等待 boot_completed"
i=0
while [ "$(getprop sys.boot_completed)" != "1" ] && [ $i -lt 120 ]; do sleep 2; i=$((i+1)); done
sleep 3

# 1) 先确保守护进程在线（init 血统的子进程，面具 App 关掉也不受影响）
if ensure_supervisor; then log "supervisor 已在线 pid=$(sup_pid)"; else log "supervisor 启动失败"; fi
# 网络切换监听（换 Wi-Fi/流量后自动重建 bypass 规则）
if ensure_netwatch; then log "netwatch 已在线 pid=$(netwatch_pid)"; else log "netwatch 启动失败（降级：无换网自动重刷）"; fi
# 网络切换监听（换 Wi-Fi/流量后自动重建 bypass 规则）
if ensure_netwatch; then log "netwatch 已在线 pid=$(netwatch_pid)"; else log "netwatch 启动失败（降级：无换网自动重刷）"; fi

# 2) 自启开关：关掉就把用户意图置 0（守护会负责收工）
if [ "$(jget "$SETTINGS" autostart)" = "false" ]; then
  log "autostart=false：本次开机不自动开代理"
  echo 0 > "$DATA_DIR/enabled"
  exit 0
fi

# 3) 没有配置就等着（用户先在 WebUI 保存）
[ -f "$CONF" ] || { log "没有 config.json，等用户在 WebUI 里保存"; exit 0; }

# 4) 有配置且用户上次是开的 → 置 1，交给守护拉起
echo 1 > "$DATA_DIR/enabled"

# 等网络（最多约 60s）
i=0
while [ $i -lt 20 ]; do
  ping -c 1 -W 1 "$(jget "$SETTINGS" dns_cn)" >/dev/null 2>&1 && break
  i=$((i+1)); sleep 3
done

log "调用 start.sh"
sh "$MODDIR/scripts/start.sh" >> "$SERVICELOG" 2>&1
exit 0
