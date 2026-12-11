#!/system/bin/sh
D=/data/adb/modules/singbox-smart/scripts
sh "$D/stop.sh" >/dev/null 2>&1
sleep 0.5
sh "$D/start.sh"
