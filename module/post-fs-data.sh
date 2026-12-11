#!/system/bin/sh
# ============================================================
# post-fs-data.sh —— 早期准备（阻塞启动，保持极简）
# ============================================================
MODID=singbox-smart
DATA_DIR=/data/adb/$MODID
mkdir -p "$DATA_DIR/run" "$DATA_DIR/logs" "$DATA_DIR/rules" 2>/dev/null
# TUN 模式需要 /dev/net/tun：Android 只有 /dev/tun，补个软链
if [ ! -e /dev/net/tun ] && [ -e /dev/tun ]; then
  mkdir -p /dev/net 2>/dev/null
  ln -sf /dev/tun /dev/net/tun 2>/dev/null
fi
# 清理上次异常退出可能残留的锁
rm -f /data/local/tmp/sbproxy.lock 2>/dev/null
exit 0
