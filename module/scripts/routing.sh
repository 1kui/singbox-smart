#!/system/bin/sh
# ============================================================
# routing.sh —— 流量接管
#   模式 A：TPROXY（iptables legacy + 策略路由）—— 默认推荐
#   模式 B：TUN（sing-box 自己做 auto_route）
# 关键约定（来自 box4magisk / box_for_magisk 的实战写法）：
#   * fwmark 用高位单 bit 0x1000000，避开 netd 占用的低 16 位网络 ID
#   * ip rule pref 20000，避开 Android 内置 9000/10000~19999
#   * OUTPUT 只打标 → 策略路由把包送回 lo → PREROUTING 里 TPROXY
#   * conntrack --ctdir REPLY 必须 ACCEPT，否则回程包被打环
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh

IPT=iptables
IP6T=ip6tables
CH_PRE=SBX_PRE       # mangle PREROUTING：TPROXY
CH_OUT=SBX_OUT       # mangle OUTPUT：打标
CH_Q=SBX_QUIC        # filter OUTPUT：禁 QUIC
MARK=0x1000000/0x1000000   # 必须带掩码：只置第 24 位，不抹掉 netd 打的低 16 位网络 ID
FMARK=0x2000000/0x2000000  # 第 25 位 = “这个包属于强制走代理的 App”
FULLMARK=0x3000000/0x3000000
TABLE=10001
PREF=15900

PRIVATE_NETS="0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4 255.255.255.255/32"

# ---------- 运行时参数（优先 runtime.env；缺失才退回 JSON 文本解析）----------
sget() {
  # 显式映射，不用 eval，键名一目了然
  case "$1" in
    tproxy_port) echo "${TPROXY_PORT:-17890}" ;;
    force_port)  echo "${FORCE_PORT:-17995}" ;;
    api_port)    echo "${API_PORT:-17892}" ;;
    block_quic)  if [ -n "${BLOCK_QUIC+x}" ]; then [ "$BLOCK_QUIC" = "1" ] && echo true || echo false; else jget "$SETTINGS" block_quic 2>/dev/null; fi ;;
    block_ads)   if [ -n "${BLOCK_ADS+x}" ];  then [ "$BLOCK_ADS" = "1" ] && echo true || echo false;  else jget "$SETTINGS" block_ads 2>/dev/null;  fi ;;
    *)           jget "$SETTINGS" "$1" 2>/dev/null ;;
  esac
}
# 从 settings.json 里读一个 UID 数组。注意 WebUI 写的 JSON 是多行格式
# （每个元素一行），所以先把换行压平再匹配。
list_uids_key() {
  # 首选 runtime.env 里的现成值（空格分隔，无需解析）
  case "$1" in
    app_proxy)  [ -n "${APP_PROXY+x}" ]  && { echo "$APP_PROXY";  return 0; } ;;
    app_direct) [ -n "${APP_DIRECT+x}" ] && { echo "$APP_DIRECT"; return 0; } ;;
    exclude_uids) [ -n "${APP_DIRECT+x}" ] && { echo "$APP_DIRECT"; return 0; } ;;
  esac
  # 兼容老配置：从 JSON 文本里取（仅升级过渡期会走到这里）
  [ -f "$SETTINGS" ] || return 0
  tr -d '\r\n' < "$SETTINGS" \
    | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\[\([^]]*\)\].*/\1/p" \
    | head -1 | tr -cd '0-9,' | tr ',' ' '
}
list_uids()     { list_uids_key app_direct; }
list_uids_proxy() { list_uids_key app_proxy; }
tproxy_port() { _p=$(sget tproxy_port); [ -n "$_p" ] && echo "$_p" || echo 17890; }
force_port()  { _p=$(sget force_port);  [ -n "$_p" ] && echo "$_p" || echo 17995; }

has_tproxy() {
  "$IPT" -t mangle -N __sbprobe 2>/dev/null
  if "$IPT" -t mangle -A __sbprobe -p tcp -j TPROXY --on-port 1 --tproxy-mark 0x1 2>/dev/null; then _r=0; else _r=1; fi
  "$IPT" -t mangle -F __sbprobe 2>/dev/null; "$IPT" -t mangle -X __sbprobe 2>/dev/null
  return $_r
}

tun_node_ok() {
  [ -e /dev/net/tun ] && return 0
  if [ -e /dev/tun ]; then
    mkdir -p /dev/net 2>/dev/null; ln -sf /dev/tun /dev/net/tun 2>/dev/null
    [ -e /dev/net/tun ] && return 0
  fi
  return 1
}

write_statefw() { echo "$1" > "$RUNDIR/fw" 2>/dev/null; }

# ---------- 策略路由 ----------
# 清掉本模块可能留下的所有规则/路由（不同 iproute2/toybox 语法宽容度不一，多路兜底）
iprule_purge() {
  ip rule del fwmark $MARK table $TABLE 2>/dev/null
  ip rule del fwmark ${MARK%%/*} table $TABLE 2>/dev/null
  ip rule del fwmark $MARK 2>/dev/null
  # 兜底：按 pref 删掉任何指向本表号的规则（不依赖 fwmark 写法）
  ip rule show 2>/dev/null | grep -F "$TABLE" | while read -r ln; do
    _p=$(printf '%s' "$ln" | sed 's/:.*//' | tr -d ' ')
    case "$_p" in ''|*[!0-9]*) continue ;; esac
    ip rule del pref "$_p" 2>/dev/null && log "purge: 删除残留规则 pref=$_p"
  done
  ip route flush table $TABLE 2>/dev/null
}

iprule_up() {
  iprule_purge

  # 加法也做多路兜底：不同实现支持的写法不一样
  ip rule add fwmark $MARK table $TABLE pref $PREF 2>/dev/null \
    || ip rule add fwmark $MARK table $TABLE 2>/dev/null \
    || ip rule add fwmark ${MARK%%/*} table $TABLE pref $PREF 2>/dev/null \
    || log "ip rule add 三种写法都失败"

  ip route add local 0.0.0.0/0 dev lo table $TABLE 2>/dev/null \
    || ip route add local default dev lo table $TABLE 2>/dev/null \
    || log "ip route add 两种写法都失败"

  # 自检：不解析具体输出格式，只认表号在不在（lookup 10001 / table 10001 都算）
  _okr=0; ip rule show 2>/dev/null | grep -qF "$TABLE" && _okr=1
  _okt=0; ip route show table $TABLE 2>/dev/null | grep -q "dev lo" && _okt=1
  if [ "$_okr" = 0 ] || [ "$_okt" = 0 ]; then
    log "自检失败 rule=$_okr route=$_okt"
    log "ip rule show: $(ip rule show 2>/dev/null | head -25 | tr '\n' '|')"
    log "ip route show table $TABLE: $(ip route show table $TABLE 2>/dev/null | tr '\n' '|')"
    return 1
  fi
  log "iprule: $(ip rule show 2>/dev/null | grep -c .) rules, table $TABLE=$(ip route show table $TABLE 2>/dev/null | head -1)"
}
iprule_down() {
  iprule_purge
}

# ---------- iptables ----------
fw_up() {
  _tp=$1
  _uids=$(list_uids)              # 强制直连 App
  _uids_p=$(list_uids_proxy)      # 强制走代理 App

  # PREROUTING 链
  _unjump "-t mangle" PREROUTING $CH_PRE
  "$IPT" -t mangle -F $CH_PRE 2>/dev/null; "$IPT" -t mangle -X $CH_PRE 2>/dev/null
  "$IPT" -t mangle -N $CH_PRE || return 1
  "$IPT" -t mangle -A $CH_PRE -m conntrack --ctdir REPLY -j ACCEPT
  for n in $PRIVATE_NETS; do "$IPT" -t mangle -A $CH_PRE -d $n -j RETURN; done
  # 属于“强制走代理”App 的包（带第 25 位）投到另一个 tproxy 口
  _fp=$(force_port)
  if [ -n "$(list_uids_proxy)" ]; then
    if "$IPT" -t mangle -A $CH_PRE -m mark --mark $FMARK -p tcp -j TPROXY --on-port "$_fp" --tproxy-mark $MARK 2>/dev/null; then
      log "强制代理规则已装：tcp → force 口 $_fp"
    else
      log "!! 强制代理 tcp 规则安装失败（force 口 $_fp）"
    fi
    "$IPT" -t mangle -A $CH_PRE -m mark --mark $FMARK -p udp -j TPROXY --on-port "$_fp" --tproxy-mark $MARK 2>/dev/null \
      || log "!! 强制代理 udp 规则安装失败"
  fi
  "$IPT" -t mangle -A $CH_PRE -p tcp -j TPROXY --on-port "$_tp" --tproxy-mark $MARK || return 1
  "$IPT" -t mangle -A $CH_PRE -p udp -j TPROXY --on-port "$_tp" --tproxy-mark $MARK || return 1
  "$IPT" -t mangle -I PREROUTING -j $CH_PRE || return 1

  # OUTPUT 链：打标（真正的“本机流量”入口）
  _unjump "-t mangle" OUTPUT $CH_OUT
  "$IPT" -t mangle -F $CH_OUT 2>/dev/null; "$IPT" -t mangle -X $CH_OUT 2>/dev/null
  "$IPT" -t mangle -N $CH_OUT || return 1
  "$IPT" -t mangle -A $CH_OUT -m mark --mark $MARK -j RETURN
  "$IPT" -t mangle -A $CH_OUT -o lo -j RETURN
  "$IPT" -t mangle -A $CH_OUT -m owner --uid-owner 0 -j RETURN          # sing-box 自己（root）
  # 先处理“强制直连”的 App：根本不让它们进 sing-box
  for u in $_uids; do
    case "$u" in ''|*[!0-9]*) continue ;; esac
    "$IPT" -t mangle -A $CH_OUT -m owner --uid-owner "$u" -j RETURN
  done
  # 再处理“强制走代理”的 App：额外打第 25 位，PREROUTING 会把它们投到 force 口
  for u in $_uids_p; do
    case "$u" in ''|*[!0-9]*) continue ;; esac
    "$IPT" -t mangle -A $CH_OUT -m owner --uid-owner "$u" -j MARK --set-xmark $FULLMARK
  done
  # 动态把本机所有 IPv4 加进 bypass（学 box4magisk 的 net.inotify）：
  # 否则「本机IP → 本机IP」的流量会回到 tproxy 自己打环，换网后表现为断网
  for n in $(ip -4 addr show 2>/dev/null | sed -n 's/.*inet \([0-9.]*\)\/.*/\1/p' | grep -v '^127\.'); do
    "$IPT" -t mangle -A $CH_OUT -d "$n" -j RETURN 2>/dev/null
    "$IPT" -t mangle -A $CH_PRE -d "$n" -j RETURN 2>/dev/null
  done
  for n in $PRIVATE_NETS; do "$IPT" -t mangle -A $CH_OUT -d $n -j RETURN; done
  "$IPT" -t mangle -A $CH_OUT -j MARK --set-xmark $MARK || return 1   # 0x1000000/0x1000000：只置位
  "$IPT" -t mangle -I OUTPUT -j $CH_OUT || return 1

  # 防回环：核心自己打 tproxy 端口必须被拒（否则自连自）
  "$IPT" -A OUTPUT -d 127.0.0.1 -p tcp -m owner --uid-owner 0 --dport "$_tp" -j REJECT 2>/dev/null

  # QUIC 阻断（可选）：让 443 强制回落 TCP，避免部分网络 UDP 不通时卡顿
  # QUIC（UDP/443）：只拒“走代理的流量”，拿 fakeip 段当标记。
  #   - 代理侧 UDP 常是黑洞（包有去无回）→ App 死等自己退避超时才回落，表现为“十几秒”
  #   - 内核层回 ICMP 能让它【立刻】回落 TCP
  #   - 国内直连流量不该被牵连，所以只按 fakeip 目标段拒绝，保留原生 QUIC
  if [ "$(sget block_quic)" = "true" ] || [ "$(sget block_quic)" = "1" ]; then
    _unjump "" OUTPUT $CH_Q
    "$IPT" -F $CH_Q 2>/dev/null; "$IPT" -X $CH_Q 2>/dev/null
    "$IPT" -N $CH_Q 2>/dev/null
    "$IPT" -A $CH_Q -p udp -d 198.18.0.0/15 -j REJECT --reject-with icmp-port-unreachable 2>/dev/null
    "$IPT" -I OUTPUT -j $CH_Q 2>/dev/null
    "$IP6T" -D OUTPUT -p udp -d fc00::/18 -j REJECT 2>/dev/null
    "$IP6T" -I OUTPUT -p udp -d fc00::/18 -j REJECT 2>/dev/null
  fi

  echo 1 > /proc/sys/net/ipv4/ip_forward 2>/dev/null
  write_statefw "1"
  log "iptables up: pre/out 已挂载, tproxy port=$_tp, force port=$_fp, 直连 uids=[$_uids], 强制代理 uids=[$_uids_p]"
  return 0
}

_unjump() {   # 循环删光所有同名跳转，否则 -X 报 chain is referenced，下次 -N 直接失败
  while "$IPT" $1 -D "$2" -j "$3" 2>/dev/null; do :; done
}

fw_down() {
  _unjump "-t mangle" OUTPUT $CH_OUT
  _unjump "-t mangle" PREROUTING $CH_PRE
  _unjump "" OUTPUT $CH_Q
  "$IPT" -t mangle -F $CH_OUT 2>/dev/null; "$IPT" -t mangle -X $CH_OUT 2>/dev/null
  "$IPT" -t mangle -D PREROUTING -j $CH_PRE 2>/dev/null
  "$IPT" -t mangle -F $CH_PRE 2>/dev/null; "$IPT" -t mangle -X $CH_PRE 2>/dev/null
  "$IPT" -D OUTPUT -j $CH_Q 2>/dev/null
  "$IPT" -F $CH_Q 2>/dev/null; "$IPT" -X $CH_Q 2>/dev/null
  "$IP6T" -D OUTPUT -p udp -d fc00::/18 -j REJECT 2>/dev/null
  _tp=$(tproxy_port)
  "$IPT" -D OUTPUT -d 127.0.0.1 -p tcp -m owner --uid-owner 0 --dport "$_tp" -j REJECT 2>/dev/null
  iprule_down
  write_statefw "0"
  return 0
}

# ---------- IPv6 ----------
ipv6_down() {
  for k in /proc/sys/net/ipv6/conf/*/disable_ipv6; do echo 1 > "$k" 2>/dev/null; done
  ip -6 rule del unreachable pref 100 2>/dev/null
  ip -6 rule add unreachable pref 100 2>/dev/null
  log "IPv6 已禁用"
}
ipv6_up() {
  for k in /proc/sys/net/ipv6/conf/*/disable_ipv6; do echo 0 > "$k" 2>/dev/null; done
  ip -6 rule del unreachable pref 100 2>/dev/null
  log "IPv6 已恢复"
}

fw_cleanup_all() { fw_down; fw_down; }
