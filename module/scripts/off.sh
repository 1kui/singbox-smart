#!/system/bin/sh
# 关代理：改标记让 supervisor 收工；守护不在就直接停
. /data/adb/modules/singbox-smart/scripts/common.sh
echo 0 > "$DATA_DIR/enabled"
# 停就别等守护轮询了，立刻自己收工（守护看到 enabled=0 也不会再拉起）
sh "$MODDIR/scripts/stop.sh"
i=0
while [ $i -lt 5 ]; do
  sb_running || { echo "OK: stopped"; exit 0; }
  sleep 1; i=$((i+1))
done
sh "$MODDIR/scripts/stop.sh"
