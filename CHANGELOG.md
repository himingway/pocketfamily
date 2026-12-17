# 更新日志

本文件记录 PocketFamily 的重要变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added
- Android 端观看横屏 Pocket 4 进入全屏时自动切换为横屏（不受系统方向锁定限制），并在全屏右上角新增「横屏 / 竖屏」切换按钮，退出全屏自动恢复原方向
- 新增手动发版工作流（`.github/workflows/release.yml`），通过 `workflow_dispatch` 与 `release` 环境门禁手动发布多架构（`linux/amd64`、`linux/arm64`）GHCR 镜像与 GitHub Release（附带 Android Release APK 及 `SHA256SUMS.txt`）
- 新增 Android Release 构建与外部签名配置支持（`PF_VERSION_NAME`、`PF_VERSION_CODE`、`PF_SIGNING_*`），并关闭 APK 中非必要依赖元数据块
- 新增自托管部署模板目录 `deploy/`（`docker-compose.yml`、`.env.example`、`mediamtx.example.yml`）
- 新增中文项目文档（`README.md`、`docs/deployment.md`、`docs/release.md`、`docs/ci.md`、`apps/android-native/README.md`）与 MIT 开源协议（`LICENSE`）

### Changed
- 重构 CI 工作流（`.github/workflows/ci.yml`），移除特定仓库 ID 绑定与日志屏蔽封装，保留完整的 Web、Android API 35 模拟器矩阵与双架构 Docker 冒烟测试并输出标准可读日志
- 统一工作区包版本与 Android 默认版本为 `0.2.0`

### Removed
- 移除私有阿里云容器镜像仓库（ACR）手动推送工作流及相关说明与脚本
