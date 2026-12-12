#!/system/bin/sh
# ============================================================
# apply-rules.sh —— 只重刷 iptables / 策略路由（不重启核心、不断流）
#   改「按应用分流」名单后用它，秒级生效
# ============================================================
. /data/adb/modules/singbox-smart/scripts/common.sh
. /data/adb/modules/singbox-smart/scripts/routing.sh

if ! sb_running; then
  echo "核心未运行：改动会在下次启动时生效"
  exit 0
fi
if grep -q '"type"[[:space:]]*:[[:space:]]*"tun"' "$CONF" 2>/dev/null; then
  echo "当前是 TUN 模式：按 UID 匹配在核心侧，需重启核心（点「重启」）才生效"
  exit 0
fi
# 旧配置（v0.2.5 及以前）里可能没有 force 入站 → 规则加了也没人接
if [ -n "$(list_uids_key app_proxy)" ] && ! sb_port_open "$(force_port)"; then
  echo "ERR: force 端口 $(force_port) 没在监听（配置是旧版生成的）→ 打开 WebUI 点一次「保存并重启」重建配置"
  exit 1
fi
_tp=$(tproxy_port)
iprule_up || { echo "ERR: 策略路由失败"; exit 1; }
fw_down
fw_up "$_tp" || { echo "ERR: iptables 规则失败（见 logs/service.log）"; exit 1; }
echo "OK: 规则已刷新 直连=[$(list_uids_key app_direct)] 强制代理=[$(list_uids_key app_proxy)]"
