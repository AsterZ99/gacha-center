# Gacha Center API —— node:26 直接运行 TypeScript（strip types），无需构建步骤
FROM node:26-alpine
RUN npm i -g pnpm@11.5.2
WORKDIR /app
ENV NODE_ENV=production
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
RUN pnpm install --frozen-lockfile --prod --filter "@gacha-center/server..."
# 运行所需源码（workspace exports 直接指向 src/*.ts）
COPY apps/server ./apps/server
COPY packages/shared ./packages/shared
COPY packages/database ./packages/database
COPY packages/calendar-adapter ./packages/calendar-adapter
COPY packages/plugin-registry ./packages/plugin-registry
COPY packages/plugin-sdk ./packages/plugin-sdk
COPY scripts ./apps/server/scripts
# 许可证文件随镜像分发（本项目 MIT + 第三方声明）
COPY LICENSE ./LICENSE
COPY THIRD-PARTY-NOTICES.md ./THIRD-PARTY-NOTICES.md
COPY deploy/third-party ./third-party
RUN mkdir -p /app/_local && chown -R node:node /app
USER node
EXPOSE 8787
CMD ["node", "apps/server/src/index.ts"]
