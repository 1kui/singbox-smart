#!/system/bin/sh
# ============================================================
# setapps.sh —— 命令行设置「按应用分流」（不依赖 WebUI，绕开 WebView 缓存问题）
#   su -c 'sh /data/adb/modules/singbox-smart/scripts/setapps.sh show'
#   su -c 'sh /data/adb/modules/singbox-smart/scripts/setapps.sh proxy 10501 10348'
#   su -c 'sh /data/adb/modules/singbox-smart/scripts/setapps.sh direct 10123'
#   su -c 'sh /data/adb/modules/singbox-smart/scripts/setapps.sh clear proxy'
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh

ACT=$1; shift 2>/dev/null

# 包名 → uid（读 /data/system/packages.list，纯 shell，不依赖 WebView）
resolve_uid() {
  case "$1" in *[!A-Za-z0-9._]*) echo ""; return 1 ;; esac
  awk -v p="$1" '$1==p {print $2; exit}' /data/system/packages.list 2>/dev/null
}

arr_str() {
  _out=""
  for u in "$@"; do
    case "$u" in
      ''|*[!0-9]*)
        _ru=$(resolve_uid "$u")
        if [ -z "$_ru" ]; then echo "跳过（既不是 uid 也找不到包名）: $u" >&2; continue; fi
        echo "包名 $u → uid $_ru" >&2
        u=$_ru ;;
    esac
    _out="${_out:+$_out, }$u"
  done
  echo "$_out"
}

show_all() {
  echo "app_proxy （强制走代理）: [$(list_uids_key app_proxy)]"
  echo "app_direct（强制直连）  : [$(list_uids_key app_direct)]"
  echo "exclude_uids（旧字段）  : [$(list_uids_key exclude_uids)]"
}

# 从 settings.json 取 uid 列表（仅 shell 端兜底用；运行时读的是 runtime.env）
json_uids() {
  tr -d '\r\n' < "$SETTINGS" 2>/dev/null \
    | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\[\([^]]*\)\].*/\1/p" \
    | head -1 | tr -cd '0-9,' | tr ',' ' '
}

# 让 runtime.env 与 settings.json 保持一致（避免脚本读到旧名单）
update_runtime_env() {
  [ -f "$RUNTIME_ENV" ] || return 0
  _ap=$(json_uids app_proxy); _ad=$(json_uids app_direct)
  _tmp="$RUNTIME_ENV.$$"
  { grep -v -e '^APP_PROXY=' -e '^APP_DIRECT=' "$RUNTIME_ENV"; echo "APP_PROXY=$_ap"; echo "APP_DIRECT=$_ad"; } > "$_tmp" 2>/dev/null && mv -f "$_tmp" "$RUNTIME_ENV"
  log "setapps: runtime.env 已同步 proxy=[$_ap] direct=[$_ad]"
}

write_key() {
  _k=$1; _v=$2
  _tmp="$DATA_DIR/.settings.$$"
  awk -v key="$_k" -v val="$_v" '
    BEGIN { skip = 0 }
    skip { if ($0 ~ /\]/) { skip = 0 } ; next }
    {
      if ($0 ~ ("\"" key "\"[ \t]*:")) {
        if ($0 ~ /\]/) { print "      \"" key "\": [" val "],"; next }
        print "      \"" key "\": [" val "],"; skip = 1; next
      }
      print
    }
  ' "$SETTINGS" > "$_tmp" || return 1
  # 校验：必须仍是合法结构（3 个键都在）
  # 注意：toybox grep 不支持 GNU 的 'a\|b\|c'，必须用多个 -e
  _c=$(grep -c -e '"app_proxy"' -e '"app_direct"' -e '"exclude_uids"' "$_tmp" 2>/dev/null)
  case "$_c" in ''|*[!0-9]*) _c=0 ;; esac
  if [ "$_c" -lt 3 ]; then
    log "setapps: 改写后结构异常(命中 $_c/3)，已放弃"
    echo "ERR: 改写失败（结构校验 $_c/3），原文件未改动；详情见 $SERVICELOG"
    rm -f "$_tmp"; return 1
  fi
  mv -f "$_tmp" "$SETTINGS"
  touch "$SETTINGS"     # 让 WebUI 下次打开能发现“settings 比 config 新”
  log "setapps: 已写入 $_k=[$_v]"
  return 0
}

case "$ACT" in
  show|"")
    show_all ;;
  proxy)
    [ $# -eq 0 ] && { echo "用法: setapps.sh proxy <uid> [uid...]"; exit 1; }
    write_key app_proxy "$(arr_str "$@")" || exit 1
    echo "已设置 强制走代理 = [$(list_uids_key app_proxy)]" ;;
  direct)
    [ $# -eq 0 ] && { echo "用法: setapps.sh direct <uid> [uid...]"; exit 1; }
    write_key app_direct "$(arr_str "$@")" || exit 1
    echo "已设置 强制直连 = [$(list_uids_key app_direct)]" ;;
  clear)
    case "$1" in
      proxy)  write_key app_proxy "" || exit 1; echo "已清空 app_proxy" ;;
      direct) write_key app_direct "" || exit 1; echo "已清空 app_direct" ;;
      *) echo "用法: setapps.sh clear proxy|direct"; exit 1 ;;
    esac ;;
  *) echo "用法: setapps.sh show|proxy <uid...>|direct <uid...>|clear proxy|direct"; exit 1 ;;
esac
update_runtime_env      # 让脚本端（runtime.env）与 settings.json 同步
echo
# 1) 旧配置可能没有 force 入站（v0.2.6 之前生成的）→ 纯 shell 补上，改完自带 check 校验
if [ -n "$(list_uids_key app_proxy)" ] && ! grep -q '"tag"[[:space:]]*:[[:space:]]*"tproxy-force"' "$CONF" 2>/dev/null; then
  echo "配置里还没有 force 入站，先补上…"
  if sh "$MODDIR/scripts/patch-config-force.sh"; then
    echo "需要重启核心一次让新入站生效…"
    sh "$MODDIR/scripts/restart.sh" >/dev/null 2>&1
  else
    echo "补配置失败，未改动规则"
    exit 1
  fi
fi
# 2) 热刷新 iptables（不重启核心）
sh "$MODDIR/scripts/apply-rules.sh"
