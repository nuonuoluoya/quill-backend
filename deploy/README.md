# 本地 PostgreSQL 集成环境

在 `D:\quill-backend\deploy` 执行：

```sh
docker compose up --build -d
docker compose exec api node dist/src/cli.js seed
```

微信开发者工具导入 `D:\Quill`。数据库映射到本机 54329，API 映射到本机 3210，均只绑定回环地址。默认数据库口令仅用于本地演示，生产请使用独立秘密配置。已有本地 API 占用 3210 时先停止它。

API / PostgreSQL 使用独立命名卷，不自动加载本机 `.data` 中的 PGlite 数据。`docker compose down` 保留卷。不要在有需保留数据时使用 `down -v`。生产部署顺序参见 [独立 PostgreSQL 部署流程](PRODUCTION-PLAN.md)；专用生产配置为 `compose.production.yaml`，不能直接使用本开发示例上线。

本地开发 Compose 尚未运行验收。2026-12-27 核对正式 API 仍为 [a6b04b4](FAVORITES-DEPLOYMENT-2026-10-05.md)。[English Pod 四期试点](ENGLISHPOD-PILOT-2026-12-27.md) 使用独立容器和临时 PostgreSQL，不读取 Compose 的正式配置。小程序真实登录及真机验收另行完成。
