#!/usr/bin/env bash
# 恢复备份到**显式指定的目标库**，并在导入前做安全校验：
#   · 目标库名只允许 [A-Za-z0-9_]
#   · 备份必须由 deploy/backup.sh 生成（禁止含 USE / CREATE DATABASE 的旧格式，避免写回原库）
#   · 默认拒绝恢复到非空库（确需覆盖时显式 --allow-nonempty，且应只用于隔离/废弃库）
#
# 用法：
#   set -a; . deploy/.env.migrate; set +a
#   MYSQL_PWD="$GC_DEV_DB_MIGRATE_PASSWORD" ./deploy/restore.sh backup.sql.gz gacha_center_restore
set -euo pipefail

: "${GC_DEV_DB_HOST:?缺少 GC_DEV_DB_HOST}"
: "${GC_DEV_DB_MIGRATE_USER:?缺少 GC_DEV_DB_MIGRATE_USER}"
: "${MYSQL_PWD:?缺少 MYSQL_PWD（迁移账号密码）}"
DUMP="${1:?用法: $0 <备份.sql.gz> <目标库> [--allow-nonempty]}"
TARGET="${2:?用法: $0 <备份.sql.gz> <目标库> [--allow-nonempty]}"
ALLOW_NONEMPTY=0
[ "${3:-}" = "--allow-nonempty" ] && ALLOW_NONEMPTY=1
DB_PORT="${GC_DEV_DB_PORT:-3306}"
CLIENT_IMAGE="${MARIADB_CLIENT_IMAGE:-mariadb:13.0.2}"

[[ "$TARGET" =~ ^[A-Za-z0-9_]+$ ]] || { echo "[restore] 拒绝：目标库名只允许字母数字下划线（$TARGET）" >&2; exit 2; }
gzip -t "$DUMP" || { echo "[restore] 失败：备份文件 gzip 校验不通过" >&2; exit 1; }

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
SQL="$WORK/dump.sql"
gzip -dc "$DUMP" > "$SQL"
[ -s "$SQL" ] || { echo "[restore] 失败：备份解压为空" >&2; exit 1; }

# 旧格式（--databases）备份含 USE/CREATE DATABASE，导入时可能写回原库 → 一律拒绝
if grep -qiE '^[[:space:]]*(USE[[:space:]]|CREATE[[:space:]]+DATABASE)' "$SQL"; then
  echo "[restore] 拒绝：备份包含 USE/CREATE DATABASE（旧格式，可能写回原库）。" >&2
  echo "          请用 deploy/backup.sh 重新生成备份（该脚本不带 --databases）。" >&2
  exit 3
fi

run_sql() {
  docker run --rm -i --network host -e MYSQL_PWD="$MYSQL_PWD" "$CLIENT_IMAGE" \
    mariadb -h"$GC_DEV_DB_HOST" -P"$DB_PORT" -u"$GC_DEV_DB_MIGRATE_USER" "$@"
}

echo "[restore] 目标库=${TARGET}（${GC_DEV_DB_HOST}:${DB_PORT}）"
run_sql -e "CREATE DATABASE IF NOT EXISTS \`${TARGET}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"

EXISTING=$(run_sql -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '${TARGET}';")
if [ "${EXISTING:-0}" -gt 0 ] && [ "$ALLOW_NONEMPTY" -ne 1 ]; then
  echo "[restore] 拒绝：目标库 ${TARGET} 已有 ${EXISTING} 张表（默认不覆盖现有数据）。" >&2
  echo "          如确需覆盖，且目标为隔离/废弃库，追加 --allow-nonempty。" >&2
  exit 4
fi

set -o pipefail
gzip -dc "$DUMP" | run_sql -D "$TARGET"

COUNTS=$(run_sql -N -B "$TARGET" \
  -e "SELECT CONCAT((SELECT COUNT(*) FROM schema_migrations),' ',(SELECT COUNT(*) FROM events),' ',(SELECT COUNT(*) FROM subscriptions));" 2>/dev/null || true)
[ -n "$COUNTS" ] || { echo "[restore] 失败：恢复后校验查询失败（备份可能不完整）" >&2; exit 5; }
echo "[restore] ok：schema_migrations/events/subscriptions = $COUNTS（目标库 ${TARGET}，原库未被写入）"
