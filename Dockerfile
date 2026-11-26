# ---------- 构建阶段：用 Vite 产出静态资源 ----------
FROM node:22-bookworm-slim AS build

WORKDIR /app

# 先拷依赖清单，充分利用层缓存
COPY package.json package-lock.json ./
# 演示镜像不需要 Playwright 的浏览器（仅本地冒烟用），跳过其 postinstall 下载
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --no-audit --no-fund

# 拷贝源码并构建（会先跑 tsc 类型检查）
COPY . .
RUN npm run build

# ---------- 运行阶段：nginx 托管演示页 ----------
FROM nginx:1.29-alpine AS runtime

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ >/dev/null 2>&1 || exit 1

CMD ["nginx", "-g", "daemon off;"]
