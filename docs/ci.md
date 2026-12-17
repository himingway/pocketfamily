# CI 自动化测试与验证说明

本项目通过 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 在 GitHub Actions 托管环境上运行自动化检查，不依赖任何外部服务器、真实设备或仓库 Secrets，Fork 仓库也可直接运行。

## 1. 触发时机与任务矩阵

| 触发事件 | 运行内容 |
| --- | --- |
| `pull_request`（目标 `main`） | 路径路由 + 受影响的 Web & Server 检查、Android JVM 单测与 APK 构建校验、Android 模拟器集成测试 |
| `push`（`main` 分支） | 路径路由 + 受影响的 Web & Server 检查、Android JVM 单测与 APK 构建校验、多架构 Docker 镜像构建与冒烟测试 |
| `workflow_dispatch`（手动触发） | 运行完整 Web & Server、Android 构建、全部 7 组 Android 模拟器测试（可勾选跳过）及多架构 Docker 冒烟测试 |

## 2. 智能路径路由规则

`.github/scripts/route-ci.py` 根据完整 Git 变更列表自动规划需要执行的任务，避免无关改动浪费算力：

- **纯文档 / 部署模板改动**（`docs/`、`deploy/`、`README.md`、`CHANGELOG.md`、`LICENSE` 等）：跳过 Web、Android 与 Docker 重型任务。
- **Android 纯展示文案 / 样式改动**（`VoiceCallUi.kt`、`strings.xml`、`colors.xml`、`dimens.xml`）：运行 Android 构建校验与精简模拟器组（`baseline`、`watch-only`）。
- **其他 Android 源码或测试改动**：运行 Android 构建校验与全部 7 组模拟器集成测试。
- **服务端与共享协议改动**（`apps/server/`、`packages/shared/`）：同时触发 Web、全部 7 组 Android 测试及 Docker 冒烟测试。
- **Web 前端与 RTC 核心库改动**（`apps/web/`、`packages/rtc-core/`）：触发 Web 检查与 Docker 冒烟测试。
- **Dockerfile 或未知顶层配置改动**：触发对应或全量检查以确保安全兜底。

路由、版本解析与 APK 校验脚本本身由 `.github/scripts/test-ci-scripts.py` 在每次 CI 启动时自动做单元测试。

## 3. Web & Server 验证内容

- 锁定依赖安装（`pnpm install --frozen-lockfile`）
- Monorepo 全量类型检查（`pnpm typecheck`）
- 服务端、Web 与 `rtc-core` 单元测试（`pnpm test`）
- 全量生产构建（`pnpm build`）与服务端 CLI 入口校验（`node apps/server/dist/cli.js --help`）
- Playwright Chromium 端到端测试（`pnpm test:e2e`，使用合成音视频流与本地隔离服务）

## 4. Android 验证内容

### 4.1 JVM 单测与 APK 完整性校验

每次命中 Android 检查都会编译正常 `debug` APK 与未签名 `release` APK，并由 `.github/scripts/verify-apk.sh` 确认：
- `applicationId` 严格为 `com.pocketfamily.nativeapp`（绝不混入 `.fixture` 测试变体）
- 签名状态符合预期（Debug APK 已签名、未配置密钥时的 Release APK 确为未签名）
- APK 包内不含任何测试用证书或测试网络安全配置（`pf_stack_ca` / `pf_fixture_network`）

### 4.2 Android API 35 模拟器集成矩阵

测试基于隔离的本地 MediaMTX（v1.22.1）、本地 PocketFamily 服务端与 FFmpeg 合成媒体流运行，共 7 组场景：

- `baseline`：双向 RTP 语音、Pocket 4 播放、挂断资源彻底清理、单向故障恢复与信令身份校验
- `hevc`：H.265 编码 Pocket 4 流播放与双向通话验证
- `handoff`：模拟器 Wi-Fi 与移动网络切换期间的真实 RTP 续传验证
- `camera`：模拟 Camera2 经 MediaMTX 双向手机视频，含丢包/黑屏恢复
- `camera-direct`：Android 虚拟 Camera2 与独立 Chromium 接收端双向互看验证
- `voice-startup`：对端媒体延迟到达、权限确认、离线挂断（含未绑定服务）与控制面中断恢复
- `watch-only`：延迟开播的 Pocket 4 观看、全屏与返回、横竖屏旋转、退后台清理，且不申请麦克风/摄像头权限

### 4.3 `camera_track_budget` 参数说明

在手动触发 CI（`workflow_dispatch`）时，可选择 `camera_track_budget`：
- `qualified`（默认）：在 Camera2 测试中为 MediaMTX 启用 `webrtcTrackGatherTimeout: 12s`，与推荐部署配置一致。
- `mediamtx-default`：不注入该配置（使用 MediaMTX v1.22.1 默认 `2s`），用于对比排查摄像头启动首帧超时敏感度。

## 5. 多架构 Docker 冒烟测试

`.github/scripts/docker-build-smoke.sh` 从指定提交的 `git archive` 构建纯净上下文，编译 `linux/amd64` 与 `linux/arm64` 双架构 OCI 镜像，随后在两个架构上分别以只读根文件系统、非 root（UID 1000）、非默认 `PORT` 启动真实容器，验证：
- 容器内置 `HEALTHCHECK` 达到 `healthy`
- `/api/health` 返回正常状态
- `/` 正确提供打包后的 PWA 页面，`/manifest.webmanifest` 可正常读取
- `.github/scripts/inspect-oci.py` 确认镜像元数据与零敏感环境变量泄漏

## 6. 自动化测试边界

CI 中的 Web 与 Android 测试均基于合成音视频流、模拟摄像头与本地隔离网络，无法替代真机上的物理麦克风声学/回声消除、硬件摄像头、蓝牙耳机路由、系统省电策略或真实移动运营商网络切换测试。正式发布大版本前，仍建议在真实设备与实际部署环境进行人工回归。
