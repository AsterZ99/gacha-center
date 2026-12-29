#!/usr/bin/env bash
# deploy/build-release.sh —— 多架构发布构建 + 本机启动冒烟。
#
# 目标：用 deploy/app.Dockerfile 产出 linux/amd64 + linux/arm64 的同一版本标签镜像。
#   · 默认**不推送**任何镜像仓库（--push 才推；本仓库边界：不推 registry、不打 git tag）。
#   · 多架构且不推送时无法 --load 到本机，改为输出 OCI 归档到 deploy/dist/。
#   · 仅单架构（amd64）时用 --load 载入本机，便于随后冒烟。
#   · 若本机未注册 qemu-aarch64（binfmt），arm64 无法构建/运行 → **优雅降级为仅 amd64** 并打印说明。
#   · 末尾冒烟：起临时 MariaDB → 用本镜像跑迁移 → 起应用容器 → GET /health 必须 200，然后清理。
#     （应用启动需要连库并跑 preflight，所以冒烟必须给一个临时库；/health 本身不查库，但进程要先起来。）
#
# 用法：
#   bash deploy/build-release.sh                 # amd64(+arm64 若支持)，--load，含冒烟
#   bash deploy/build-release.sh --push          # 推多架构（需先 docker login；本仓库默认不用）
#   bash deploy/build-release.sh --no-smoke      # 只构建
#   IMAGE=gacha-center/app:v1.2.3 bash deploy/build-release.sh
#   PLATFORMS=linux/amd64 bash deploy/build-release.sh
#
# 环境变量覆盖：IMAGE / TAG / PLATFORMS / DOCKERFILE / PUSH=1 / SMOKE=0 / MARIADB_IMAGE
# shellcheck source=deploy/rehearsal/lib.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/rehearsal/lib.sh"

cd "$REPO_ROOT"

DOCKERFILE="${DOCKERFILE:-deploy/app.Dockerfile}"
TAG="${TAG:-$(git rev-parse --short HEAD 2>/dev/null || echo dev)}"
IMAGE="${IMAGE:-gacha-center/app:$TAG}"
PUSH="${PUSH:-0}"
SMOKE="${SMOKE:-1}"
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"
OUT_DIR="$SCRIPT_DIR/dist"

# ── 参数覆盖 ────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --push) PUSH=1; shift ;;
    --no-smoke) SMOKE=0; shift ;;
    --tag) TAG="$2"; IMAGE="gacha-center/app:$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --platforms) PLATFORMS="$2"; shift 2 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) fail "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

# ── 冒烟资源清理（trap 兜底）────────────────────────────────────────
SMOKE_NET="gc-build-smoke-net"
SMOKE_MARIA="gc-build-smoke-mariadb"
SMOKE_APP="gc-build-smoke-app"
smoke_cleanup() {
  docker rm -f "$SMOKE_APP" "$SMOKE_MARIA" >/dev/null 2>&1 || true
  docker network rm "$SMOKE_NET" >/dev/null 2>&1 || true
}
trap smoke_cleanup EXIT

# ── 0. 基本检查 ─────────────────────────────────────────────────────
step "0/4 检查依赖与环境"
command -v docker >/dev/null 2>&1 || fail "未找到 docker"
docker version --format '  docker server: {{.Server.Version}}' || fail "docker 不可用"
docker buildx version >/dev/null 2>&1 || fail "未安装 docker buildx"
echo "  仓库根：$REPO_ROOT"
echo "  Dockerfile：$DOCKERFILE"
echo "  镜像标签：$IMAGE"
echo "  目标平台：$PLATFORMS"
echo "  推送：$([[ "$PUSH" == 1 ]] && echo '是(--push)' || echo '否(默认)')"
echo "  冒烟：$([[ "$SMOKE" == 1 ]] && echo '是' || echo '否(--no-smoke)')"

# ── 1. buildx list + 平台/模拟能力检查 ───────────────────────────────
step "1/4 docker buildx ls（构建器与可用平台）"
docker buildx ls
if ! docker buildx inspect default >/dev/null 2>&1; then
  fail "buildx 默认构建器不可用（docker buildx inspect default 失败）"
fi

# arm64 需 binfmt 注册 qemu-aarch64 才能构建/运行
arm64_supported() {
  local f
  for f in /proc/sys/fs/binfmt_misc/qemu-aarch64 /proc/sys/fs/binfmt_misc/aarch64; do
    [[ -f "$f" ]] && return 0
  done
  return 1
}

if [[ "$PLATFORMS" == *arm64* ]] && ! arm64_supported; then
  warn "本机未注册 qemu-aarch64（/proc/sys/fs/binfmt_misc 无 aarch64 条目），无法构建/运行 linux/arm64。"
  warn "  如需 arm64：先执行  docker run --privileged --rm tonistiigi/binfmt --install arm64"
  warn "  （部分托管构建机用 buildx 多节点/远程 builder 时可原生交叉构建，则无需本机 qemu）"
  warn "本次 **优雅降级为仅 linux/amd64**，arm64 待具备 qemu 或远程 builder 后再补验。"
  PLATFORMS="linux/amd64"
fi
echo "  实际构建平台：$PLATFORMS"

# ── 2. 构建 ─────────────────────────────────────────────────────────
step "2/4 docker buildx build（$PLATFORMS）"
LOADED=0
if [[ "$PUSH" == "1" ]]; then
  log "多架构构建并推送（--push）：$IMAGE"
  docker buildx build --platform "$PLATFORMS" -f "$DOCKERFILE" -t "$IMAGE" --push .
  LOADED=0
elif [[ "$PLATFORMS" == *,* ]]; then
  mkdir -p "$OUT_DIR"
  dest="$OUT_DIR/$(printf '%s' "$IMAGE" | tr '/:' '__').oci.tar"
  log "多架构构建但不推送：--load 不支持多平台，输出 OCI 归档 → $dest"
  docker buildx build --platform "$PLATFORMS" -f "$DOCKERFILE" -t "$IMAGE" --output "type=oci,dest=$dest" .
  ok "已输出 OCI 归档：$dest"
  LOADED=0
else
  log "单架构构建并载入本机（--load）：$IMAGE"
  docker buildx build --platform "$PLATFORMS" -f "$DOCKERFILE" -t "$IMAGE" --load .
  LOADED=1
  ok "已载入本机镜像：$IMAGE"
  docker image inspect "$IMAGE" --format '  镜像 ID={{.Id}}  架构={{.Architecture}}  大小={{.Size}}'
fi

# ── 3. 冒烟：镜像能启动 + GET /health = 200 ─────────────────────────
if [[ "$SMOKE" == "1" ]]; then
  step "3/4 启动冒烟（临时 MariaDB + 迁移 + GET /health）"
  if [[ "$LOADED" != "1" ]]; then
    warn "镜像未 --load 到本机，无法直接 docker run 冒烟；跳过（用 --output type=docker 或 --push 后到目标环境验证）。"
  else
    MARIADB_IMAGE="${MARIADB_IMAGE:-}"
    if [[ -z "$MARIADB_IMAGE" ]]; then
      MARIADB_IMAGE="$(pick_mariadb_image mariadb:11 mariadb:10.11)" || fail "无可用 MariaDB 镜像，冒烟失败"
    fi
    echo "  冒烟用 MariaDB 镜像：$MARIADB_IMAGE"
    PW_ROOT="$(rand_pw)"; PW_APP="$(rand_pw)"; PW_MIG="$(rand_pw)"
    DB=gacha_center_smoke; APP_USER=gc_smoke_app; MIG_USER=gc_smoke_migrate

    smoke_cleanup
    docker network create "$SMOKE_NET" >/dev/null
    docker run -d --name "$SMOKE_MARIA" --network "$SMOKE_NET" \
      -e "MARIADB_ROOT_PASSWORD=$PW_ROOT" "$MARIADB_IMAGE" >/dev/null
    wait_mariadb "$SMOKE_MARIA" "$PW_ROOT" || fail "冒烟 MariaDB 未就绪"
    log "MariaDB 就绪：$(sql_root "$SMOKE_MARIA" "$PW_ROOT" 'SELECT VERSION()')"
    bootstrap_db "$SMOKE_MARIA" "$PW_ROOT" "$DB" "$APP_USER" "$PW_APP" "$MIG_USER" "$PW_MIG"

    common_env=(-e "GC_DEV_DB_HOST=$SMOKE_MARIA" -e "GC_DEV_DB_PORT=3306" -e "GC_DEV_DB_NAME=$DB" -e "GC_EXPECTED_DB_NAME=$DB" -e "TZ=Asia/Shanghai")
    log "用本镜像跑一次性迁移"
    docker run --rm --network "$SMOKE_NET" "${common_env[@]}" \
      -e "GC_DEV_DB_MIGRATE_USER=$MIG_USER" -e "GC_DEV_DB_MIGRATE_PASSWORD=$PW_MIG" \
      "$IMAGE" node packages/database/src/migrate.ts up >/tmp/build-release-migrate.log 2>&1 \
      || { cat /tmp/build-release-migrate.log; fail "冒烟迁移失败"; }
    grep -E '\[migrate\]' /tmp/build-release-migrate.log | tail -3 || true

    log "启动应用容器（/health 不查库，但进程启动需连库通过 preflight）"
    docker run -d --name "$SMOKE_APP" --network "$SMOKE_NET" -p 127.0.0.1::8787 \
      "${common_env[@]}" \
      -e "GC_DEV_DB_APP_USER=$APP_USER" -e "GC_DEV_DB_APP_PASSWORD=$PW_APP" \
      -e "ENABLE_SYNC_SCHEDULER=0" -e "WEB_DIST_PATH=/app/apps/web/dist" \
      "$IMAGE" >/dev/null
    smport="$(mapped_port "$SMOKE_APP" 8787/tcp)" || fail "无法取得冒烟容器端口"
    if wait_http "http://127.0.0.1:$smport/health" 60; then
      ok "GET /health = 200（容器已启动，镜像可用）"
      curl -s --max-time 5 "http://127.0.0.1:$smport/health"; echo
    else
      echo "---- 容器日志（尾部）----"
      docker logs --tail 40 "$SMOKE_APP" 2>&1 || true
      fail "冒烟失败：/health 未在超时内返回 200"
    fi
    smoke_cleanup
    echo "  冒烟临时资源已清理"
  fi
else
  step "3/4 冒烟（已用 --no-smoke 跳过）"
fi

# ── 4. 收尾 ─────────────────────────────────────────────────────────
step "4/4 完成"
ok "构建流程结束：$IMAGE"
if [[ "$PUSH" == "1" ]]; then
  ok "已推送（若登录有权限）：$IMAGE"
elif [[ "$PLATFORMS" == *,* ]]; then
  ok "多架构产物：$OUT_DIR/$(printf '%s' "$IMAGE" | tr '/:' '__').oci.tar"
else
  ok "本机镜像：$IMAGE（架构 $(docker image inspect "$IMAGE" --format '{{.Architecture}}')）"
fi
echo "提示：本脚本不推 registry、不打 git tag；发布落点由人工决定（ADR-018 / O6）。"
