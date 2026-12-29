# Gacha Center Web —— 构建静态产物，由 nginx 提供静态页 + 同源 /api 代理
FROM node:26-alpine AS build
RUN npm i -g pnpm@11.5.2
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/calendar-adapter/package.json packages/calendar-adapter/package.json
RUN pnpm install --frozen-lockfile --filter "@gacha-center/web..."
COPY packages/shared ./packages/shared
COPY apps/web ./apps/web
RUN pnpm --filter @gacha-center/web build

FROM nginx:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
# 许可证文件随镜像分发（本项目 MIT + 第三方声明）
COPY LICENSE /LICENSE
COPY THIRD-PARTY-NOTICES.md /THIRD-PARTY-NOTICES.md
COPY deploy/third-party /third-party
EXPOSE 80
