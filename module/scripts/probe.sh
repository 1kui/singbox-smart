#!/system/bin/sh
# 探测本机能力，供 WebUI 选择引擎
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh
tk=0; tn=0
has_tproxy && tk=1
tun_node_ok && tn=1
rec=tun                        # 默认推荐 TUN：实测 App 兼容性最好
[ "$tn" = 0 ] && [ "$tk" = 1 ] && rec=tproxy
echo "tproxy=$tk"
echo "tun=$tn"
echo "recommend=$rec"
echo "kernel=$(uname -r)"
echo "iptables=$($IPT --version 2>&1 | head -1)"
