# Gacha Center 单体镜像（D1）：多阶段构建 —— 构建 Vue 静态产物 + 打包 Fastify 运行时
# 一个镜像同时提供「构建后的前端（同源 SPA）+ 现有 API」；一个端口 8787；持久数据在 /data。
# 依赖层缓存写法复用 deploy/api.Dockerfile。

# ── 阶段 1：构建前端 ────────────────────────────────────────────────
FROM node:26-alpine AS build
RUN npm i -g pnpm@11.5.2
WORKDIR /app
# 先只复制 workspace 清单以复用依赖层缓存
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/calendar-adapter/package.json packages/calendar-adapter/package.json
COPY packages/plugin-registry/package.json packages/plugin-registry/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
RUN pnpm install --frozen-lockfile --filter "@gacha-center/web..."
COPY packages/shared ./packages/shared
COPY packages/plugin-sdk ./packages/plugin-sdk
COPY apps/web ./apps/web
RUN pnpm --filter @gacha-center/web build

# ── 阶段 2：运行时（只含生产依赖 + 源码 + 前端产物）─────────────────
FROM node:26-alpine AS runtime
RUN npm i -g pnpm@11.5.2
WORKDIR /app
ENV NODE_ENV=production
# 复用依赖层缓存：先清单，再只装 server 生产依赖
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/calendar-adapter/package.json packages/calendar-adapter/package.json
COPY packages/plugin-registry/package.json packages/plugin-registry/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
RUN pnpm install --frozen-lockfile --prod --filter "@gacha-center/server..."
# 运行所需源码（workspace exports 直接指向 src/*.ts）
COPY apps/server ./apps/server
COPY packages/shared ./packages/shared
COPY packages/database ./packages/database
COPY packages/calendar-adapter ./packages/calendar-adapter
COPY packages/plugin-registry ./packages/plugin-registry
COPY packages/plugin-sdk ./packages/plugin-sdk
COPY scripts ./apps/server/scripts
# 构建后的前端产物 → /app/apps/web/dist（由 WEB_DIST_PATH 指给 createApp）
COPY --from=build /app/apps/web/dist ./apps/web/dist
ENV WEB_DIST_PATH=/app/apps/web/dist
# 许可证文件随镜像分发（本项目 MIT + 第三方声明）
COPY LICENSE ./LICENSE
COPY THIRD-PARTY-NOTICES.md ./THIRD-PARTY-NOTICES.md
COPY deploy/third-party ./third-party
# 数据目录（SQLite / 采集状态 / 上传资源）；快速安装挂载命名卷到 /data。
ENV DATA_DIR=/data
RUN mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 8787
# 持久数据（SQLite / 采集状态预留）挂载点
VOLUME ["/data"]
CMD ["node", "apps/server/src/index.ts"]
