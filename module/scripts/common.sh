#!/system/bin/sh
# ============================================================
# sing-box 智能分流 —— 公共函数库（被 start/stop/status/action 引用）
# 所有路径集中在这里，改一处即可
# ============================================================

# 模块脚本环境的 PATH 不一定含 /system/bin（KSU 只保证自己的 bin），显式补齐
export PATH=/data/adb/ksu/bin:/system/bin:/system/xbin:/vendor/bin:/data/adb/ap/bin:/data/adb/magisk:$PATH

MODID=singbox-smart
MODDIR=/data/adb/modules/$MODID
DATA_DIR=/data/adb/$MODID
BIN=$MODDIR/bin/sing-box
CONF=$DATA_DIR/config.json
SETTINGS=$DATA_DIR/settings.json
RUNDIR=$DATA_DIR/run
LOGDIR=$DATA_DIR/logs
LOGF=$LOGDIR/sing-box.log
SERVICELOG=$LOGDIR/service.log
PIDF=$RUNDIR/sing-box.pid
LOCKD=/data/local/tmp/sbproxy.lock

# 仅 test.sh 用到的 clash API 端口默认值（真正生效的值在 settings.json / config.json）
PORT_API=17892
mkdir -p "$RUNDIR" "$LOGDIR" 2>/dev/null

# ---------- 工具 --------------------------------------------------
# 找一个可用的 busybox（KernelSU/SukiSU 自带；否则用系统 toybox）
BB=""
for p in /data/adb/ksu/bin/busybox /data/adb/ksud/bin/busybox /data/adb/magisk/busybox /data/adb/ap/bin/busybox busybox; do
  if command -v "$p" >/dev/null 2>&1; then BB=$p; break; fi
done

log() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$SERVICELOG" 2>/dev/null
}
logi() { log "$*"; [ -t 1 ] && echo "$*"; }

# dl_file <url> <out>  —— 依次尝试 busybox wget / curl / toybox wget
dl_file() {
  _u=$1; _o=$2
  if [ -n "$BB" ]; then "$BB" wget -q -O "$_o" "$_u" 2>/dev/null && [ -s "$_o" ] && return 0; fi
  if command -v curl >/dev/null 2>&1; then curl -fsSL --max-time 90 -o "$_o" "$_u" 2>/dev/null && [ -s "$_o" ] && return 0; fi
  if command -v wget >/dev/null 2>&1; then wget -q -O "$_o" "$_u" 2>/dev/null && [ -s "$_o" ] && return 0; fi
  rm -f "$_o"
  return 1
}

# ---------- 配置读取（不用 jq，minisettings 只有一层键值） ----------
# jget <file> <key>  —— 读单行 JSON 值（字符串/数字/布尔），失败输出空
jget() {
  [ -f "$1" ] || return 1
  sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\{0,1\}\([^\",}]*\)\"\{0,1\}.*/\1/p" "$1" | head -1
}

# ---------- 状态 ------------------------------------------------
sb_pid() {
  if [ -f "$PIDF" ]; then
    p=$(cat "$PIDF" 2>/dev/null)
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "$p"; return 0; fi
  fi
  # pid 文件丢了就按进程名找（-f 需要 procps，用 /proc 兜底）
  for d in /proc/[0-9]*; do
    [ -r "$d/cmdline" ] || continue
    _c=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null)
    case "$_c" in *"$MODDIR/bin/sing-box"*|*"$DATA_DIR/bin/sing-box"*) echo "${d#/proc/}"; return 0 ;; esac
  done
  return 1
}

sb_running() { sb_pid >/dev/null 2>&1; }

# ---------- 文件锁：防止 service.sh 与手动启动打架 ----------
take_lock() {
  if [ -f "$LOCKD" ]; then
    _p=$(cat "$LOCKD" 2>/dev/null)
    if [ -n "$_p" ] && kill -0 "$_p" 2>/dev/null; then return 1; fi
  fi
  echo $$ > "$LOCKD"
  return 0
}
drop_lock() { rm -f "$LOCKD" 2>/dev/null; }

# ---------- 日志轮转（超过 2MB 就切） ----------
rotate_log() {
  [ -f "$LOGF" ] || return 0
  _sz=$(wc -c < "$LOGF" 2>/dev/null || echo 0)
  if [ "$_sz" -gt 2097152 ]; then
    mv -f "$LOGF" "$LOGF.1" 2>/dev/null
    : > "$LOGF"
  fi
}
