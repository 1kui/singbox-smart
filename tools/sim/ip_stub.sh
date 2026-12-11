#!/bin/bash
# 有状态的 ip 桩：rule/route 的增删查都能对上，用来验证 iprule_up 的自检逻辑
LOG="${SIM_IP_LOG:-/dev/null}"
RS="${SIM_IP_RULES:-/dev/null}"
RT="${SIM_IP_ROUTES:-/dev/null}"
echo "ip $*" >> "$LOG"
args="$*"
table_of() { echo "$args" | sed -n 's/.*table \([0-9A-Za-z_]*\).*/\1/p' | head -1; }
case "$1 $2" in
  "rule show")
    echo "0:	from all lookup local"
    [ -s "$RS" ] && while read -r ln; do echo "$ln"; done < "$RS"
    exit 0 ;;
  "rule add")
    t=$(table_of); p=$(echo "$args" | sed -n 's/.*pref \([0-9]*\).*/\1/p' | head -1)
    echo "${p:-10000}:	from all fwmark 0x1000000/0x1000000 lookup $t" >> "$RS"; exit 0 ;;
  "rule del")
    t=$(table_of)
    if grep -q "lookup $t" "$RS" 2>/dev/null; then
      awk -v t="$t" 'BEGIN{d=0} {if(!d && index($0,"lookup " t)){d=1;next} print}' "$RS" > "$RS.tmp" && mv "$RS.tmp" "$RS"
      exit 0
    fi
    echo "RTNETLINK answers: No such file or directory" >&2; exit 2 ;;
  "route add")
    t=$(table_of); shift 2; echo "$*" >> "$RT.$t"; exit 0 ;;
  "route flush")
    t=$(table_of); rm -f "$RT.$t"; exit 0 ;;
  "route show")
    t=$(table_of)
    if [ "$2" = show ] && [ -n "$t" ]; then cat "$RT.$t" 2>/dev/null; exit 0; fi
    echo "local default dev lo scope host"; exit 0 ;;
esac
exit 0
