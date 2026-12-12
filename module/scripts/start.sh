#!/system/bin/sh
# 启动 sing-box + 接管流量
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh

STATE=$RUNDIR/state
fail() {
  log "start 失败: $*"
  fw_down 2>/dev/null
  [ -f "$RUNDIR/ipv6_off" ] && { ipv6_up 2>/dev/null; rm -f "$RUNDIR/ipv6_off"; }
  { echo "running=0"; echo "engine=$1"; echo "err=$2"; echo "kernel=$(uname -r)"; echo "version=$($BIN version 2>/dev/null | head -1)"; } > "$STATE"
  echo "ERR: $2"
  drop_lock
  exit 1
}

take_lock || { echo "另一个操作正在进行"; exit 0; }

if sb_running; then
  log "已在运行 (pid $(sb_pid))，跳过"
  echo "OK: already running"
  drop_lock; exit 0
fi

[ -x "$BIN" ] || fail "-" "sing-box 二进制不存在或不可执行: $BIN"
[ -f "$CONF" ] || fail "-" "缺少配置文件 $CONF（请先在 Nova 模块里打开 WebUI 保存一次）"

# 配置校验：热更新路径（apply.sh）会跳过以省 ~100ms，sing-box 自己启动时也会校验
if [ "${SBC_SKIP_CHECK:-0}" != "1" ]; then
  if ! "$BIN" check -c "$CONF" > "$RUNDIR/check.log" 2>&1; then
    log "$(cat "$RUNDIR/check.log")"
    fail "-" "配置校验失败: $(tail -1 "$RUNDIR/check.log")"
  fi
fi

# 配置版本闸门：旧版生成器产出的 config.json 可能带已废弃字段（如 DNS detour），
# 会让 sing-box 直接 FATAL。与其让用户猜，不如明确要求重建。
GV=$(cat "$DATA_DIR/genver" 2>/dev/null)
if [ "$GV" != "3" ]; then
  fail "-" "配置由旧版本生成（genver=${GV:-无}）：打开 WebUI 会自动重建，或点一次「保存」"
fi

# 自愈：名单非空但配置缺 force 入站（旧配置）→ 启动前自动补上
if [ -n "$(list_uids_key app_proxy)" ] && ! grep -q '"tag"[[:space:]]*:[[:space:]]*"tproxy-force"' "$CONF" 2>/dev/null; then
  log "start: 名单非空但配置缺 force 入站，自动补"
  sh "$MODDIR/scripts/patch-config-force.sh" >>"$SERVICELOG" 2>&1
fi

# 配置里的入站类型决定引擎
ENGINE=tproxy
grep -q '"type"[[:space:]]*:[[:space:]]*"tun"' "$CONF" && ENGINE=tun

rotate_log
log "=== start engine=$ENGINE ==="

if [ "$ENGINE" = tproxy ]; then
  has_tproxy || fail tproxy "本机 iptables 不支持 TPROXY，请改用 TUN 模式（WebUI→状态→工作模式）"
  _tp=$(tproxy_port)
  iprule_up || { iprule_down; fail tproxy "策略路由设置失败：ip rule / ip route 没生效（见 logs/service.log）"; }
  fw_up "$_tp" || { fw_down; fail tproxy "iptables 规则设置失败"; }
else
  tun_node_ok || fail tun "找不到 /dev/tun，无法使用 TUN 模式"
fi

# IPv6 策略：默认全开（双栈 fakeip 已能让 v6 正常走代理）。
# 历史教训：把 v6 静默丢掉会让双栈 App 等超时，表现为“十几秒才加载”。
# 仅当用户在设置里显式写 ipv6=false 时才整栈禁用（不推荐，仅救急用）。
if [ "$(jget "$SETTINGS" ipv6)" = "false" ] && [ "$(sget_keep_v6 2>/dev/null)" != "1" ]; then
  ipv6_down; IPV6_OFF=1; : > "$RUNDIR/ipv6_off"
fi

# 启动 sing-box（root 运行；日志走配置文件 output）
# setsid 起独立会话：避免 WebUI 那侧的 shell 退出后把子进程一起带走
rm -f "$PIDF"
if command -v setsid >/dev/null 2>&1; then
  setsid "$BIN" run -c "$CONF" >/dev/null 2>>"$LOGDIR/stderr.log" &
else
  nohup "$BIN" run -c "$CONF" >/dev/null 2>>"$LOGDIR/stderr.log" &
fi
_WRAP=$!
# 就绪判定：轮询到“进程在 + 端口在听”就立刻继续（典型 100~200ms），不再固定 sleep 2
_ok=0
i=0
while [ $i -lt 80 ]; do          # 80 × 50ms ≈ 4s 上限
  if sb_running; then
    if [ "$ENGINE" = "tun" ] || sb_port_open "$_tp"; then _ok=1; break; fi
  fi
  # 注意：不要因为包装进程（setsid）已退出就提前 break ——
  # setsid 可能 fork，包装进程退出时子进程还没 exec 完，会误判失败。
  _sl; i=$((i+1))
done
[ "_ok" = "$_ok" ] && [ "$_ok" = 0 ] && log "就绪等待超时（${ENGINE}），继续按进程判定"
# $! 可能是 setsid 包装进程（setsid 在特定情况下会 fork），
# 必须按 /proc 里的真实 cmdline 找 sing-box 本体，否则 stop.sh 会杀错人、留下孤儿进程。
PID=$(sb_pid 2>/dev/null)
if [ -z "$PID" ]; then
  _e=$(tail -3 "$LOGDIR/stderr.log" 2>/dev/null | tr '\n' ' ')
  fail "$ENGINE" "sing-box 启动即退出: $_e"
fi
echo "$PID" > "$PIDF"
[ "$IPV6_OFF" = 1 ] && log "IPv6 已禁用"

{
  echo "running=1"
  echo "pid=$PID"
  echo "engine=$ENGINE"
  echo "since=$(date '+%m-%d %H:%M')"
  echo "kernel=$(uname -r)"
  echo "version=$("$BIN" version 2>/dev/null | head -1 | sed 's/sing-box version //')"
} > "$STATE"
# 崩溃自愈交给 supervisor（supervisor.sh），这里不再另起看门狗
log "watchdog pid=$(cat "$RUNDIR/watchdog.pid" 2>/dev/null)"
"$BIN" version 2>/dev/null | head -1 | sed 's/sing-box version //' > "$DATA_DIR/version.txt" 2>/dev/null
log "启动成功 pid=$PID engine=$ENGINE"
echo "OK: started pid=$PID engine=$ENGINE"
drop_lock
exit 0
