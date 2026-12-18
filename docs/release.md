# 发版指南

本仓库通过手动触发的 GitHub Actions 工作流（[.github/workflows/release.yml](../.github/workflows/release.yml)）构建、验证并发布以下正式产物，不会因为推送代码或打标签而自动外发：

1. **多架构 Docker 镜像**（`linux/amd64`、`linux/arm64`），推送至 GitHub Container Registry（`ghcr.io/<owner>/<repo>`）
2. **Android Release APK** 与 `SHA256SUMS.txt`，附带至对应的 **GitHub Release**

## 1. 版本号规范

发版版本号遵循语义化版本（SemVer，输入时 `v0.2.0` 或 `0.2.0` 均可，工作流会自动规范为 `v0.2.0`）：

- 正式版：`vMAJOR.MINOR.PATCH`（例如 `v0.2.0`、`v1.0.0`）
- 预发布仅接受小写 `alpha.N`、`beta.N`（N = 0..29），或 `rc.N`（N = 0..28）；必须有 N，不能有前导零、额外段或构建后缀。不支持的格式会被拒绝，不会截断到相同的 Android 版本号。
- MAJOR = 0..2000，MINOR 和 PATCH = 0..99。

### 自动派生的元数据

- **Android `versionName`**：去掉前缀 `v` 后的版本字符串（如 `0.2.0`）。
- **Android `versionCode`**：由 `.github/scripts/parse-release-version.py` 确定性单调递增计算：
  - 正式版：`MAJOR * 1000000 + MINOR * 10000 + PATCH * 100 + 99`（如 `v0.2.0` → `20099`）
  - 预发布版：`alpha` 偏移 `10..39`、`beta` 偏移 `40..69`、`rc` 偏移 `70..98`，确保升级链路单调递增（如 `0.3.0-rc.1` → `30071` < `0.3.0` → `30099`）
- **GHCR 镜像标签**：
  - 所有发版都会推送：`vX.Y.Z[-pre]`、`X.Y.Z[-pre]`、`sha-<12位提交哈希>`
  - 仅正式版（无预发布后缀）额外更新：`X.Y`、`X`、`latest`

## 2. 仓库环境配置（一次性）

### 2.1 创建受保护的 `release` Environment（推荐）

正式发布步骤（`publish` job）绑定了名为 `release` 的 GitHub Environment：

1. 进入仓库 **Settings → Environments → New environment**，名称填写 `release`。
2. 勾选 **Required reviewers** 并添加仓库维护者（开启后，每次勾选 `publish = true` 正式发版时，会在 Web/Android 预检通过后暂停并等待人工点击确认）。
3. 在 **Deployment branches and tags** 中选择 **Selected branches and tags**，仅允许分支 `main`，不要配置 tag 放行规则，也不要审批旧版工作流的历史重跑。
4. **无需配置任何 Docker Secret**：GHCR 推送直接使用工作流内置的 `GITHUB_TOKEN`（最小权限 `packages: write`）。首次发版成功后，可在仓库 **Packages → pocketfamily → Package settings** 将镜像包设为 **Public** 以便免登录拉取。

### 2.2 Android 签名与覆盖升级

- 所有公开 Release（含预发布）必须使用原有正式签名。缺任一密钥或与旧版证书不一致，流程都会在写入 GHCR 前停止；**不要生成一套新密钥来绕过校验**。演练和普通 CI 不使用签名密钥。
- `verify-apk.sh --release-signed` 独立核对包名、版本名、版本码、APK 签名和证书。升级基线是 [v0.1.1](https://github.com/himingway/pocketfamily/releases/tag/v0.1.1) 正式 APK，文件 SHA-256 为 `02f4b4d9887157dfd57a431ea669ec370843e1f5ebb7e21dc6d4f020b59753d9`，签名证书 SHA-256 为 `8c205c7c9d7ef806bbc62103b850ff6dac5449066307378ca8d2014b87e93fe5`。证书指纹不是私钥。真正轮换证书需要单独审查 Android 签名谱系及升级兼容性。

  推荐将以下 4 个 Secrets 配置在受保护的 **Settings → Environments → `release` → Environment secrets** 中（而非 Repository secrets），使私钥仅在人工审批通过的正式发版任务中可见（必须 4 项同时配置，只配部分会报错中止）：

  | Secret 名称 | 说明 |
  | --- | --- |
  | `ANDROID_KEYSTORE_BASE64` | Keystore 文件的 Base64 编码内容 |
  | `ANDROID_KEYSTORE_PASSWORD` | Keystore 密码（`storePassword`） |
  | `ANDROID_KEY_ALIAS` | 签名密钥别名（`keyAlias`） |
  | `ANDROID_KEY_PASSWORD` | 密钥密码（`keyPassword`） |

## 3. 手动发版步骤

### 步骤 1：确认代码质量与变更日志

1. 确认 `main` 分支最新提交 CI 全绿；涉及 Android 核心改动时，建议先在 **Actions → CI → Run workflow** 执行一次完整的 7 组模拟器测试。
2. 更新 `CHANGELOG.md` 并合并到 `main`。

### 步骤 2：发版前演练（推荐）

进入 **Actions → Release → Run workflow**：
- Branch 选择 `main`
- `version` 填入目标版本（如 `v0.2.0`，或留空）
- `publish` 保持 **未勾选（`false`）**

工作流会执行 Web/Server 单测和 Chromium 端到端测试、API 35 Android 观看/全屏回归、Android JVM 单测与未签名 Release APK 构建校验、以及 `linux/amd64` + `linux/arm64` 容器构建与冒烟测试，**不会**触发 `release` 环境审批，也不会推送镜像或创建 Release。

### 步骤 3：手动执行正式发版

再次进入 **Actions → Release → Run workflow**：
- Branch 选择 `main`
- `version` 填入目标版本（如 `v0.2.0`）
- 勾选 **`publish = true`**

执行流程：
1. 本次运行始终检出同一个提交：Web/Server 单测和 Chromium 端到端、Android JVM/构建和 API 35 的 `watch-only` 实际观看、旋转与全屏测试必须通过。一次定向模拟器运行不等于所有机型真机回归。
2. 预检通过后，若 `release` 环境配置了所需审批，维护者在 **Review deployments → Approve and deploy** 核对目标提交并确认一次。
3. 工作流签名 APK 并验证证书和版本，再构建及冒烟测试双架构镜像。随后固定目标 tag，上传 APK/校验和到发行草稿，并下载逐字节核对。此时尚未推镜像。
4. 推送 GHCR 并逐标签核对远端 digest；最后将草稿设为公开 Release。不会推 ACR 或部署 NAS。
5. 两个平台没有跨服务原子提交。若中断，可能保留固定 tag、草稿或部分镜像标签。仅对**同一提交和版本**重跑并检查结果；流程不会覆盖已公开的 Release。若已有更新的稳定版本，旧版本不能回退稳定别名或 GitHub Latest。发布工作流跨分支串行，勿并行用外部工具手动改标签。

## 4. 本地构建 Android Release APK

如需在本地构建未签名 Release APK：

```sh
cd apps/android-native
./gradlew :nativecall:test :rtcandroid:testDebugUnitTest :app:assembleRelease
```

如需本地签名构建：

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
