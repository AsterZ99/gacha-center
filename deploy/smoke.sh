#!/usr/bin/env bash
# 恢复后的应用鉴权冒烟：/health/ready + 鉴权 API；任一失败 exit 非 0（RTO 终点）
#
# 用法：./deploy/smoke.sh http://127.0.0.1:8080 "$TOKEN"
set -euo pipefail
BASE="${1:?用法: $0 <base_url> <token>}"
TOKEN="${2:?用法: $0 <base_url> <token>}"
hdr=(-H "Authorization: Bearer $TOKEN")

curl -fsS -m 5 "$BASE/health/ready" > /dev/null
echo "[smoke] /health/ready ok"
curl -fsS -m 5 -H "Authorization: Bearer $TOKEN" "$BASE/health/detailed" > /dev/null
echo "[smoke] /health/detailed ok（鉴权）"
curl -fsS -m 5 "${hdr[@]}" "$BASE/api/v1/capabilities" > /dev/null
curl -fsS -m 5 "${hdr[@]}" "$BASE/api/v1/events?limit=1" > /dev/null
echo "[smoke] /api/v1/capabilities + /api/v1/events ok（鉴权）"
echo "[smoke] PASS"
