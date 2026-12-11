#!/bin/bash
# 有状态的 iptables 桩：-A/-I 记录，-D 只在存在时成功（真实语义），-N/-F/-X 维护链表
LOG="${SIM_IPT_LOG:-/dev/null}"
ST="${SIM_IPT_STATE:-/dev/null}"
echo "iptables $*" >> "$LOG"
args="$*"
case "$args" in
  *"--version"*) echo "iptables v1.8.10 (legacy)"; exit 0 ;;
esac
op=""; for a in $args; do case "$a" in -A|-I|-D|-N|-F|-X|-C) op="$a"; break;; esac; done
# 取链名（-A/-I/-D 后面那个词）
chain=$(echo "$args" | sed -n 's/.*\(-\|^\)[AID] \([A-Za-z0-9_]*\).*/\2/p' | head -1)
case "$op" in
  -A|-I)
    case "$args" in
      *"TPROXY"*) [ "${SIM_TPROXY_OK:-1}" = 1 ] || { echo "iptables: No chain/target/match by that name." >&2; exit 1; } ;;
      *"owner"*)  [ "${SIM_OWNER_OK:-1}" = 1 ]  || { echo "unknown option --uid-owner" >&2; exit 1; } ;;
    esac
    echo "$chain|$args" >> "$ST"; exit 0 ;;
  -D)
    key="$chain|"
    if grep -qF -- "$key" "$ST" 2>/dev/null; then
      grep -vF -m1 -- "$key" "$ST" > "$ST.tmp" 2>/dev/null || true
      # 只删第一条匹配
      awk -v k="$key" 'BEGIN{d=0} {if(!d && index($0,k)==1){d=1;next} print}' "$ST" > "$ST.tmp" && mv "$ST.tmp" "$ST"
      exit 0
    fi
    echo "iptables: Bad rule (does a matching rule exist in that chain?)." >&2; exit 1 ;;
  -N) echo "N|$chain" >> "$ST"; exit 0 ;;
  -F|-X) exit 0 ;;
esac
exit 0
