#!/system/bin/sh
# 已迁移到 Rust 控制面：实际逻辑在 bin/sbctl（见 rust/src/main.rs）
B=/data/adb/modules/singbox-smart/bin/sbctl
[ -x "$B" ] || { echo "ERR: 缺少 bin/sbctl（请安装用 CI 构建的模块包）"; exit 1; }
exec "$B" apply-rules "$@"
