#!/system/bin/sh
# 更新 geo 规则库（sing-geosite / sing-geoip 的 rule-set 分支）
. /data/adb/modules/singbox-smart/scripts/common.sh
R=$DATA_DIR/rules
mkdir -p "$R"
ok=0
for pair in "sing-geosite:geosite-cn" "sing-geoip:geoip-cn"; do
  repo=${pair%%:*}; name=${pair##*:}
  url="https://raw.githubusercontent.com/SagerNet/$repo/rule-set/$name.srs"
  tmp="$R/$name.srs.new"
  if dl_file "$url" "$tmp"; then
    # 校验 srs 魔数 "SRS"
    if [ "$(head -c 3 "$tmp" 2>/dev/null)" = "SRS" ] && [ "$(wc -c < "$tmp")" -gt 1000 ]; then
      mv -f "$tmp" "$R/$name.srs"; ok=$((ok+1)); log "规则已更新 $name ($(wc -c < "$R/$name.srs") B)"
    else
      rm -f "$tmp"; log "规则校验失败 $name"
    fi
  else
    log "规则下载失败 $name"
  fi
done
[ "$ok" = 2 ] && echo "OK: 规则已更新" || { echo "ERR: $ok/2 成功"; exit 1; }
