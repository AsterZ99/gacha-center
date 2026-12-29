#!/usr/bin/env bash
# deploy/rehearsal/lib.sh —— 发布构建冒烟与升级演练共用的小工具。
#
# 边界（AGENTS §8）：只在**本机隔离环境**里起临时容器；不推送任何镜像仓库、不打 git tag、
# 不接触部署主机 / 生产库。所有容器、网络、卷名都带 gc-* 前缀，演练结束清理（KEEP=1 可保留）。
#
# 用法：source "$(dirname "$0")/lib.sh"（build-release.sh 与 run-upgrade-rehearsal.sh 均 source 本文件）

set -euo pipefail

# ── 日志 ────────────────────────────────────────────────────────────
log()  { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
step() { printf '\n=== %s ===\n' "$*"; }
ok()   { printf '✅ %s\n' "$*"; }
warn() { printf '⚠️  %s\n' "$*" >&2; }
fail() { printf '❌ %s\n' "$*" >&2; exit 1; }

# ── 随机密码（不打印）──────────────────────────────────────────────
rand_pw() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 16; else head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}

# ── 选一个可用的 MariaDB 镜像：优先 $1，回退 $2 ────────────────────
# 已在本机则直接用；否则尝试 docker pull；都失败返回 1。
pick_mariadb_image() {
  local prefer="${1:-mariadb:11}" fallback="${2:-mariadb:10.11}" img
  for img in "$prefer" "$fallback"; do
    if docker image inspect "$img" >/dev/null 2>&1; then printf '%s' "$img"; return 0; fi
    if docker pull "$img" >/dev/null 2>&1; then printf '%s' "$img"; return 0; fi
    warn "无法获取 MariaDB 镜像 $img（本机无且 pull 失败）"
  done
  return 1
}

# ── 等待 MariaDB 就绪 ─────────────────────────────────────────────
wait_mariadb() {
  local name="$1" root_pw="$2" tries="${3:-90}" i
  # 注意：`mariadb-admin ping` 在「Access denied」时也可能返回 0（服务器能应答），
  # 所以必须用带密码的真实查询来判定就绪（否则会在初始化临时 server 阶段误判）。
  for ((i = 1; i <= tries; i++)); do
    if docker exec "$name" mariadb -uroot -p"$root_pw" -N -B -e 'SELECT 1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# ── 以 root 在临时 MariaDB 上执行 SQL（-N -B 便于取标量）───────────
# sql_root <container> <root_pw> <sql>
sql_root() {
  docker exec -i "$1" mariadb -uroot -p"$2" -N -B -e "$3"
}

# ── 建空库 + 应用/迁移账号（隔离演练用；权限严格限定在目标库）─────
# bootstrap_db <container> <root_pw> <db> <app_user> <app_pw> <mig_user> <mig_pw>
bootstrap_db() {
  local c="$1" root_pw="$2" db="$3" app_user="$4" app_pw="$5" mig_user="$6" mig_pw="$7"
  docker exec -i "$c" mariadb -uroot -p"$root_pw" <<SQL
CREATE DATABASE IF NOT EXISTS \`$db\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
DROP USER IF EXISTS '$app_user'@'%';
CREATE USER '$app_user'@'%' IDENTIFIED BY '$app_pw';
GRANT SELECT, INSERT, UPDATE, DELETE ON \`$db\`.* TO '$app_user'@'%';
DROP USER IF EXISTS '$mig_user'@'%';
CREATE USER '$mig_user'@'%' IDENTIFIED BY '$mig_pw';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX, REFERENCES, LOCK TABLES, CREATE TEMPORARY TABLES, CREATE VIEW, SHOW VIEW ON \`$db\`.* TO '$mig_user'@'%';
FLUSH PRIVILEGES;
SQL
}

# ── 取容器的宿主映射端口：mapped_port <container> <container_port/tcp> ──
# 输出纯端口号（去掉 127.0.0.1: 前缀）。
mapped_port() {
  local name="$1" cport="$2" out
  out="$(docker port "$name" "$cport" 2>/dev/null | head -n1)"
  [[ -n "$out" ]] || return 1
  printf '%s' "${out##*:}"
}

# ── 轮询 URL 到 200（最多 ~60s）：wait_http <url> [tries] ───────────
wait_http() {
  local url="$1" tries="${2:-60}" i code
  for ((i = 1; i <= tries; i++)); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$url" 2>/dev/null || true)"
    if [[ "$code" == "200" ]]; then return 0; fi
    sleep 1
  done
  return 1
}

# ── 断言某 URL 返回指定状态码：expect_code <url> <码> <说明> ──────────
expect_code() {
  local url="$1" want="$2" label="$3" got
  got="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$url" 2>/dev/null || true)"
  if [[ "$got" == "$want" ]]; then
    ok "$label → HTTP $got  ($url)"
  else
    fail "$label 期望 HTTP $want，实际 $got  ($url)"
  fi
}
