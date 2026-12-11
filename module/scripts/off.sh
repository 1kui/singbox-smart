#!/system/bin/sh
# 关代理：改标记让 supervisor 收工；守护不在就直接停
. /data/adb/modules/singbox-smart/scripts/common.sh
echo 0 > "$DATA_DIR/enabled"
if ensure_supervisor; then
  i=0
  while [ $i -lt 10 ]; do
    sb_running || { echo "OK: stopped"; exit 0; }
    sleep 1; i=$((i+1))
  done
fi
sh "$MODDIR/scripts/stop.sh"
