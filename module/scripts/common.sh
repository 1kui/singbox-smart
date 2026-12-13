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
# 亚秒级 sleep：不同 toybox 精度不同，探测一次（不足 0.05s 就退回 1s）
if sleep 0.05 2>/dev/null; then SLF=0.05; SLW=0.2; else SLF=1; SLW=1; fi
_sl()  { sleep "$SLF"; }   # 精细等待（探测核心就绪）
_slw() { sleep "$SLW"; }   # 守护轮询间隔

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

# ============================================================
# 运行时参数：由 WebUI / setapps.sh 在写 settings.json 的同时生成
#   /data/adb/singbox-smart/runtime.env  （KEY=VALUE，shell 直接 source）
# 目的：脚本端**不再用 sed/grep 去刮 JSON**（那样格式一变就崩，
#       历史上"状态页显示未监听"就是引号被吃掉导致的）。
# 老版本（没有 runtime.env）仍退化到 JSON 解析，保证升级平滑。
# ============================================================
RUNTIME_ENV=$DATA_DIR/runtime.env
if [ -f "$RUNTIME_ENV" ]; then
  . "$RUNTIME_ENV"
fi

# ---------- 老兼容：JSON 文本解析（仅当 runtime.env 缺失时用） ----------
# jget <file> <key>  —— 读单行 JSON 值（字符串/数字/布尔），失败输出空
jget() {
  [ -f "$1" ] || return 1
  sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\{0,1\}\([^\",}]*\)\"\{0,1\}.*/\1/p" "$1" | head -1
}

# ---------- 状态 ------------------------------------------------
# 找 sing-box 的 pid：pid 文件 → /proc cmdline 扫描 → pidof 三次机会
# （真机上出现过 pid 文件/扫描都认不出、导致 WebUI 显示“已停止”、看门狗误拆规则的情况）
sb_pid() {
  if [ -f "$PIDF" ]; then
    p=$(cat "$PIDF" 2>/dev/null | tr -d ' \t\r\n')
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "$p"; return 0; fi
  fi
  # 按 cmdline 找（不依赖 procps）。
  # 只认 argv[0] / argv[1] —— 绝不能“命令里出现这个路径就算”，否则会把
  # 任何恰好提到该路径的 shell（WebUI 自己的、用户的 su -c）当成核心杀掉。
  for d in /proc/[0-9]*; do
    [ -r "$d/cmdline" ] || continue
    _args=$(tr '\0' '\n' < "$d/cmdline" 2>/dev/null | head -2)
    while IFS= read -r _a; do
      case "$_a" in "$BIN"|*/bin/sing-box) echo "${d#/proc/}"; return 0 ;; esac
    done <<EOF
$_args
EOF
  done
  # 最后兜底：名字完全一致的进程（toybox pidof）
  _pp=$(pidof sing-box 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' | head -1)
  [ -n "$_pp" ] && { echo "$_pp"; return 0; }
  return 1
}

# 端口真的在 LISTEN 吗（第四层判定：进程认不出时，端口还在就说明核心活着）
sb_port_open() {
  _port=${1:-$(tproxy_port)}
  [ -n "$_port" ] || return 1
  _hex=$(printf '%04X' "$_port" 2>/dev/null) || return 1
  for f in /proc/net/tcp /proc/net/tcp6; do
    [ -r "$f" ] || continue
    awk -v h=":$_hex" 'NR>1 && index($2,h)==length($2)-length(h)+1 && $4=="0A" {found=1} END{exit found?0:1}' "$f" && return 0
  done
  return 1
}

sb_running() { sb_pid >/dev/null 2>&1 || sb_port_open; }

# ---------- 守护进程 ---------------------------------------------
# supervisor 由 service.sh 在开机时派生（init 血统），WebUI 关掉也不影响；
# sing-box 由它拉起，所以 App 被杀不会连带杀掉代理。
sup_pid() {
  [ -f "$RUNDIR/supervisor.pid" ] || return 1
  _sp=$(cat "$RUNDIR/supervisor.pid" 2>/dev/null | tr -d ' \t\r\n')
  [ -n "$_sp" ] && kill -0 "$_sp" 2>/dev/null && { echo "$_sp"; return 0; }
  # pid 文件失效时按 argv 找（同样只认 argv[0]/argv[1]，避免误杀）
  for d in /proc/[0-9]*; do
    [ -r "$d/cmdline" ] || continue
    _args=$(tr '\0' '\n' < "$d/cmdline" 2>/dev/null | head -2)
    while IFS= read -r _a; do
      case "$_a" in */scripts/supervisor.sh) echo "${d#/proc/}"; return 0 ;; esac
    done <<EOF
$_args
EOF
  done
  return 1
}

# netwatch：网络切换监听（学 box4magisk 的 net.inotify）
netwatch_pid() {
  [ -f "$RUNDIR/netwatch.pid" ] || return 1
  _np=$(cat "$RUNDIR/netwatch.pid" 2>/dev/null | tr -d ' \t\r\n')
  [ -n "$_np" ] && kill -0 "$_np" 2>/dev/null && { echo "$_np"; return 0; }
  return 1
}

ensure_netwatch() {
  [ -n "$(netwatch_pid)" ] && return 0
  [ -f "$MODDIR/scripts/netwatch.sh" ] || return 1
  nohup sh "$MODDIR/scripts/netwatch.sh" >/dev/null 2>&1 &
  i=0
  while [ $i -lt 10 ]; do
    sleep 1
    [ -n "$(netwatch_pid)" ] && return 0
    i=$((i+1))
  done
  return 1
}

# netwatch：网络切换监听（学 box4magisk 的 net.inotify）
netwatch_pid() {
  [ -f "$RUNDIR/netwatch.pid" ] || return 1
  _np=$(cat "$RUNDIR/netwatch.pid" 2>/dev/null | tr -d ' 	
')
  [ -n "$_np" ] && kill -0 "$_np" 2>/dev/null && { echo "$_np"; return 0; }
  return 1
}

ensure_netwatch() {
  [ -n "$(netwatch_pid)" ] && return 0
  [ -f "$MODDIR/scripts/netwatch.sh" ] || return 1
  nohup sh "$MODDIR/scripts/netwatch.sh" >/dev/null 2>&1 &
  i=0
  while [ $i -lt 10 ]; do sleep 1; [ -n "$(netwatch_pid)" ] && return 0; i=$((i+1)); done
  return 1
}

ensure_supervisor() {
  [ -n "$(sup_pid)" ] && return 0
  if command -v setsid >/dev/null 2>&1; then
    setsid sh "$MODDIR/scripts/supervisor.sh" >/dev/null 2>&1 &
  else
    nohup sh "$MODDIR/scripts/supervisor.sh" >/dev/null 2>&1 &
  fi
  i=0
  while [ $i -lt 10 ]; do
    sleep 1
    [ -n "$(sup_pid)" ] && return 0
    i=$((i+1))
  done
  return 1
}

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
