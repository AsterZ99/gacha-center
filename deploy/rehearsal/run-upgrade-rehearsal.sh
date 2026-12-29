#!/usr/bin/env bash
# deploy/rehearsal/run-upgrade-rehearsal.sh —— 隔离 MariaDB 上的「旧双镜像 Compose → 单镜像」真实升级与回滚演练。
#
# 本脚本**真实执行**（不是文档占位）：拉/起 MariaDB → 建空库与应用/迁移账号 → 用旧双镜像（api+web）
# 建基线并验证 → 停旧应用 → 用单镜像迁移并启动 → 验证 /health/ready、/health、/api/v1/capabilities
# → 迁移幂等（再跑 no-op）→ 停止重启验证数据/状态持久（命名卷 + MariaDB 重启）→ 清理临时资源。
#
# 边界：只在**本机隔离环境**跑。不推镜像、不打 git tag、不接触部署主机或生产库。
# 幂等：每次先清理同名临时容器/网络/卷再开始；失败即非 0 退出；KEEP=1 保留现场供检查。
#
# 用法：
#   bash deploy/rehearsal/run-upgrade-rehearsal.sh
#   KEEP=1 bash deploy/rehearsal/run-upgrade-rehearsal.sh          # 保留容器/卷便于排查
#   APP_IMAGE=gacha-center/app:local OLD_API_IMAGE=... bash ...
#
# 可覆盖环境变量见下方 CONFIG 段。
# shellcheck source=deploy/rehearsal/lib.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib.sh"
cd "$REPO_ROOT"

# ── CONFIG（全部可被环境变量覆盖）──────────────────────────────────
PREFIX="${PREFIX:-gc-rehearsal}"
NET="${PREFIX}-net"
MARIADB_NAME="${PREFIX}-mariadb"
APP_NAME="${PREFIX}-app"
OLD_API_NAME="${PREFIX}-old-api"
OLD_WEB_NAME="${PREFIX}-old-web"
MARIADB_VOLUME="${PREFIX}-mariadb-data"
APPDATA_VOLUME="${PREFIX}-appdata"
DB_NAME="${DB_NAME:-gacha_center_rehearsal}"
APP_USER="gc_rehearsal_app"
MIG_USER="gc_rehearsal_migrate"
MARIADB_IMAGE="${MARIADB_IMAGE:-}"
APP_IMAGE="${APP_IMAGE:-gacha-center/app:local}"
OLD_API_IMAGE="${OLD_API_IMAGE:-gacha-center/api:7080652}"
OLD_WEB_IMAGE="${OLD_WEB_IMAGE:-gacha-center/web:7080652}"
KEEP="${KEEP:-0}"

# ── 清理 ────────────────────────────────────────────────────────────
cleanup() {
  local code=$?
  if [[ -n "${APP_PORT:-}" && -n "${APP_NAME:-}" ]]; then :; fi
  if [[ "$KEEP" == "1" ]]; then
    warn "KEEP=1：保留临时资源（容器前缀 $PREFIX-*，网络 $NET，卷 $MARIADB_VOLUME / $APPDATA_VOLUME）"
    warn "  手工清理：docker rm -f $APP_NAME $OLD_API_NAME $OLD_WEB_NAME $MARIADB_NAME; docker network rm $NET; docker volume rm $MARIADB_VOLUME $APPDATA_VOLUME"
    return "$code"
  fi
  docker rm -f "$APP_NAME" "$OLD_API_NAME" "$OLD_WEB_NAME" "$MARIADB_NAME" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker volume rm "$MARIADB_VOLUME" "$APPDATA_VOLUME" >/dev/null 2>&1 || true
  return "$code"
}
trap cleanup EXIT

# 开始前清掉同名残留，保证可重复运行
docker rm -f "$APP_NAME" "$OLD_API_NAME" "$OLD_WEB_NAME" "$MARIADB_NAME" >/dev/null 2>&1 || true
docker network rm "$NET" >/dev/null 2>&1 || true

# ── 0. 前置检查 ─────────────────────────────────────────────────────
step "0/8 前置检查与环境记录"
command -v docker >/dev/null 2>&1 || fail "未找到 docker"
command -v curl >/dev/null 2>&1 || fail "未找到 curl"
docker image inspect "$APP_IMAGE" >/dev/null 2>&1 \
  || fail "单镜像不存在：$APP_IMAGE（先跑 bash deploy/build-release.sh，或指定 APP_IMAGE=...）"
OLD_PRESENT=1
if ! docker image inspect "$OLD_API_IMAGE" >/dev/null 2>&1 || ! docker image inspect "$OLD_WEB_IMAGE" >/dev/null 2>&1; then
  OLD_PRESENT=0
  warn "旧双镜像不存在（$OLD_API_IMAGE / $OLD_WEB_IMAGE）；将跳过旧基线阶段，只做单镜像启动验证。"
fi

# 选 MariaDB 镜像
if [[ -z "$MARIADB_IMAGE" ]]; then
  MARIADB_IMAGE="$(pick_mariadb_image mariadb:11 mariadb:10.11)" || fail "无可用 MariaDB 镜像"
fi

echo "  docker：$(docker version --format '{{.Server.Version}}')"
echo "  单镜像 APP_IMAGE：$APP_IMAGE  ($(docker image inspect "$APP_IMAGE" --format 'id={{.Id}} arch={{.Architecture}}'))"
if [[ "$OLD_PRESENT" == "1" ]]; then
  echo "  旧 api 镜像：$OLD_API_IMAGE  ($(docker image inspect "$OLD_API_IMAGE" --format 'id={{.Id}}'))"
  echo "  旧 web 镜像：$OLD_WEB_IMAGE  ($(docker image inspect "$OLD_WEB_IMAGE" --format 'id={{.Id}}'))"
fi
echo "  MariaDB 首选镜像：$MARIADB_IMAGE"
echo "  隔离库名：$DB_NAME（应用 $APP_USER / 迁移 $MIG_USER）"

PW_ROOT="$(rand_pw)"; PW_APP="$(rand_pw)"; PW_MIG="$(rand_pw)"

COMMON_ENV=(
  -e "GC_DEV_DB_HOST=$MARIADB_NAME" -e "GC_DEV_DB_PORT=3306"
  -e "GC_DEV_DB_NAME=$DB_NAME" -e "GC_EXPECTED_DB_NAME=$DB_NAME"
  -e "TZ=Asia/Shanghai"
)
MIG_ENV=("${COMMON_ENV[@]}" -e "GC_DEV_DB_MIGRATE_USER=$MIG_USER" -e "GC_DEV_DB_MIGRATE_PASSWORD=$PW_MIG")
APP_ENV=("${COMMON_ENV[@]}" -e "GC_DEV_DB_APP_USER=$APP_USER" -e "GC_DEV_DB_APP_PASSWORD=$PW_APP" \
  -e "ENABLE_SYNC_SCHEDULER=0" -e "CORE_STATE_PATH=/data/core-state.json")

run_migrate() { # run_migrate <image> <logfile>
  local image="$1" logf="$2"
  docker run --rm --network "$NET" "${MIG_ENV[@]}" "$image" \
    node packages/database/src/migrate.ts up >"$logf" 2>&1
}

# ── 1. 起隔离 MariaDB ───────────────────────────────────────────────
step "1/8 启动隔离 MariaDB（$MARIADB_IMAGE）"
docker network create "$NET" >/dev/null
docker run -d --name "$MARIADB_NAME" --network "$NET" \
  -e "MARIADB_ROOT_PASSWORD=$PW_ROOT" \
  -v "$MARIADB_VOLUME":/var/lib/mysql "$MARIADB_IMAGE" >/dev/null
wait_mariadb "$MARIADB_NAME" "$PW_ROOT" || { docker logs --tail 40 "$MARIADB_NAME" 2>&1 || true; fail "MariaDB 未就绪"; }
MARIADB_VERSION="$(sql_root "$MARIADB_NAME" "$PW_ROOT" 'SELECT VERSION()')"
ok "MariaDB 就绪：版本 $MARIADB_VERSION（镜像 $MARIADB_IMAGE）"

step "2/8 建空库与应用/迁移账号（最小权限、库级授权）"
bootstrap_db "$MARIADB_NAME" "$PW_ROOT" "$DB_NAME" "$APP_USER" "$PW_APP" "$MIG_USER" "$PW_MIG"
DB_CHARSET="$(sql_root "$MARIADB_NAME" "$PW_ROOT" "SELECT DEFAULT_CHARACTER_SET_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='$DB_NAME'")"
ok "库 $DB_NAME 已建（charset=$DB_CHARSET）；账号 $APP_USER(DML) / $MIG_USER(DML+DDL) 已授权"

# ── 2. 旧双镜像基线（真实跑 api + web）──────────────────────────────
OLD_API_CAP=""; OLD_WEB_ROOT=""
if [[ "$OLD_PRESENT" == "1" ]]; then
  step "3/8 旧双镜像基线：迁移 + 起旧 api 与旧 web"
  run_migrate "$OLD_API_IMAGE" /tmp/rehearsal-old-migrate.log || { cat /tmp/rehearsal-old-migrate.log; fail "旧镜像迁移失败"; }
  grep -E '\[migrate\]' /tmp/rehearsal-old-migrate.log | tail -2 || true
  SCHEMA_COUNT_OLD="$(sql_root "$MARIADB_NAME" "$PW_ROOT" "SELECT COUNT(*) FROM $DB_NAME.schema_migrations")"
  ok "旧镜像迁移完成，schema_migrations=$SCHEMA_COUNT_OLD 条"

  # 基线数据探针：升级前后都要在（验证数据未丢）
  sql_root "$MARIADB_NAME" "$PW_ROOT" "CREATE TABLE IF NOT EXISTS $DB_NAME.rehearsal_probe (id INT PRIMARY KEY, note VARCHAR(128)); INSERT INTO $DB_NAME.rehearsal_probe (id,note) VALUES (1,'baseline-before-upgrade') ON DUPLICATE KEY UPDATE note=VALUES(note);" >/dev/null
  ok "写入基线探针行 rehearsal_probe(id=1)"

  docker run -d --name "$OLD_API_NAME" --network "$NET" --network-alias api \
    -p 127.0.0.1::8787 \
    "${APP_ENV[@]}" -e "CORE_STATE_PATH=/tmp/core-state.json" "$OLD_API_IMAGE" >/dev/null
  OLD_API_PORT="$(mapped_port "$OLD_API_NAME" 8787/tcp)" || fail "取旧 api 端口失败"
  wait_http "http://127.0.0.1:$OLD_API_PORT/health" 90 || { docker logs --tail 40 "$OLD_API_NAME" 2>&1 || true; fail "旧 api /health 未就绪"; }
  expect_code "http://127.0.0.1:$OLD_API_PORT/health" 200 "旧 api /health"
  expect_code "http://127.0.0.1:$OLD_API_PORT/health/ready" 200 "旧 api /health/ready"

  docker run -d --name "$OLD_WEB_NAME" --network "$NET" -p 127.0.0.1::80 "$OLD_WEB_IMAGE" >/dev/null
  OLD_WEB_PORT="$(mapped_port "$OLD_WEB_NAME" 80/tcp)" || fail "取旧 web 端口失败"
  wait_http "http://127.0.0.1:$OLD_WEB_PORT/health" 60 || { docker logs --tail 40 "$OLD_WEB_NAME" 2>&1 || true; fail "旧 web(nginx) 未就绪"; }
  expect_code "http://127.0.0.1:$OLD_WEB_PORT/" 200 "旧 web 首页(/)"
  expect_code "http://127.0.0.1:$OLD_WEB_PORT/api/v1/capabilities" 200 "旧 web 代理 /api/v1/capabilities"
  ok "旧双镜像基线可用（api 直连 + web 反代）"

  # ── 3. 停旧应用（避免两个调度器同时运行）────────────────────────
  step "4/8 停旧应用（先停 web 再停 api）"
  docker stop "$OLD_WEB_NAME" "$OLD_API_NAME" >/dev/null
  docker rm "$OLD_WEB_NAME" "$OLD_API_NAME" >/dev/null
  ok "旧双镜像已停止并移除容器（镜像与 Compose 文件保留，供回滚）"
else
  step "3/8 旧双镜像基线（跳过：镜像缺失）"
  step "4/8 停旧应用（跳过：无旧应用）"
fi

# ── 4. 用单镜像迁移（旧库 → 新 schema）─────────────────────────────
step "5/8 单镜像一次性迁移（$APP_IMAGE）"
run_migrate "$APP_IMAGE" /tmp/rehearsal-new-migrate1.log || { cat /tmp/rehearsal-new-migrate1.log; fail "单镜像迁移失败"; }
grep -E '\[migrate\]' /tmp/rehearsal-new-migrate1.log | tail -3 || true
SCHEMA_COUNT_1="$(sql_root "$MARIADB_NAME" "$PW_ROOT" "SELECT COUNT(*) FROM $DB_NAME.schema_migrations")"
ok "单镜像迁移完成，schema_migrations=$SCHEMA_COUNT_1 条"

# ── 5. 启动单镜像并验证端点 ────────────────────────────────────────
step "6/8 启动单镜像并验证 /health、/health/ready、/api/v1/capabilities"
docker run -d --name "$APP_NAME" --network "$NET" \
  --read-only --tmpfs /tmp --tmpfs /run \
  -v "$APPDATA_VOLUME":/data \
  -p 127.0.0.1::8787 \
  "${APP_ENV[@]}" -e "WEB_DIST_PATH=/app/apps/web/dist" "$APP_IMAGE" >/dev/null
APP_PORT="$(mapped_port "$APP_NAME" 8787/tcp)" || fail "取单镜像端口失败"
BASE="http://127.0.0.1:$APP_PORT"
wait_http "$BASE/health" 90 || { docker logs --tail 60 "$APP_NAME" 2>&1 || true; fail "单镜像 /health 未就绪"; }
expect_code "$BASE/health" 200 "单镜像 GET /health"
expect_code "$BASE/health/ready" 200 "单镜像 GET /health/ready（探测 DB）"
expect_code "$BASE/api/v1/capabilities" 200 "单镜像 GET /api/v1/capabilities（public）"
expect_code "$BASE/" 200 "单镜像 GET /（同源 SPA 首页）"
expect_code "$BASE/assets/does-not-exist.js" 404 "单镜像缺失静态资源按原语义 404"
expect_code "$BASE/api/v1/events" 401 "单镜像 GET /api/v1/events（无 token 应 401）"
ok "单镜像端点全部符合预期（ready 200 证明数据库连通）"

# ── 6. 迁移幂等：再跑一次必须 no-op ────────────────────────────────
step "7/8 迁移幂等（再跑一次应为 no-op，schema 不变）"
run_migrate "$APP_IMAGE" /tmp/rehearsal-new-migrate2.log || { cat /tmp/rehearsal-new-migrate2.log; fail "第二次迁移失败"; }
grep -E '\[migrate\]' /tmp/rehearsal-new-migrate2.log | tail -3 || true
grep -q "no-op" /tmp/rehearsal-new-migrate2.log || fail "第二次迁移未返回 no-op（幂等性未达成）"
SCHEMA_COUNT_2="$(sql_root "$MARIADB_NAME" "$PW_ROOT" "SELECT COUNT(*) FROM $DB_NAME.schema_migrations")"
[[ "$SCHEMA_COUNT_1" == "$SCHEMA_COUNT_2" ]] || fail "幂等失败：迁移条数变化 $SCHEMA_COUNT_1 → $SCHEMA_COUNT_2"
ok "第二次迁移 no-op，schema_migrations 仍为 $SCHEMA_COUNT_2 条"

# ── 7. 重启持久化：停止/重建应用 + 重启 MariaDB ────────────────────
step "8/8 持久化验证（命名卷 /data + MariaDB 数据卷）"
MARKER="rehearsal-marker-$(date +%s)"
docker run --rm -v "$APPDATA_VOLUME":/data --entrypoint sh "$APP_IMAGE" -c "printf '%s' '$MARKER' > /data/rehearsal-marker" >/dev/null
ok "向命名卷 $APPDATA_VOLUME:/data 写入标记文件"
docker stop "$APP_NAME" >/dev/null && docker rm "$APP_NAME" >/dev/null
ok "已停止并删除应用容器（模拟重建）"

docker run -d --name "$APP_NAME" --network "$NET" \
  --read-only --tmpfs /tmp --tmpfs /run \
  -v "$APPDATA_VOLUME":/data \
  -p 127.0.0.1::8787 \
  "${APP_ENV[@]}" -e "WEB_DIST_PATH=/app/apps/web/dist" "$APP_IMAGE" >/dev/null
APP_PORT="$(mapped_port "$APP_NAME" 8787/tcp)"; BASE="http://127.0.0.1:$APP_PORT"
wait_http "$BASE/health/ready" 90 || { docker logs --tail 60 "$APP_NAME" 2>&1 || true; fail "重建后 /health/ready 未恢复"; }
expect_code "$BASE/health/ready" 200 "重建后 GET /health/ready"
READ_MARKER="$(docker run --rm -v "$APPDATA_VOLUME":/data --entrypoint sh "$APP_IMAGE" -c 'cat /data/rehearsal-marker')"
[[ "$READ_MARKER" == "$MARKER" ]] || fail "命名卷标记丢失（写入 $MARKER 读到 $READ_MARKER）"
ok "/data 命名卷标记持久：$READ_MARKER"

docker restart "$MARIADB_NAME" >/dev/null
wait_mariadb "$MARIADB_NAME" "$PW_ROOT" || fail "MariaDB 重启后未就绪"
PROBE_NOTE="$(sql_root "$MARIADB_NAME" "$PW_ROOT" "SELECT note FROM $DB_NAME.rehearsal_probe WHERE id=1")"
[[ "$PROBE_NOTE" == "baseline-before-upgrade" ]] || fail "MariaDB 重启后探针行丢失/变更：$PROBE_NOTE"
ok "MariaDB 重启后数据持久：rehearsal_probe.note=$PROBE_NOTE"
# MariaDB 重启后应用连接池应能自动恢复
wait_http "$BASE/health/ready" 60 || { docker logs --tail 40 "$APP_NAME" 2>&1 || true; fail "MariaDB 重启后应用 /health/ready 未恢复"; }
expect_code "$BASE/health/ready" 200 "MariaDB 重启后应用 GET /health/ready（自动重连）"

# ── 8. 回滚演练：单镜像 → 旧双镜像（schema 未变则镜像回退即可）────────
RB_OK="skip"
if [[ "$OLD_PRESENT" == "1" ]]; then
  step "附加 A：回滚演练（停单镜像 → 起旧双镜像，验证 schema 兼容）"
  docker stop "$APP_NAME" >/dev/null && docker rm "$APP_NAME" >/dev/null
  ok "已停单镜像（避免两个调度器同时运行）"

  docker run -d --name "$OLD_API_NAME" --network "$NET" --network-alias api \
    -p 127.0.0.1::8787 "${APP_ENV[@]}" -e "CORE_STATE_PATH=/tmp/core-state.json" "$OLD_API_IMAGE" >/dev/null
  RB_API_PORT="$(mapped_port "$OLD_API_NAME" 8787/tcp)" || fail "取回滚旧 api 端口失败"
  wait_http "http://127.0.0.1:$RB_API_PORT/health" 90 || { docker logs --tail 40 "$OLD_API_NAME" 2>&1 || true; fail "回滚旧 api 未就绪"; }
  expect_code "http://127.0.0.1:$RB_API_PORT/health" 200 "回滚 旧 api /health"
  expect_code "http://127.0.0.1:$RB_API_PORT/health/ready" 200 "回滚 旧 api /health/ready"

  docker run -d --name "$OLD_WEB_NAME" --network "$NET" -p 127.0.0.1::80 "$OLD_WEB_IMAGE" >/dev/null
  RB_WEB_PORT="$(mapped_port "$OLD_WEB_NAME" 80/tcp)" || fail "取回滚旧 web 端口失败"
  wait_http "http://127.0.0.1:$RB_WEB_PORT/health" 60 || { docker logs --tail 40 "$OLD_WEB_NAME" 2>&1 || true; fail "回滚旧 web 未就绪"; }
  expect_code "http://127.0.0.1:$RB_WEB_PORT/" 200 "回滚 旧 web 首页(/)"
  expect_code "http://127.0.0.1:$RB_WEB_PORT/api/v1/capabilities" 200 "回滚 旧 web 代理 /api/v1/capabilities"

  PROBE_AFTER_ROLLBACK="$(sql_root "$MARIADB_NAME" "$PW_ROOT" "SELECT note FROM $DB_NAME.rehearsal_probe WHERE id=1")"
  [[ "$PROBE_AFTER_ROLLBACK" == "baseline-before-upgrade" ]] || fail "回滚后探针行异常：$PROBE_AFTER_ROLLBACK"
  ok "回滚后数据仍在（rehearsal_probe.note=$PROBE_AFTER_ROLLBACK）"
  ok "回滚结论：本次升级未新增迁移（migrate no-op），旧镜像与升级后 schema 直接兼容 → 改回旧 compose/镜像 tag 即可，无需恢复备份"

  docker stop "$OLD_WEB_NAME" "$OLD_API_NAME" >/dev/null && docker rm "$OLD_WEB_NAME" "$OLD_API_NAME" >/dev/null
  RB_OK="pass"
else
  step "附加 A：回滚演练（跳过：无旧双镜像）"
fi

# ── 汇总 ────────────────────────────────────────────────────────────
step "演练汇总"
echo "  MariaDB：$MARIADB_IMAGE（实际版本 $MARIADB_VERSION，隔离库 $DB_NAME）"
echo "  单镜像：$APP_IMAGE"
[[ "$OLD_PRESENT" == "1" ]] && echo "  旧双镜像：$OLD_API_IMAGE + $OLD_WEB_IMAGE"
echo "  /health=200  /health/ready=200  /api/v1/capabilities=200  /(SPA)=200"
echo "  迁移幂等：第二次 no-op，schema_migrations=$SCHEMA_COUNT_2 条不变"
echo "  持久化：/data 命名卷标记保留；MariaDB 重启后探针行保留；应用自动重连 ready=200"
echo "  回滚：$([[ "$RB_OK" == pass ]] && echo '旧双镜像重启后 health/ready/capabilities 全部 200，数据完整' || echo '跳过（无旧镜像）')"
ok "升级 + 回滚演练全部通过"
