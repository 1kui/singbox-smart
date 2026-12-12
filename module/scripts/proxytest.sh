#!/system/bin/sh
# ============================================================
# proxytest.sh —— 端到端测「节点到底通不通」（走 clash API，不干扰运行中的核心）
#   su -c 'sh /data/adb/modules/singbox-smart/scripts/proxytest.sh [域名]'
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh

HOST="${1:-www.instagram.com}"
API="http://127.0.0.1:$PORT_API"

echo "=== 0. 运行状态 ==="
echo "pid=$(sb_pid 2>/dev/null)  主端口=$(sb_port_open "$(tproxy_port)" && echo LISTEN || echo CLOSED)"
echo "配置里的出站："
grep -E '"type"[[:space:]]*:[[:space:]]*"(vless|vmess|trojan|shadowsocks|hysteria2|tuic|anytls|http|socks)"' "$CONF" 2>/dev/null | head -5
echo "proxy 出站 tag：$(grep -o '"tag"[[:space:]]*:[[:space:]]*"proxy"' "$CONF" 2>/dev/null | head -1)"

fetch() {
  if [ -n "$BB" ]; then "$BB" wget -q -T 8 -O - "$1" 2>/dev/null
  elif command -v curl >/dev/null 2>&1; then curl -s --max-time 8 "$1"
  fi
}

echo
echo "=== 1. clash API 是否活着 ==="
i=$(fetch "$API/version")
echo "${i:-（clash API 无响应 —— 核心可能没起或端口不对）}"

echo
echo "=== 2. 通过【节点】访问 $HOST（clash delay 测试）==="
r=$(fetch "$API/proxies/proxy/delay?timeout=8000&url=https%3A%2F%2F$HOST%2F")
case "$r" in
  *'"delay"'*) echo "✅ 节点可用，延迟 $(printf '%s' "$r" | sed -n 's/.*"delay":[[:space:]]*\([0-9]*\).*/\1/p') ms" ;;
  *'"message"'*) echo "❌ 节点失败：$r" ;;
  *) echo "❌ 无有效响应：${r:-空}" ;;
esac

echo
echo "=== 3. 通过【直连】访问（对照）==="
r2=$(fetch "$API/proxies/direct/delay?timeout=5000&url=https%3A%2F%2Fwww.baidu.com%2F")
case "$r2" in
  *'"delay"'*) echo "✅ 直连可用，延迟 $(printf '%s' "$r2" | sed -n 's/.*"delay":[[:space:]]*\([0-9]*\).*/\1/p') ms" ;;
  *) echo "（直连探测无响应，正常情况可能被规则拒绝）" ;;
esac

echo
echo "=== 4. 最近 20 条出站记录（按 tag 统计）==="
if [ -f "$LOGF" ]; then
  echo "经 proxy 出站: $(grep -c 'outbound/[a-z0-9]*\[proxy\]' "$LOGF" 2>/dev/null)"
  echo "经 direct 出站: $(grep -c 'outbound/[a-z0-9]*\[direct\]' "$LOGF" 2>/dev/null)"
  echo "被拒绝(reject): $(grep -c -e rejected -e blocked "$LOGF" 2>/dev/null)"
  grep -E 'outbound/[a-z0-9]+\[proxy\]' "$LOGF" 2>/dev/null | tail -5
fi
