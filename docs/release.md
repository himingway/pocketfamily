# 发版指南

本仓库通过 GitHub Actions（[.github/workflows/release.yml](../.github/workflows/release.yml)）自动化构建、验证并发布以下正式产物：

1. **多架构 Docker 镜像**（`linux/amd64`、`linux/arm64`），推送至 GitHub Container Registry（`ghcr.io/<owner>/<repo>`）
2. **Android Release APK** 与 `SHA256SUMS.txt`，自动附带至对应的 **GitHub Release**

## 1. 版本号与标签规范

发版标签严格遵循语义化版本（SemVer）：

- 正式版：`vMAJOR.MINOR.PATCH`（例如 `v0.2.0`、`v1.0.0`）
- 预发布版：`vMAJOR.MINOR.PATCH-prerelease`（例如 `v0.3.0-alpha.1`、`v0.3.0-beta.1`、`v0.3.0-rc.1`）

### 自动派生的元数据

- **Android `versionName`**：去掉前缀 `v` 后的版本字符串（如 `0.2.0`）。
- **Android `versionCode`**：由 `.github/scripts/parse-release-version.py` 确定性单调递增计算：
  - 正式版：`MAJOR * 1000000 + MINOR * 10000 + PATCH * 100 + 99`（如 `v0.2.0` → `20099`）
  - 预发布版：`alpha` 偏移 `10..39`、`beta` 偏移 `40..69`、`rc` 偏移 `70..98`，确保升级链路单调递增（如 `0.3.0-rc.1` → `30071` < `0.3.0` → `30099`）
- **GHCR 镜像标签**：
  - 所有发版都会推送：`vX.Y.Z[-pre]`、`X.Y.Z[-pre]`、`sha-<12位提交哈希>`
  - 仅正式版（无预发布后缀）额外更新：`X.Y`、`X`、`latest`

## 2. 一次性发版前配置

### 2.1 GHCR 镜像包权限

- `release.yml` 使用工作流内置的 `GITHUB_TOKEN`（最小权限 `packages: write`）向当前仓库对应的 GHCR 空间推送镜像，无需额外 PAT。
- 首次发版后，如需让所有用户免登录拉取镜像，请在 GitHub 仓库的 **Packages → pocketfamily → Package settings** 中将镜像包可见性设置为 **Public**。

### 2.2 Android 正式签名配置（可选但推荐）

若未配置签名 Secrets，发版流程会自动产出未签名的 `pocketfamily-android-<tag>-unsigned.apk`（并在 Release Notes 中明确标注），不会阻止发版。

建议配置正式签名密钥，使发布的 APK 可直接安装并平滑覆盖升级：

1. 在本地离线安全环境生成一次性的 Release Keystore（**切勿提交到仓库**，请妥善离线备份）：

   ```sh
   keytool -genkeypair -v \
     -keystore pocketfamily-release.jks \
     -storetype PKCS12 \
     -keyalg RSA -keysize 4096 -validity 10000 \
     -alias pocketfamily
   ```

2. 将 Keystore 编码为单行 Base64：

   ```sh
   base64 -w 0 pocketfamily-release.jks
   ```

3. 在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Repository secrets** 中添加以下 4 个 Secrets（必须同时配置全部 4 项；若只配部分，工作流会主动报错以防静默产出未签名包）：

   | Secret 名称 | 说明 |
   | --- | --- |
   | `ANDROID_KEYSTORE_BASE64` | Release Keystore 文件的 Base64 编码内容 |
   | `ANDROID_KEYSTORE_PASSWORD` | Keystore 密码（`storePassword`） |
   | `ANDROID_KEY_ALIAS` | 签名密钥别名（`keyAlias`） |
   | `ANDROID_KEY_PASSWORD` | 密钥密码（`keyPassword`） |

## 3. 标准发版流程

### 步骤 1：确认主分支质量与变更日志

1. 确认目标提交在 `main` 分支上 CI 全绿；涉及 Android 音视频或核心交互改动时，建议先通过 **Actions → CI → Run workflow** 执行一次完整 7 组模拟器验证。
2. 更新 `CHANGELOG.md`，如有需要同步更新 `package.json` 及 `apps/android-native/app/build.gradle` 中的默认版本号。

### 步骤 2：发版干跑演练（可选推荐）

在 **Actions → Release → Run workflow** 中保持默认 `dry_run = true`（可填入预演标签如 `v0.2.0`），完整验证：
- Web/Server 类型检查、单测与构建
- `linux/amd64` + `linux/arm64` 镜像构建、OCI 结构检查与真实容器健康检查冒烟
- Android JVM 单测、Release APK 构建、签名状态校验与测试资源隔离检查

干跑模式不会推送 GHCR 镜像，也不会创建 GitHub Release。

### 步骤 3：打标签并触发正式发版

```sh
git checkout main
git pull --ff-only
git tag -a v0.2.0 -m "Release v0.2.0"
git push origin v0.2.0
```

推送 `v*.*.*` 标签后，`Release` 工作流会自动执行并在通过全部检查后：
- 推送多架构镜像至 `ghcr.io/<owner>/<repo>` 并回读校验远端 Digest
- 创建（或更新）对应的 GitHub Release，附带 APK、校验和、拉取命令与自动生成的变更记录

若因外部网络波动导致某个步骤中断，可在解决问题后于 **Actions → Release → Run workflow** 中将 `dry_run` 设为 `false` 并指定已存在的 tag 重新运行，工作流会幂等补齐 Release 产物。

## 4. 本地构建正式签名 APK

如需在本地使用自己的签名文件构建 Release APK：

```sh
cd apps/android-native
PF_VERSION_NAME=0.2.0 \
PF_VERSION_CODE=20099 \
PF_SIGNING_STORE_FILE=/path/to/pocketfamily-release.jks \
PF_SIGNING_STORE_PASSWORD=... \
PF_SIGNING_KEY_ALIAS=pocketfamily \
PF_SIGNING_KEY_PASSWORD=... \
./gradlew :nativecall:test :rtcandroid:testDebugUnitTest :app:assembleRelease
```

产物输出路径：`apps/android-native/app/build/outputs/apk/release/app-release.apk`。
未提供签名变量时，产物为 `apps/android-native/app/build/outputs/apk/release/app-release-unsigned.apk`。
