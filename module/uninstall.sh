#!/system/bin/sh
# 卸载时清理：停服务 + 拆 iptables + 杀进程
MODID=singbox-smart
DATA_DIR=/data/adb/$MODID
MODDIR=/data/adb/modules/$MODID
[ -f "$MODDIR/scripts/common.sh" ] && . "$MODDIR/scripts/common.sh"
[ -f "$DATA_DIR/scripts/common.sh" ] && . "$DATA_DIR/scripts/common.sh"
# 顺序很重要：先跑 stop.sh（拆 iptables / ip rule / 恢复 IPv6），再补刀杀进程
[ -f "$MODDIR/scripts/stop.sh" ] && sh "$MODDIR/scripts/stop.sh" >/dev/null 2>&1
[ -f "$MODDIR/scripts/routing.sh" ] && { . "$MODDIR/scripts/routing.sh"; fw_down 2>/dev/null; iprule_down 2>/dev/null; ipv6_up 2>/dev/null; }
[ -f "$DATA_DIR/run/netwatch.pid" ] && kill "$(cat "$DATA_DIR/run/netwatch.pid" 2>/dev/null)" 2>/dev/null
pkill -f "$MODDIR/bin/sing-box" 2>/dev/null
pkill -f "$DATA_DIR/bin/sing-box" 2>/dev/null
rm -rf /data/local/tmp/sbproxy.lock 2>/dev/null
exit 0
