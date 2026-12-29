#!/usr/bin/env bash
# MariaDB 逻辑备份（失败必须非 0，且不留下看似有效的文件）
#
# 用法（凭据只从环境读，不打印）：
#   set -a; . deploy/.env.migrate; set +a
#   MYSQL_PWD="$GC_DEV_DB_MIGRATE_PASSWORD" ./deploy/backup.sh backups/gacha.sql.gz
#
# 关键点：
#   · dump **不带 --databases**（不写 CREATE DATABASE/USE），恢复时只能落到显式指定的目标库；
#   · dump 先写普通文件（退出码可传播），再 gzip；gzip -t / 大小/解压校验全部通过才原子 mv；
#   · 任一步失败：删除临时文件并 exit 非 0（不会留下"gzip 能打开但内容空"的假备份）。
set -euo pipefail

: "${GC_DEV_DB_HOST:?缺少 GC_DEV_DB_HOST}"
: "${GC_DEV_DB_NAME:?缺少 GC_DEV_DB_NAME}"
: "${GC_DEV_DB_MIGRATE_USER:?缺少 GC_DEV_DB_MIGRATE_USER（备份账号）}"
: "${MYSQL_PWD:?缺少 MYSQL_PWD（备份账号密码，只在环境里）}"
DB_PORT="${GC_DEV_DB_PORT:-3306}"
OUT="${1:-}"
[ -n "$OUT" ] || { echo "用法: $0 <输出文件.gz>" >&2; exit 2; }
OUT_DIR="$(dirname "$OUT")"; mkdir -p "$OUT_DIR"
BASE="$(basename "$OUT")"
TMP_SQL="$OUT_DIR/.${BASE}.tmp.sql"
TMP_GZ="$OUT_DIR/.${BASE}.tmp.gz"
TMP_CHECK="$OUT_DIR/.${BASE}.check.sql"
CLIENT_IMAGE="${MARIADB_CLIENT_IMAGE:-mariadb:13.0.2}"

cleanup() { rm -f "$TMP_SQL" "$TMP_GZ" "$TMP_CHECK"; }
trap cleanup EXIT

echo "[backup] dump ${GC_DEV_DB_NAME}（${GC_DEV_DB_HOST}:${DB_PORT}）→ $OUT"
if ! docker run --rm --network host \
  -e MYSQL_PWD="$MYSQL_PWD" \
  "$CLIENT_IMAGE" \
  mariadb-dump -h"$GC_DEV_DB_HOST" -P"$DB_PORT" -u"$GC_DEV_DB_MIGRATE_USER" \
    --single-transaction --quick --skip-lock-tables --skip-routines --skip-triggers \
    --default-character-set=utf8mb4 "$GC_DEV_DB_NAME" > "$TMP_SQL"; then
  echo "[backup] 失败：mariadb-dump 非 0（已清理临时文件）" >&2
  exit 1
fi
[ -s "$TMP_SQL" ] || { echo "[backup] 失败：dump 输出为空" >&2; exit 1; }
gzip -c "$TMP_SQL" > "$TMP_GZ"
gzip -t "$TMP_GZ" || { echo "[backup] 失败：gzip 校验不通过" >&2; exit 1; }
SIZE=$(wc -c < "$TMP_GZ")
[ "$SIZE" -ge 100 ] || { echo "[backup] 失败：压缩文件过小（${SIZE}B）" >&2; exit 1; }
# 解压 smoke：完整解压后必须含 CREATE TABLE（避免出现可解压但无内容的假备份）
gzip -dc "$TMP_GZ" > "$TMP_CHECK"
[ -s "$TMP_CHECK" ] || { echo "[backup] 失败：解压后为空" >&2; exit 1; }
grep -q "CREATE TABLE" "$TMP_CHECK" || { echo "[backup] 失败：解压内容缺少 CREATE TABLE" >&2; exit 1; }
rm -f "$TMP_CHECK"
mv "$TMP_GZ" "$OUT"
echo "[backup] ok：$OUT（${SIZE}B，sha256=$(sha256sum "$OUT" | cut -d' ' -f1)）"
