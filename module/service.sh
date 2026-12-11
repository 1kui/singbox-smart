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

# 自启开关
if [ "$(jget "$SETTINGS" autostart)" = "false" ]; then log "autostart=false，跳过"; exit 0; fi
if [ "$(cat "$DATA_DIR/enabled" 2>/dev/null)" = "0" ]; then log "enabled=0，跳过"; exit 0; fi
[ -f "$CONF" ] || { log "没有 config.json，等用户在 WebUI 里保存"; exit 0; }

# 等网络（最多约 60s）
i=0
while [ $i -lt 20 ]; do
  ping -c 1 -W 1 "$(jget "$SETTINGS" dns_cn)" >/dev/null 2>&1 && break
  i=$((i+1)); sleep 3
done

log "调用 start.sh"
sh "$MODDIR/scripts/start.sh" >> "$SERVICELOG" 2>&1
exit 0
