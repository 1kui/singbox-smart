#!/system/bin/sh
# ============================================================
# netwatch.sh —— 网络变化监听（学 box4magisk 的 net.inotify）
#   网络一切换（Wi-Fi↔流量、热点开关、IP 变更）就重建 bypass 规则，
#   否则「本机 IP 发往本机 IP」的流量会被自己 proxy 打环，表现为断网。
#   优先用 inotifyd（零延迟），没有就退化 10 秒轮询。
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh

NETWATCH_PID=$RUNDIR/netwatch.pid
echo $$ > "$NETWATCH_PID"

# 当前本机 IPv4 地址集合（排序后用于比对）
addr_sig() {
  ip -4 addr show 2>/dev/null | sed -n 's/.*inet \([0-9.]*\)\/.*/\1/p' | grep -v '^127\.' | sort | tr '\n' ' '
}

refresh() {
  log "netwatch: 网络变化 检测到 [$(addr_sig)]，重建 bypass 与规则"
  if ! sb_running; then
    # 核心没在跑：交给守护去拉，这里只记录
    log "netwatch: 核心未运行，跳过规则重建"
    return 0
  fi
  if grep -q '"type"[[:space:]]*:[[:space:]]*"tun"' "$CONF" 2>/dev/null; then
    log "netwatch: TUN 模式无需重建 iptables 规则（auto_route 自行处理）"
    return 0
  fi
  fw_down
  iprule_up
  fw_up "$(tproxy_port)"
}

# 优先 inotifyd 盯 /data/misc/net（内核网络配置目录）
INOTIFY=""
for p in /data/adb/ksu/bin/busybox /data/adb/ksud/bin/busybox /data/adb/magisk/busybox; do
  [ -x "$p" ] && "$p" inotifyd 2>&1 | head -1 | grep -qi "usage\|inotifyd" && INOTIFY=$p && break
done

if [ -n "$INOTIFY" ] && [ -d /data/misc/net ]; then
  log "netwatch: 使用 inotifyd 监听 /data/misc/net"
  # 注意：inotifyd 的回调是我们自己，靠 $1 = 事件名触发
  exec "$INOTIFY" inotifyd "$MODDIR/scripts/netwatch.sh" /data/misc/net:n 2>/dev/null
  # 如果 exec 失败，continue 轮询
fi

log "netwatch: 轮询模式（10s）"
last=$(addr_sig)
while :; do
  sleep 10
  cur=$(addr_sig)
  if [ "$cur" != "$last" ]; then
    last=$cur
    refresh
  fi
done
