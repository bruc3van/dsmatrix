# DSMatrix Console & Server __VERSION__ 离线安装包（Linux __ARCH_LABEL__）

面向已经安装 Docker Engine 和 Docker Compose 的 Linux __ARCH_LABEL__ 主机。镜像包含 DSMatrix 和 PostgreSQL，外部模型、SSO 和安装 Docker 自身需另行准备。

[![DSMatrix 离线部署拓扑。员工终端经 HTTPS 反向代理访问本机服务端，Docker Compose 分别挂载 PostgreSQL 数据卷和服务端文件卷。](../../docs/images/dsmatrix-deployment.png)](../../docs/images/dsmatrix-deployment.png)

解包后，在启动服务前将 `.env` 中的 `DSMATRIX_PUBLIC_URL` 设为员工实际访问的 HTTPS 地址。图中的反向代理由管理员在主机上单独配置，转发到 `127.0.0.1:8080`。如已修改 `DSMATRIX_LOCAL_PORT`，请同步修改转发端口。离线包默认开启 `DSMATRIX_OUTBOUND_POLICY=intranet`（放行 RFC1918 内网并硬拦截云元数据与回环地址），可在 `.env` 中追加其他官方环境变量（完整清单见[环境变量参考手册](../../docs/environment-variables.zh.md)，启动后可在控制台「系统 → 运行配置」在线只读核对）。

```sh
tar -xzf __BUNDLE_NAME__.tar.gz
cd __BUNDLE_NAME__
umask 077
cp .env.example .env
printf 'DSMATRIX_SERVER_SECRET=%s\nDSMATRIX_BOOTSTRAP_TOKEN=%s\nPOSTGRES_PASSWORD=%s\n' \
  "$(openssl rand -hex 48)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
docker load -i images.tar
docker compose up -d --no-build --pull never --wait
# 如归档包含执行面/渠道扩展镜像（通过 --profiles all 或指定 profile 打包），按需附加 --profile 启动：
# docker compose --profile web --profile runner --profile browser --profile im up -d --no-build --pull never --wait
curl --fail http://127.0.0.1:8080/healthz
```

预期健康检查返回 `{"ok":true,"version":"__VERSION__"}`。打开 `/console/`，用 `.env` 中的 `DSMATRIX_BOOTSTRAP_TOKEN` 登录并创建正式管理员。保留 `.env` 和两个持久卷。此包用于新装，已有 DSMatrix 实例应先备份数据库和数据卷，再按官方升级说明操作。

- DSMatrix 镜像：`ghcr.io/__OWNER__/dsmatrix-server@sha256:__SERVER_DIGEST__`
- PostgreSQL 镜像：`postgres@sha256:__POSTGRES_DIGEST__`（Linux __ARCH_LABEL__）
- 可选执行面与渠道镜像（可通过 `scripts/package-offline-server.sh --arch __ARCH__ --profiles all` 或 `--profiles web,runner,browser,im` 一并打入离线包，或按需另行导入并配合 `--profile web` / `--profile runner` / `--profile browser` / `--profile im` 启动；启用 `--profile web` 时须在 `.env` 中设置 `DSMATRIX_DOCKER_GID="$(stat -c '%g' /var/run/docker.sock)"` 并按需配置 `DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES`；启用 `--profile im` 时须配置 `DSMATRIX_IM_GATEWAY_URL` 与不少于 32 字节的 `DSMATRIX_IM_GATEWAY_TOKEN`）：
  - `ghcr.io/__OWNER__/dsmatrix-orchestrator:__VERSION__`（隔离容器编排代理，默认允许 `dsmatrix-offline/web:__VERSION__-__ARCH__` 与 `dsmatrix-offline/virtual-desktop:__VERSION__-__ARCH__`）
  - `ghcr.io/__OWNER__/dsmatrix-runner:__VERSION__`（后台定时任务执行节点，`--profile runner`）
  - `ghcr.io/__OWNER__/dsmatrix-web:__VERSION__`（单用户云端 Web 工作区镜像）
  - `ghcr.io/__OWNER__/dsmatrix-virtual-desktop:__VERSION__`（云端虚拟桌面镜像，对应变量 `DSMATRIX_VIRTUAL_DESKTOP_IMAGE`）
  - `ghcr.io/__OWNER__/dsmatrix-browser-pool:__VERSION__`（云端隔离浏览器服务镜像，对应变量 `DSMATRIX_BROWSER_POOL_URL`、`--profile browser`）
  - `ghcr.io/__OWNER__/dsmatrix-im-gateway:__VERSION__`（独立隔离 IM 长连接网关镜像，对应变量 `DSMATRIX_IM_GATEWAY_URL`、`DSMATRIX_IM_GATEWAY_TOKEN`、`--profile im`）
- [DSMatrix 发布说明](https://github.com/__OWNER__/dsmatrix/releases/tag/console-v__VERSION__)
