#!/system/bin/sh
# ============================================================
# appdiag.sh —— 按应用分流排障（哪个环节断了，一眼看出）
#   su -c 'sh /data/adb/modules/singbox-smart/scripts/appdiag.sh [uid]'
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh
U="${1:-}"

echo "===== 1. 设置里的应用名单 ====="
echo "app_proxy (强制走代理): [$(list_uids_key app_proxy)]"
echo "app_direct(强制直连)  : [$(list_uids_key app_direct)]"
echo "exclude_uids(旧字段)  : [$(list_uids_key exclude_uids)]"
echo
echo "===== 2. 生成的 config.json 里有没有 force 入站 ====="
if [ -f "$CONF" ]; then
  echo "inbound 类型/端口："
  # 注意：toybox 的 grep 不支持 GNU 的 \| ，也没有 paste —— 只做精确前缀匹配
  grep -o -e '"tag": "tproxy[^"]*"' -e '"tag": "tun[^"]*"' "$CONF" 2>/dev/null | head -4
  grep -o -e '"listen_port": [0-9]*' "$CONF" 2>/dev/null | head -4
  if grep -q 'tproxy-force' "$CONF"; then echo "✅ 有 tproxy-force 入站"; else echo "❌ 没有 tproxy-force 入站 → 名单没进配置（保存时没勾上/没写入）"; fi
  if grep -q '"inbound"[[:space:]]*:[[:space:]]*\[[^]]*tproxy-force' "$CONF"; then echo "✅ 有 inbound=tproxy-force → proxy 的路由规则"; else echo "❌ 缺 inbound 路由规则"; fi
  echo "当前 force 端口=$(force_port) 主端口=$(tproxy_port)"
else
  echo "❌ 没有 config.json"
fi
echo
echo "===== 3. iptables 里的按应用规则 ====="
echo "-- mangle OUTPUT（打标/豁免）--"
iptables -t mangle -S $CH_OUT 2>/dev/null | grep -E "uid-owner|set-xmark" | head -12
echo "-- mangle PREROUTING（按第25位投 force 口）--"
iptables -t mangle -S $CH_PRE 2>/dev/null | grep -E "2000000|TPROXY" | head -8
echo "-- filter OUTPUT（QUIC 阻断链）--"
iptables -S $CH_Q 2>/dev/null | head -5
if [ -n "$U" ]; then
  echo "-- 针对 uid $U --"
  iptables -t mangle -S $CH_OUT 2>/dev/null | grep "uid-owner $U" || echo "❌ $U 不在任何规则里（名单没生效）"
fi
echo
echo "===== 4. 核心与路由状态 ====="
echo "sing-box pid=$(sb_pid 2>/dev/null)"
echo "主端口 $(tproxy_port): $(sb_port_open "$(tproxy_port)" && echo LISTEN || echo CLOSED)"
echo "force 端口 $(force_port): $(sb_port_open "$(force_port)" && echo LISTEN || echo CLOSED)"
ip rule show 2>/dev/null | grep -F "$TABLE" || echo "❌ 没有 table $TABLE 的规则"
ip route show table $TABLE 2>/dev/null
echo
echo "===== 5. 最近日志（force 入站 / 报错）====="
if [ -f "$LOGF" ]; then
  grep -E "tproxy-force|ERROR|FATAL" "$LOGF" 2>/dev/null | tail -12
  echo "-- 各入站连接计数 --"
  echo "tproxy-in   : $(grep -c 'inbound/tproxy\[tproxy-in\]' "$LOGF" 2>/dev/null)"
  echo "tproxy-force: $(grep -c 'inbound/tproxy\[tproxy-force\]' "$LOGF" 2>/dev/null)"
  echo "经 proxy 出站 : $(grep -c "outbound/[a-z0-9]*\[proxy\]" "$LOGF" 2>/dev/null)"
  echo "经 direct 出站: $(grep -c "outbound/[a-z0-9]*\[direct\]" "$LOGF" 2>/dev/null)"
else
  echo "没有 sing-box.log"
fi
echo
echo "===== 6. 这个 App 的 socket 归属（验证 uid 对不对）====="
if [ -n "$U" ]; then
  echo "uid $U 的进程:"
  for d in /proc/[0-9]*; do
    [ -r "$d/status" ] || continue
    u=$(sed -n 's/^Uid:[[:space:]]*//p' "$d/status" 2>/dev/null | head -1 | awk '{print $1}')
    [ "$u" = "$U" ] || continue
    echo "  pid ${d#/proc/} : $(tr '\0' ' ' < "$d/cmdline" 2>/dev/null | cut -c1-80)"
  done | head -5
fi
echo "===== done ====="
