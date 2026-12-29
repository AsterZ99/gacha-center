#!/usr/bin/env bash
# Hermes cron（no_agent + --script）断源告警：
#   · 从 Gacha Center 拉 /api/v1/ops/alerts（连续 failStreak ≥3）
#   · 有告警 → stdout 文本，Hermes 原样投递到飞书/QQ
#   · 无告警 → 不输出任何内容（退出 0）→ Hermes 静默，不浪费消息/token
#
# 环境变量（由 Hermes cron 的 env 提供，不要写进仓库）：
#   GACHA_API_BASE  例如 https://gacha.example.com（或局域网 http://192.0.2.20:8080）
#   GACHA_TOKEN     只读/运维 token（read scope 足够）
#
# 安装位置：~/.hermes/scripts/（Hermes 只允许该目录下的脚本）
# 依赖：curl、jq
set -euo pipefail

BASE="${GACHA_API_BASE:?缺少 GACHA_API_BASE}"
TOKEN="${GACHA_TOKEN:?缺少 GACHA_TOKEN}"
STATE_FILE="${GACHA_ALERT_STATE_FILE:-$HOME/.hermes/state/gacha-center/source-alerts.json}"

resp=$(curl -fsS --max-time 10 -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/ops/alerts") || {
  echo "[source-alert] 请求 /ops/alerts 失败（网络/鉴权/5xx）" >&2
  exit 1
}

# 契约校验：只有合法的 {threshold:number, items:array} 才允许静默。
# 任何 200 但结构不符（例如 {"status":"ok"}）都必须非 0，让 Hermes 发错误告警，
# 不能因为 jq 对缺失 items 取 length=0 而误判为健康（复审反例）。
if ! printf '%s' "$resp" | jq -e '(.threshold | type == "number") and (.items | type == "array")' >/dev/null 2>&1; then
  echo "[source-alert] 响应契约不符：期望 {threshold:number, items:array}" >&2
  echo "[source-alert] 原始响应前 200 字符：$(printf '%s' "$resp" | head -c 200)" >&2
  exit 1
fi

count=$(printf '%s' "$resp" | jq -r '.items | length')
threshold=$(printf '%s' "$resp" | jq -r '.threshold')

# 空结果 = 恢复：清空活动告警状态，下一轮再失败会重新通知。
if [ "${count:-0}" -eq 0 ]; then
  mkdir -p "$(dirname "$STATE_FILE")"
  printf '{"activeKeys":[]}\n' > "$STATE_FILE.tmp"
  mv "$STATE_FILE.tmp" "$STATE_FILE"
  exit 0
fi

current=$(printf '%s' "$resp" | jq -r '.items[] | "\(.gameServerId)/\(.side)"' | sort)
previous=$(if [ -f "$STATE_FILE" ]; then jq -r '.activeKeys // [] | .[]' "$STATE_FILE" 2>/dev/null || true; fi | sort)
new_keys=$(comm -23 <(printf '%s\n' "$current" | sed '/^$/d') <(printf '%s\n' "$previous" | sed '/^$/d') || true)

# 始终记录当前活动源；只有新增断源才输出，恢复后再失败会重新出现。
mkdir -p "$(dirname "$STATE_FILE")"
printf '%s' "$current" | jq -R -s 'split("\n") | map(select(length > 0)) | {activeKeys: .}' > "$STATE_FILE.tmp"
mv "$STATE_FILE.tmp" "$STATE_FILE"

if [ -z "${new_keys:-}" ]; then
  exit 0
fi

printf '⚠️ Gacha Center 新增断源告警：%s 个源连续失败 ≥%s 轮\n' "$(printf '%s\n' "$new_keys" | sed '/^$/d' | wc -l | tr -d ' ')" "$threshold"
for key in $new_keys; do
  printf '%s' "$resp" | jq -r --arg key "$key" '.items[] | select((.gameServerId + "/" + .side) == $key) |
    "• [\(.severity)] \(.gameServerId)/\(.side)：连续失败 \(.failStreak) 轮｜\(.lastError // "未知错误")｜最后检查 \(.lastCheckedAt // "–")"'
done
printf '\n请检查源站是否改版/限流；数据不会被删除，页面显示 stale。\n'
