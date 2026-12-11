#!/system/bin/sh
# 卸载时清理：停服务 + 拆 iptables + 杀进程
MODID=singbox-smart
DATA_DIR=/data/adb/$MODID
MODDIR=/data/adb/modules/$MODID
[ -f "$MODDIR/scripts/common.sh" ] && . "$MODDIR/scripts/common.sh"
[ -f "$DATA_DIR/scripts/common.sh" ] && . "$DATA_DIR/scripts/common.sh"
type sb_stop >/dev/null 2>&1 && sb_stop 2>/dev/null
type iptables_down >/dev/null 2>&1 && iptables_down 2>/dev/null
pkill -f "$MODDIR/bin/sing-box" 2>/dev/null
pkill -f "$DATA_DIR/bin/sing-box" 2>/dev/null
rm -rf /data/local/tmp/sbproxy.lock 2>/dev/null
exit 0
