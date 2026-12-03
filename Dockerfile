# 构建阶段：固定 Node 22 主版本，与容器预装运行时对齐
FROM node:22-alpine AS build
WORKDIR /app
# 优先使用国内镜像源，避免构建期网络问题
RUN npm config set registry https://registry.npmmirror.com
COPY package.json package-lock.json* ./
RUN npm ci || npm install
COPY . .
RUN npm run build

# 运行阶段：纯静态资源，nginx 托管
FROM nginx:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1/ >/dev/null || exit 1
CMD ["nginx", "-g", "daemon off;"]
