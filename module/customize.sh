#!/system/bin/sh
# ============================================================
# sing-box 智能分流 —— 安装脚本 (KernelSU / SukiSU Nova)
# 由管理器在解压后 source 执行；$MODPATH 为临时解压目录
# ============================================================
SKIPUNZIP=0

# --- 兼容层：保证 ui_print / abort 一定存在 -------------------
command -v ui_print >/dev/null 2>&1 || ui_print() { echo "$*"; }
command -v abort     >/dev/null 2>&1 || abort()     { ui_print "! $*"; exit 1; }

MODID=$(sed -n 's/^id=//p' "$MODPATH/module.prop" | head -1)
[ -n "$MODID" ] || abort "module.prop 里没有 id"
DATA_DIR=/data/adb/$MODID

ui_print "- 安装 sing-box 智能分流 ($MODID)"

# --- 1. 架构判定 ----------------------------------------------
case "$(uname -m)" in
  aarch64|arm64)   ARCH=arm64 ;;
  armv8l|armv7l)   ARCH=arm ;;
  *) abort "不支持的架构: $(uname -m)（本模块仅 arm64/arm）" ;;
esac
KMI=$(uname -r | cut -d. -f1-2)
ui_print "- 架构=$ARCH  内核=$KMI  $(getprop ro.product.device)"

# --- 2. 定位/补齐 sing-box 二进制 ------------------------------
# 找到可用的 sing-box（KSU/Nova 解压大文件偶有失败，所以要能自愈）：
#   ① 包内标准名可执行 → 直接用
#   ② 否则尝试包内变体名（sing-box-arm64）
#   ③ 再不行就复用【已安装模块】里那份（升级场景最常见，也最省事）
#   ④ 全都不行才走在线下载兜底
chmod 0755 "$MODPATH/bin/sing-box" 2>/dev/null
if ! "$MODPATH/bin/sing-box" version >/dev/null 2>&1; then
  for cand in "$MODPATH/bin/sing-box-$ARCH" "$MODPATH"/bin/sing-box-*; do
    [ -s "$cand" ] || continue
    chmod 0755 "$cand" 2>/dev/null
    if "$cand" version >/dev/null 2>&1; then
      cp -f "$cand" "$MODPATH/bin/sing-box" && chmod 0755 "$MODPATH/bin/sing-box"
      ui_print "- 使用包内变体二进制: $cand"
      break
    fi
  done
fi
if ! "$MODPATH/bin/sing-box" version >/dev/null 2>&1; then
  for old in "/data/adb/modules/singbox-smart/bin/sing-box-$ARCH" "/data/adb/modules/singbox-smart/bin/sing-box"; do
    [ -s "$old" ] || continue
    if "$old" version >/dev/null 2>&1; then
      cp -f "$old" "$MODPATH/bin/sing-box" && chmod 0755 "$MODPATH/bin/sing-box"
      ui_print "- 包内二进制缺失，已复用已安装模块的 sing-box"
      break
    fi
  done
fi
if [ -s "$MODPATH/bin/sing-box" ]; then
  ui_print "- 二进制: $(ls -l "$MODPATH/bin/sing-box" 2>/dev/null | awk '{print $5}') 字节 / 可用: $("$MODPATH/bin/sing-box" version 2>/dev/null | head -1)"
else
  ui_print "- 警告: 解压后 bin/sing-box 不存在（/data 剩余 $(df -h /data 2>/dev/null | awk 'NR==2{print $4}')）"
fi

if ! "$MODPATH/bin/sing-box" version >/dev/null 2>&1; then
  ui_print "- 包内二进制不可用，尝试在线下载…"
  . "$MODPATH/scripts/common.sh" 2>/dev/null
  dl_ok=0
  _sbv="${SB_VER:-v1.14.9}"          # 必须带默认值，否则 ${SB_VER#v} 会拼出 sing-box--android-arm64
  _sbvnum="${_sbv#v}"
  for url in \
    "https://github.com/SagerNet/sing-box/releases/download/$_sbv/sing-box-$_sbvnum-android-$ARCH.tar.gz" \
    "https://ghproxy.net/https://github.com/SagerNet/sing-box/releases/download/$_sbv/sing-box-$_sbvnum-android-$ARCH.tar.gz" ; do
    ui_print "  下载: $url"
    if dl_file "$url" "$MODPATH/bin/dl.bin"; then
      case "$url" in
        *.tar.gz) ( cd "$MODPATH/bin" && tar -xzf dl.bin 2>/dev/null ) ; find "$MODPATH/bin" -name 'sing-box' -type f | head -1 | while read -r f; do cp -f "$f" "$MODPATH/bin/sing-box"; done ;;
        *) cp -f "$MODPATH/bin/dl.bin" "$MODPATH/bin/sing-box" ;;
      esac
      chmod 0755 "$MODPATH/bin/sing-box" 2>/dev/null
      rm -f "$MODPATH/bin/dl.bin"
      if "$MODPATH/bin/sing-box" version >/dev/null 2>&1; then dl_ok=1; break; fi
    fi
  done
  if [ "$dl_ok" != "1" ]; then
    _why=$("$MODPATH/bin/sing-box" version 2>&1 | head -2 | tr '\n' ' ')
    abort "sing-box 不可用：${_why:-文件不存在/无法执行}。请重装模块（包内自带 arm64 二进制），或把 sing-box 放进 zip 的 bin/"
  fi
fi
ui_print "- sing-box: $("$MODPATH/bin/sing-box" version 2>/dev/null | head -2 | tr '\n' ' ')"

# --- 3. 规则库（国内域名/IP） ----------------------------------
mkdir -p "$DATA_DIR/rules" "$DATA_DIR/logs"
for f in "$MODPATH"/rules/*.srs "$MODPATH"/rules/*.json; do
  [ -e "$f" ] || continue
  cp -f "$f" "$DATA_DIR/rules/" 2>/dev/null
done
ui_print "- 规则: $(ls "$DATA_DIR/rules" 2>/dev/null | tr '\n' ' ')"

# --- 4. 用户配置：不覆盖已有 ----------------------------------
if [ -f "$DATA_DIR/settings.json" ]; then
  ui_print "- 保留已有 settings.json"
else
  cp -f "$MODPATH/config/settings.json" "$DATA_DIR/settings.json"
  ui_print "- 写入默认 settings.json（请打开 WebUI 填节点）"
fi
if [ ! -f "$DATA_DIR/config.json" ] && [ -f "$MODPATH/config/config.json" ]; then
  cp -f "$MODPATH/config/config.json" "$DATA_DIR/config.json"
fi
[ -f "$DATA_DIR/enabled" ] || echo 1 > "$DATA_DIR/enabled"  # 1=开机自启

# --- 5. 权限 --------------------------------------------------
if command -v set_perm_recursive >/dev/null 2>&1; then
  set_perm_recursive "$MODPATH" 0 0 0755 0644
else
  find "$MODPATH" -type d -exec chmod 0755 {} + 2>/dev/null
  find "$MODPATH" -type f -exec chmod 0644 {} + 2>/dev/null
fi
for f in "$MODPATH"/*.sh "$MODPATH"/scripts/*.sh; do
  [ -f "$f" ] && chmod 0755 "$f" 2>/dev/null
done
# bin/ 下全部给可执行位：zip 不记录 Unix 权限，漏一个就报“缺少 bin/xxx”
for f in "$MODPATH"/bin/*; do
  [ -f "$f" ] || continue
  case "$f" in *.txt|*.md) continue ;; esac
  chmod 0755 "$f" 2>/dev/null
done
chmod 0755 "$DATA_DIR" 2>/dev/null

# --- 6. 内核能力自检（只提示，不阻止安装） --------------------
if [ ! -e /dev/tun ] && [ ! -e /dev/net/tun ]; then
  ui_print "! 未发现 /dev/tun —— 将只能走 TPROXY 模式"
fi
# --- 7. 申请热安装：Nova/KSU 支持时免重启即生效 -------------------
# 本模块不往 system/ 挂任何文件，装的只是 /data/adb 下的脚本+二进制+WebUI，
# 所以热安装完立刻能用（只有"开机自动启动"要等下次开机）。
if [ "${KSU_HAS_HOT_INSTALL:-false}" = "true" ]; then
  MODULE_HOT_INSTALL_REQUEST=true
  ui_print "- 已申请热安装：不用重启，打开 WebUI 点「启动」即可"
else
  ui_print "- 当前管理器不支持热安装，重启后生效"
fi
# --- 8. 控制面自检 ---
if [ -x "$MODPATH/bin/sbctl" ] && "$MODPATH/bin/sbctl" version >/dev/null 2>&1; then
  ui_print "- 控制面: $("$MODPATH/bin/sbctl" version 2>/dev/null)"
else
  ui_print "! 控制面 sbctl 缺失或不可执行 —— 请安装 CI 构建的包（v1.0.1+）"
fi
ui_print "- 完成。"
