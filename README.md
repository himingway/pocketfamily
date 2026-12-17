# PocketFamily

PocketFamily 是一套面向自托管场景的家庭实时音视频与外置相机观看系统，包含控制面服务端、Web PWA 客户端与原生 Android 客户端。

## 核心特性

- **低延迟语音与可选双向视频通话**：基于 WebRTC（WHIP/WHEP）与 MediaMTX，媒体流直连媒体服务器，服务端仅做鉴权与信令代理，不转发音视频负载。
- **外置镜头实时观看（Pocket 4）**：支持在网页端与 Android 端实时预览及全屏观看，与通话媒体会话相互独立，通话挂断不影响外置镜头推流。
- **最小权限安全架构**：浏览器与手机客户端不接触 MediaMTX 凭据；所有设备通过一次性邀请码配对，按角色与通话状态实时鉴权，支持设备吊销。
- **多端覆盖**：
  - 服务端 + Web PWA：单镜像打包，支持 `linux/amd64` 与 `linux/arm64` 多架构容器运行，默认非 root 用户运行并内置健康检查。
  - 原生 Android 客户端：基于 Kotlin 与 libwebrtc，支持 Android 9（API 28）及以上版本，支持锁屏保持通话语音、安全全屏与通话中按需开关手机摄像头。

## 仓库结构

```text
.
├── apps/
│   ├── server/          # Fastify 控制面、SQLite 持久化、WHIP/WHEP 鉴权代理、管理 CLI
│   ├── web/             # Vue 3 + Pinia Web PWA 客户端
│   └── android-native/  # 原生 Kotlin + libwebrtc Android 客户端
├── packages/
│   ├── shared/          # 共享协议与类型定义
│   └── rtc-core/        # WebRTC 连接管理、重连、音频恢复与脱敏诊断核心库
├── deploy/              # 自托管 Docker Compose、环境变量与 MediaMTX 配置模板
├── docs/                # 部署指南、发版指南与 CI 说明文档
├── tests/               # Playwright 端到端测试
└── Dockerfile           # 多架构服务端与 Web 生产镜像构建文件
```

## 快速部署

1. 复制部署模板并填写密钥与密码（切勿提交包含真实密钥的文件）：

   ```sh
   cd deploy
   cp .env.example .env
   cp mediamtx.example.yml mediamtx.yml
   ```

2. 在 `deploy/.env` 中设置发布镜像地址（例如 `ghcr.io/<owner>/pocketfamily:v0.2.0`），并生成控制面密钥：

   ```sh
   docker compose run --rm pocketfamily node dist/cli.js gen-secrets
   ```

3. 同步修改 `deploy/.env` 与 `deploy/mediamtx.yml` 中的 MediaMTX 账号密码后启动服务：

   ```sh
   docker compose up -d
   ```

4. 为家庭成员生成一次性配对码：

   ```sh
   docker compose exec pocketfamily node dist/cli.js invite --role dad
   docker compose exec pocketfamily node dist/cli.js invite --role home
   ```

完整部署步骤（HTTPS 反向代理、UDP 媒体端口、Web Push VAPID 与可选手机视频配置）请参阅 [部署指南](docs/deployment.md)。

## Android 客户端

- 正式发版时，GitHub Releases 会自动附带 Android Release APK 及 `SHA256SUMS.txt` 校验文件。
- 本地构建、正式签名配置与功能详情请参阅 [Android 客户端文档](apps/android-native/README.md)。

## 本地开发

环境要求：Node.js 26 与 `package.json` 中锁定的 `pnpm` 版本。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

## 文档索引

- [部署指南](docs/deployment.md)：自托管 Docker Compose、MediaMTX 最小权限配置与运维说明
- [发版指南](docs/release.md)：手动发版流程、`release` 环境审批、GHCR 多架构镜像发布与 Android 打包说明
- [CI 测试说明](docs/ci.md)：PR / 主分支自动化测试路由、Android 模拟器矩阵与 Docker 冒烟测试
- [Android 客户端文档](apps/android-native/README.md)：Android 编译、签名、全屏观看与双向视频说明
- [更新日志](CHANGELOG.md)：版本变更记录

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
