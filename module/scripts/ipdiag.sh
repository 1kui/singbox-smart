#!/system/bin/sh
# ============================================================
# ipdiag.sh —— 策略路由/iptables 能力体检（排障用）
#   su -c 'sh /data/adb/modules/singbox-smart/scripts/ipdiag.sh'
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh

MARK=0x1000000/0x1000000
TABLE=10001
PREF=15900

echo "===== 0. 环境 ====="
echo "kernel : $(uname -r)"
echo "ip     : $(command -v ip) $(ip -V 2>&1 | head -1)"
echo "ipt    : $(iptables --version 2>&1)"
echo "singbox: $("$BIN" version 2>&1 | head -1)"
echo
echo "===== 1. 当前 ip rule（前 25 条）====="
ip rule show 2>&1 | head -25
echo
echo "===== 2. 表 $TABLE 现有路由 ====="
ip route show table $TABLE 2>&1 | head -5
echo
echo "===== 3. 三种 add 写法哪种能用 ====="
ip rule del fwmark $MARK table $TABLE 2>/dev/null
ip rule del fwmark 0x1000000 table $TABLE 2>/dev/null
_a=$(ip rule add fwmark $MARK table $TABLE pref $PREF 2>&1; echo "rc=$?")
echo "A) fwmark 带掩码+pref : $_a"
ip rule del fwmark $MARK table $TABLE 2>/dev/null
_b=$(ip rule add fwmark $MARK table $TABLE 2>&1; echo "rc=$?")
echo "B) fwmark 带掩码无pref: $_b"
ip rule del fwmark $MARK table $TABLE 2>/dev/null
_c=$(ip rule add fwmark 0x1000000 table $TABLE pref $PREF 2>&1; echo "rc=$?")
echo "C) fwmark 裸值+pref   : $_c"
ip rule del fwmark 0x1000000 table $TABLE 2>/dev/null
echo
echo "===== 4. 路由两种写法 ====="
_d=$(ip route add local 0.0.0.0/0 dev lo table $TABLE 2>&1; echo "rc=$?")
echo "D) local 0.0.0.0/0    : $_d"
ip route flush table $TABLE 2>/dev/null
_e=$(ip route add local default dev lo table $TABLE 2>&1; echo "rc=$?")
echo "E) local default      : $_e"
echo
echo "===== 5. 加完后自检 ====="
ip rule add fwmark $MARK table $TABLE pref $PREF 2>/dev/null
ip route add local 0.0.0.0/0 dev lo table $TABLE 2>/dev/null
echo "rule 中是否有 $TABLE: $(ip rule show 2>/dev/null | grep -c "$TABLE")"
echo "route 中是否有 dev lo: $(ip route show table $TABLE 2>/dev/null | grep -c 'dev lo')"
ip rule show 2>/dev/null | grep -F "$TABLE"
ip route show table $TABLE 2>/dev/null
echo
echo "===== 6. TPROXY / owner match ====="
iptables -t mangle -N __diag 2>/dev/null
iptables -t mangle -A __diag -p tcp -j TPROXY --on-port 1 --tproxy-mark 0x1 2>&1; echo "TPROXY rc=$?"
iptables -A OUTPUT -m owner --uid-owner 1000 -j ACCEPT 2>&1; echo "owner rc=$?"
iptables -D OUTPUT -m owner --uid-owner 1000 -j ACCEPT 2>/dev/null
iptables -t mangle -F __diag 2>/dev/null; iptables -t mangle -X __diag 2>/dev/null
echo
echo "===== 7. 清理（恢复原状）====="
ip rule show 2>/dev/null | grep -F "$TABLE" | while read -r ln; do
  _p=$(printf '%s' "$ln" | sed 's/:.*//' | tr -d ' ')
  case "$_p" in ''|*[!0-9]*) continue ;; esac
  ip rule del pref "$_p" 2>/dev/null && echo "已删 pref=$_p"
done
ip route flush table $TABLE 2>/dev/null && echo "表 $TABLE 已清空"
echo "===== done ====="
