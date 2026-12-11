#!/system/bin/sh
# 节点连通性测试：配置校验 → clash API 延迟探测
. /data/adb/modules/singbox-smart/scripts/common.sh
[ -f "$CONF" ] || { echo "没有 config.json"; exit 1; }
if ! out=$("$BIN" check -c "$CONF" 2>&1); then
  echo "配置有误: $(printf '%s' "$out" | tail -2 | tr '\n' ' ')"
  exit 1
fi
if ! sb_running; then echo "配置 OK；服务没在跑，先启动再测延迟"; exit 0; fi
url="http://www.gstatic.com/generate_204"
q="http://127.0.0.1:$PORT_API/proxies/proxy/delay?timeout=5000&url=$(printf '%s' "$url" | sed 's|:|%3A|g; s|/|%2F|g')"
if [ -n "$BB" ]; then res=$("$BB" wget -q -O - "$q" 2>/dev/null)
elif command -v curl >/dev/null 2>&1; then res=$(curl -s --max-time 8 "$q")
fi
case "$res" in
  *'"delay"'*) echo "配置 OK · 节点延迟 $(printf '%s' "$res" | sed -n 's/.*"delay":[[:space:]]*\([0-9]*\).*/\1/p') ms" ;;
  *'"message"'*) echo "配置 OK · 探测失败: $res" ;;
  *) echo "配置 OK · 无法通过 clash API 探测（可能未启动或端口被占）" ;;
esac
