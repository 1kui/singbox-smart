#!/system/bin/sh
# 关代理：置 enabled=0 + 停核心（Rust 实现）
DATA=/data/adb/singbox-smart
B=/data/adb/modules/singbox-smart/bin/sbctl
[ -x "$B" ] || { echo "ERR: 缺少 bin/sbctl"; exit 1; }
echo 0 > "$DATA/enabled"
exec "$B" stop
