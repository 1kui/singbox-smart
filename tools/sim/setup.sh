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
node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync("module/config/settings.json","utf8"));s.routing.app_proxy=[10123,10124];s.routing.app_direct=[10145];fs.writeFileSync(process.argv[1],JSON.stringify(s,null,2))' "$DATA/settings.json"
# 像 WebUI 那样同时生成 runtime.env（脚本端只读它，不解析 JSON）
node -e '
const fs=require("fs");require("./module/webroot/gen.js");
const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
fs.writeFileSync(process.argv[2], globalThis.SBGen.buildRuntimeEnv(s));
' "$DATA/settings.json" "$DATA/runtime.env"
echo 0 > "$ROOT/fakeproc/ipv6/conf/all/disable_ipv6"
cp "$(dirname "$0")/iptables_stub.sh" "$BIN/iptables"
cp "$(dirname "$0")/ip_stub.sh" "$BIN/ip"
cat > "$BIN/sing-box" <<'EOF'
#!/bin/bash
case "$1" in
  version) echo "sing-box version 1.14.9"; exit 0 ;;
  check)   [ "${SIM_CHECK_OK:-1}" = 1 ] && exit 0 || { echo "FATAL decode config at test.json: bad"; exit 1; } ;;
  run)     if [ "${SIM_RUN_OK:-1}" = 1 ]; then sleep 300 & wait; else echo "FATAL start inbound: operation not permitted" >&2; exit 1; fi ;;
esac
exit 0
EOF
# setsid 桩：容器里真 setsid 会 detach，测试期进程会被环境回收；这里直接 exec 保持可控
printf '#!/bin/sh\n# 模拟真 setsid：脱离父进程后自己退出（容器里真 setsid 会被环境回收）\nnohup "$@" >/dev/null 2>&1 &\nexit 0\n' > "$BIN/setsid"
printf '#!/bin/bash\necho "1"\n' > "$BIN/getprop"
printf '#!/bin/bash\nexit 0\n' > "$BIN/ping"
printf '#!/bin/bash\nexit 0\n' > "$BIN/sysctl"
printf '#!/bin/bash\nexit 0\n' > "$BIN/pkill"
chmod +x "$BIN"/*
cp "$BIN/sing-box" "$MOD/bin/sing-box"; chmod +x "$MOD/bin/sing-box"
echo "$ROOT"
