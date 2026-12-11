#!/bin/bash
set -u
ROOT="$1"; ADB="$ROOT/adb"; MOD="$ADB/modules/singbox-smart"; DATA="$ADB/singbox-smart"; BIN="$ROOT/bin"
mkdir -p "$MOD" "$DATA/run" "$DATA/logs" "$DATA/rules" "$BIN" "$ROOT/fakeproc/ipv6/conf/all" "$ROOT/dev/net" "$ROOT/tmp"
cp -a module/. "$MOD"/
find "$MOD" -name '*.sh' -print0 | xargs -0 sed -i \
  -e "s#/data/adb#$ADB#g" \
  -e "s#/data/local/tmp/sbproxy.lock#$ROOT/tmp/sbproxy.lock#g" \
  -e "s#/proc/sys/net/ipv6/conf#$ROOT/fakeproc/ipv6/conf#g" \
  -e "s#/dev/net/tun#$ROOT/dev/net/tun#g" \
  -e "s#/dev/tun#$ROOT/dev/tun#g"
cp module/config/settings.json "$DATA/settings.json"
echo 0 > "$ROOT/fakeproc/ipv6/conf/all/disable_ipv6"
cp "$(dirname "$0")/iptables_stub.sh" "$BIN/iptables"
cat > "$BIN/ip" <<'EOF'
#!/bin/bash
echo "ip $*" >> "${SIM_IP_LOG:-/dev/null}"
case "$1" in
  rule)  [ "${2:-}" = show ] && echo "0:	from all lookup local"; exit 0 ;;
  route) [ "${2:-}" = show ] && echo "local default dev lo scope host"; exit 0 ;;
esac
exit 0
EOF
cat > "$BIN/sing-box" <<'EOF'
#!/bin/bash
case "$1" in
  version) echo "sing-box version 1.14.9"; exit 0 ;;
  check)   [ "${SIM_CHECK_OK:-1}" = 1 ] && exit 0 || { echo "FATAL decode config at test.json: bad"; exit 1; } ;;
  run)     if [ "${SIM_RUN_OK:-1}" = 1 ]; then sleep 300 & wait; else echo "FATAL start inbound: operation not permitted" >&2; exit 1; fi ;;
esac
exit 0
EOF
printf '#!/bin/bash\necho "1"\n' > "$BIN/getprop"
printf '#!/bin/bash\nexit 0\n' > "$BIN/ping"
printf '#!/bin/bash\nexit 0\n' > "$BIN/sysctl"
printf '#!/bin/bash\nexit 0\n' > "$BIN/pkill"
chmod +x "$BIN"/*
cp "$BIN/sing-box" "$MOD/bin/sing-box"; chmod +x "$MOD/bin/sing-box"
echo "$ROOT"
