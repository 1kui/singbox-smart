#!/system/bin/sh
# Y700 gen3 (TB321FU) 环境体检 —— 在有 root 的终端里跑：su -c sh /data/local/tmp/diag.sh
echo "===== 1. 基本信息 ====="
echo "uname : $(uname -r)"
echo "arch  : $(uname -m)"
echo "device: $(getprop ro.product.device) / $(getprop ro.product.vendor.model) / $(getprop ro.build.version.release) $(getprop ro.build.version.sdk)"
echo "slot  : $(getprop ro.boot.slot_suffix)  hash: $(getprop ro.boot.verifiedbootstate) locked: $(getprop ro.boot.flash.locked)"
echo "id    : $(id)"
echo "== novak/ksud =="
for b in /data/adb/ksu/bin/ksud ksud /data/adb/ksud; do [ -x "$b" ] && echo "found $b: $($b --version 2>&1 | head -2)"; done
echo
echo "===== 2. TUN 设备 ====="
ls -lL /dev/tun /dev/net/tun 2>&1
echo "-- /proc/misc tun? --"
grep -w tun /proc/misc 2>&1
echo
echo "===== 3. 用户态工具 ====="
for b in iptables ip6tables iptables-nft nft ip ss curl wget nc toybox busybox grep sed awk; do
  p=$(command -v $b 2>/dev/null) && printf '%-12s %s\n' "$b" "$p"
done
echo "-- iptables 版本/后端 --"
iptables --version 2>&1
echo "-- mangle 表现有规则条数 --"
iptables -t mangle -S 2>&1 | wc -l
echo "-- 是否支持 TPROXY target --"
iptables -t mangle -A PREROUTING -p tcp -j TPROXY --on-port 1 --tproxy-mark 1/1 2>&1 | head -3
iptables -t mangle -D PREROUTING -p tcp -j TPROXY --on-port 1 --tproxy-mark 1/1 2>/dev/null
echo "-- 是否支持 owner match --"
iptables -A OUTPUT -m owner --uid-owner 0 -j ACCEPT 2>&1 | head -2 && iptables -D OUTPUT -m owner --uid-owner 0 -j ACCEPT 2>/dev/null
echo
echo "===== 4. 内核能力 ====="
if [ -r /proc/config.gz ]; then gunzip -c /proc/config.gz | grep -E 'CONFIG_(TUN|NETFILTER_XT_TARGET_TPROXY|NETFILTER_XT_MATCH_OWNER|NF_TABLES|IP_NF_MANGLE|IPV6|NETFILTER_XT_TARGET_REDIRECT|NETFILTER_XT_MATCH_SOCKET)=' ; else echo "/proc/config.gz 不可读"; fi
echo "-- 已加载的 netfilter 模块 --"
grep -E 'tproxy|tun|xt_|nf_tables|socket' /proc/modules 2>&1 | head -20
echo "-- /lib/modules --"
ls /lib/modules/ 2>&1 | head -5
ls /lib/modules/$(uname -r)/kernel/net/netfilter 2>&1 | head -20
echo
echo "===== 5. 路由/策略路由现状（关键） ====="
echo "-- ip rule --"; ip rule show 2>&1 | head -25
echo "-- rule 条数 --"; ip rule show 2>&1 | wc -l
echo "-- 表 2022/100 是否被占 --"; ip route show table 2022 2>&1 | head -3; ip route show table 100 2>&1 | head -3
echo "-- main 表头 --"; ip route show table main 2>&1 | head -8
echo "-- 内核是否开 tproxy 相关 sysctl --"
for k in net.ipv4.ip_forward net.ipv4.conf.all.route_localnet net.ipv4.conf.all.rp_filter net.ipv4.tcp_fwmark_accept net.ipv4.conf.all.src_valid_mark; do
  p="/proc/sys/$(echo $k | tr . /)"
  echo "$k = $(cat $p 2>&1)"
done
echo
echo "===== 6. DNS / netd ====="
getprop | grep -E 'dns|net\.' | head -12
echo "-- resolv --"; cat /etc/resolv.conf 2>&1 | head -5
echo
echo "===== 7. 存储与其他代理残留 ====="
df -h /data 2>&1 | tail -2
ps -A -o NAME,ARGS 2>/dev/null | grep -iE 'clash|sing-box|mihomo|xray|v2ray|tproxy|global-proxy' | grep -v grep | head -10
echo "===== done ====="
