#!/system/bin/sh
# 关代理：置 enabled=0 + 停核心（Rust 实现）
DATA=/data/adb/singbox-smart
B=/data/adb/modules/singbox-smart/bin/sbctl
[ -f "$B" ] || { echo "ERR: 缺少 bin/sbctl（请安装 CI 构建的模块包 v1.0.1+）"; exit 1; }
[ -x "$B" ] || chmod 0755 "$B" 2>/dev/null
[ -x "$B" ] || { echo "ERR: bin/sbctl 不可执行（chmod 失败）"; exit 1; }
echo 0 > "$DATA/enabled"
exec "$B" stop
