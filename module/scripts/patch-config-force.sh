#!/system/bin/sh
# ============================================================
# patch-config-force.sh —— 给现有 config.json 补上常驻的 force 入站与路由规则
#   （不依赖 WebUI / WebView，纯 shell；改完用 sing-box check 校验，失败自动回滚）
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh

[ -f "$CONF" ] || { echo "ERR: 没有 config.json"; exit 1; }
if grep -q '"tag"[[:space:]]*:[[:space:]]*"tproxy-force"' "$CONF" 2>/dev/null; then
  echo "OK: 配置里已经有 force 入站，无需修改"
  exit 0
fi
if grep -q '"type"[[:space:]]*:[[:space:]]*"tun"' "$CONF" 2>/dev/null; then
  echo "OK: TUN 模式不需要 force 入站（TUN 走 uid 匹配）"
  exit 0
fi

FP=$(force_port)
BAK="$CONF.bak.$(date +%s)"
cp -f "$CONF" "$BAK" || { echo "ERR: 备份失败"; exit 1; }

TMP="$CONF.new.$$"
awk -v port="$FP" '
  # 1) 在 inbounds 数组开头插入 force 入站
  /^[ \t]*"inbounds": \[/ {
    print
    print "    {\"type\": \"tproxy\", \"tag\": \"tproxy-force\", \"listen\": \"::\", \"listen_port\": " port ", \"network\": [\"tcp\", \"udp\"]},"
    next
  }
  # 2) 在 route.rules 开头插入 inbound 规则（用 default_domain_resolver 定位 route 段）
  /"default_domain_resolver"/ { inroute = 1 }
  inroute && /^[ \t]*"rules": \[/ {
    print
    print "        {\"inbound\": [\"tproxy-force\"], \"outbound\": \"proxy\"},"
    inroute = 0
    next
  }
  { print }
' "$CONF" > "$TMP" || { echo "ERR: 改写失败"; rm -f "$TMP"; exit 1; }

# 校验：必须能通过 sing-box 自己的检查，否则回滚
if ! "$BIN" check -c "$TMP" >"$RUNDIR/patchcheck.log" 2>&1; then
  echo "ERR: 改写后的配置校验失败，已回滚：$(tail -1 "$RUNDIR/patchcheck.log")"
  rm -f "$TMP"
  exit 1
fi

mv -f "$TMP" "$CONF"
log "patch-config-force: 已补 force 入站(端口 $FP)，备份 $BAK"
echo "OK: 已补 force 入站（端口 $FP），原配置备份在 $(basename "$BAK")"
