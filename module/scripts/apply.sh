#!/system/bin/sh
# 热应用：写配置 + 重启核心（Rust 实现）
B=/data/adb/modules/singbox-smart/bin/sbctl
[ -x "$B" ] || { echo "ERR: 缺少 bin/sbctl"; exit 1; }
[ $# -ge 2 ] || { echo "用法: apply.sh <settings.json> <config.json>"; exit 1; }
exec "$B" apply "$1" "$2"
