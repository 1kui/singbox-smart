#!/system/bin/sh
D=/data/adb/modules/singbox-smart/scripts
sh "$D/off.sh" >/dev/null 2>&1
sleep 1
sh "$D/on.sh"
