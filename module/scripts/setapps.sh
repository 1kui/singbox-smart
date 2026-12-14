#!/system/bin/sh
# 只改应用名单（Rust 实现，支持包名）
B=/data/adb/modules/singbox-smart/bin/sbctl
[ -x "$B" ] || { echo "ERR: 缺少 bin/sbctl"; exit 1; }
exec "$B" setapps "$@"
