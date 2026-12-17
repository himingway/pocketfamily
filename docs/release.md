# 发版指南

本仓库通过手动触发的 GitHub Actions 工作流（[.github/workflows/release.yml](../.github/workflows/release.yml)）构建、验证并发布以下正式产物，不会因为推送代码或打标签而自动外发：

1. **多架构 Docker 镜像**（`linux/amd64`、`linux/arm64`），推送至 GitHub Container Registry（`ghcr.io/<owner>/<repo>`）
2. **Android Release APK** 与 `SHA256SUMS.txt`，附带至对应的 **GitHub Release**

## 1. 版本号规范

发版版本号遵循语义化版本（SemVer，输入时 `v0.2.0` 或 `0.2.0` 均可，工作流会自动规范为 `v0.2.0`）：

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

## 2. 仓库环境配置（一次性）

### 2.1 创建受保护的 `release` Environment（推荐）

正式发布步骤（`publish` job）绑定了名为 `release` 的 GitHub Environment：

1. 进入仓库 **Settings → Environments → New environment**，名称填写 `release`。
2. 勾选 **Required reviewers** 并添加仓库维护者（开启后，每次勾选 `publish = true` 正式发版时，会在 Web/Android 预检通过后暂停并等待人工点击确认）。
3. 在 **Deployment branches and tags** 中选择 **Selected branches and tags**，仅允许分支 `main`（如需在已有 tag 上重跑，可额外添加规则 `v*.*.*`）。
4. **无需配置任何 Docker Secret**：GHCR 推送直接使用工作流内置的 `GITHUB_TOKEN`（最小权限 `packages: write`）。首次发版成功后，可在仓库 **Packages → pocketfamily → Package settings** 将镜像包设为 **Public** 以便免登录拉取。

### 2.2 Android 签名说明（无签名也可正常发版）

- **当前无 Android 正式签名密钥时**：不需要配置任何 Android Secrets。发版流程仍会完整构建并校验未签名的 `pocketfamily-android-<tag>-unsigned.apk` 与 `SHA256SUMS.txt` 并上传至 GitHub Release（注意：Android 系统无法直接安装未签名 APK，需在安装前自行签名）。
- **后续如需产出可直接安装的已签名 APK**：不需要购买开发者账号，只需在仓库目录外的安全位置用 JDK 自带的 `keytool` 生成一套自签名 Keystore（**切勿提交到仓库**，务必使用密码管理器离线备份）。
  - **隐私提示**：签名证书的 `Subject`（Owner/Issuer）字段会公开写入每个 APK，切勿填入真实姓名、城市、公司或邮箱，建议显式指定 `-dname "CN=PocketFamily"`。

  ```sh
  keytool -genkeypair -v \
    -keystore ~/pocketfamily-release.jks \
    -storetype PKCS12 \
    -keyalg RSA -keysize 4096 -validity 10000 \
    -alias pocketfamily \
    -dname "CN=PocketFamily"

  # 核对证书内不含个人信息
  keytool -list -v -keystore ~/pocketfamily-release.jks | grep -E 'Owner:|Issuer:|Valid'

  # 转为单行 Base64
  base64 -w 0 ~/pocketfamily-release.jks
  ```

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

工作流会执行 Web/Server 检查、Android JVM 单测与未签名 Release APK 构建校验、以及 `linux/amd64` + `linux/arm64` 容器构建与冒烟测试，**不会**触发 `release` 环境审批，也不会推送镜像或创建 Release。

### 步骤 3：手动执行正式发版

再次进入 **Actions → Release → Run workflow**：
- Branch 选择 `main`
- `version` 填入目标版本（如 `v0.2.0`）
- 勾选 **`publish = true`**

执行流程：
1. 先自动完成版本校验、Web/Server 测试构建与 Android Release APK 构建校验；
2. 预检全部通过后进入 `release` 环境，等待你在页面点击 **Review deployments → Approve and deploy** 确认；
3. 确认后自动完成双架构 Docker 构建冒烟、推送至 GHCR 并回读 Digest、（如配置了签名 Secrets 则签名 APK）、自动在目标提交上创建 Git 标签并发布 GitHub Release。

> 如果目标版本号对应的 Git 标签已经存在且指向其他历史提交，工作流会直接报错中止，避免误覆盖历史版本。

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
