#!/system/bin/sh
# 热应用：写配置 + 重启核心（Rust 实现）
B=/data/adb/modules/singbox-smart/bin/sbctl
[ -f "$B" ] || { echo "ERR: 缺少 bin/sbctl（请安装 CI 构建的模块包 v1.0.1+）"; exit 1; }
[ -x "$B" ] || chmod 0755 "$B" 2>/dev/null
[ -x "$B" ] || { echo "ERR: bin/sbctl 不可执行（chmod 失败）"; exit 1; }
[ $# -ge 2 ] || { echo "用法: apply.sh <settings.json> <config.json>"; exit 1; }
exec "$B" apply "$1" "$2"
