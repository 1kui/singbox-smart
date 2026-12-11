#!/system/bin/sh
# ============================================================
# action.sh —— Nova 模块卡片上的「执行」按钮：一键开/关
# ============================================================
MODDIR=${0%/*}
[ -f "$MODDIR/scripts/common.sh" ] || MODDIR=/data/adb/modules/singbox-smart
. "$MODDIR/scripts/common.sh"
if sb_running; then
  echo "当前运行中（pid $(sb_pid)），正在停止…"
  sh "$MODDIR/scripts/stop.sh"
  echo "已停止，流量恢复直连。"
else
  echo "当前已停止，正在启动…"
  sh "$MODDIR/scripts/start.sh"
  if sb_running; then
    echo "已启动（pid $(sb_pid)）。"
  else
    echo "启动失败，详情见 WebUI→日志 / $SERVICELOG"
  fi
fi
exit 0
