#!/system/bin/sh
# 开代理：只改"用户意图"标记 + 确保守护在线，真的拉起由 supervisor 做
# （这样 sing-box 的血统是 supervisor，而不是 WebUI 的临时 shell）
. /data/adb/modules/singbox-smart/scripts/common.sh
[ -f "$CONF" ] || { echo "ERR: 还没有配置，请先在 WebUI 里保存节点"; exit 1; }
echo 1 > "$DATA_DIR/enabled"
if ! ensure_supervisor; then
  # 没有守护（例如热安装后还没重启）：退化为直接拉起
  log "on.sh: 守护进程起不来，退化为直接 start.sh（注意：面具关闭后可能被杀）"
  sh "$MODDIR/scripts/start.sh"
  exit $?
fi
i=0
while [ $i -lt 20 ]; do
  sb_running && { echo "OK: started (supervisor 托管)"; exit 0; }
  sleep 1; i=$((i+1))
done
tail -3 "$SERVICELOG" 2>/dev/null
echo "ERR: 20 秒内没起来，详见 logs/service.log"
exit 1
