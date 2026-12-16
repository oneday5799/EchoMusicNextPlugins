# echo-team-pool 自托管版镜像。
# 零第三方依赖 → 没有 npm install，因此**没有构建阶段**，也不需要联网；
# Armbian 上可直接原生 build，不必 buildx 交叉编译。
#
# 基础镜像选 bookworm-slim（glibc）而非 alpine：node:sqlite 是 Node 内置，两者都可用，
# 但 glibc 镜像在 ARM 板上的 DNS/线程行为更省心，体积差也不构成理由。
FROM node:24-bookworm-slim

# 建议发布时改为 digest 引用：docker buildx imagetools inspect node:24-bookworm-slim
ENV NODE_ENV=production \
    POOL_LISTEN_HOST=0.0.0.0 \
    POOL_PORT=6787 \
    POOL_DATA_DIR=/data

WORKDIR /app
COPY *.mjs schema.sql ./

# 命名卷首次挂载会继承镜像内该目录的属主；不在镜像里建好 /data，
# 容器就会以 root 属主的空卷启动，node 用户写不进 SQLite → 启动即失败。
RUN mkdir -p /data && chown node:node /data

# 官方镜像自带 uid 1000 的 node 用户；宿主 bind mount 时需自行 chown 1000:1000（见 DEPLOY.md）。
USER node
EXPOSE 6787

# 探针打 GET /：不带凭据、不过限速，但会真的读一次存储（router.mjs 的 / 分支）。
# 因此库损坏或磁盘写满时容器会转 unhealthy，而不是"HTTP 通着、业务全 500"。
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "const p=process.env.POOL_PORT||6787;fetch('http://127.0.0.1:'+p+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "server.mjs"]
