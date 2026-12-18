# PocketFamily Android 客户端

PocketFamily Android 客户端采用原生 Kotlin UI 与 libwebrtc 实现媒体传输，最低支持 Android 9（API 28），使用 Android SDK 36 编译。目录内已包含锁定的 Gradle Wrapper 与依赖版本。

## 环境要求

- JDK 17
- Android SDK 36（`platforms;android-36`、`build-tools;35.0.0`）

## 本地测试与构建

### 运行 JVM 单元测试并构建 Debug APK

```sh
./gradlew :nativecall:test :rtcandroid:testDebugUnitTest :app:assembleDebug
```

产物路径：`app/build/outputs/apk/debug/app-debug.apk`

### 构建 Release APK（支持签名与版本注入）

未配置签名信息时，构建未签名 Release APK：

```sh
./gradlew :app:assembleRelease
```

通过环境变量（或等价的 `-Ppf*` Gradle 属性）传入版本号与签名密钥以构建正式签名包：

```sh
PF_VERSION_NAME=0.2.0 \
PF_VERSION_CODE=20099 \
PF_SIGNING_STORE_FILE=/path/to/release.jks \
PF_SIGNING_STORE_PASSWORD=your-store-password \
PF_SIGNING_KEY_ALIAS=your-key-alias \
PF_SIGNING_KEY_PASSWORD=your-key-password \
./gradlew :app:assembleRelease
```

| 环境变量 | Gradle 属性 | 说明 |
| --- | --- | --- |
| `PF_VERSION_NAME` | `pfVersionName` | 应用展示版本号（默认 `0.2.0`） |
| `PF_VERSION_CODE` | `pfVersionCode` | 整数构建版本号（默认 `20099`） |
| `PF_SIGNING_STORE_FILE` | `pfSigningStoreFile` | Keystore 路径（支持绝对路径或相对本目录路径） |
| `PF_SIGNING_STORE_PASSWORD` | `pfSigningStorePassword` | Keystore 密码 |
| `PF_SIGNING_KEY_ALIAS` | `pfSigningKeyAlias` | 密钥别名 |
| `PF_SIGNING_KEY_PASSWORD` | `pfSigningKeyPassword` | 密钥密码 |

注意：4 个签名参数必须同时提供或同时省略；若只配置其中一部分，Gradle 会主动中断构建以避免静默产出未签名安装包。GitHub Actions 自动化发版与 Secrets 配置说明请参阅 [发版指南](../../docs/release.md)。

## 功能说明

### 观看 Pocket 4

在已配对的主页面点击 **观看 Pocket 4**，随后可点击 **全屏** 进入安全全屏视图：

- 全屏铺满可用显示区域，同时保留系统状态栏/导航栏适配与系统返回手势/按键。
- 当 Pocket 4 画面为横屏比例时，点击 **全屏** 会自动旋转为横屏观看（即使开启了系统方向锁定）；同一次观看中，画面变为竖屏或方形时会解除自动横屏锁定，恢复系统方向设置。点全屏右上角的 **横屏 / 竖屏** 后，本次全屏以手动选择为准；退出全屏后恢复系统方向设置；视频保持原始宽高比，不会拉伸变形。
- 点击 **退出全屏** 或按系统返回键退出时，不会重建播放器，也不会中断正在进行的语音通话。
- 观看画面期间保持屏幕常亮，且不申请麦克风或摄像头权限；切到后台后自动停止前台预览，返回后重新点击 **观看 Pocket 4** 即可恢复。

### 语音通话中的可选手机视频

1. 先使用 **发起语音通话** / **接听语音** 建立语音通话。
2. 通话中任意一方点击 **开启视频** 即可分享本机摄像头并查看对方画面；对方同样点击 **开启视频** 后进入双向视频。
3. 点击 **只看对方** 时不会申请本机摄像头权限，也不会触发对方自动打开摄像头。
4. 手机视频仅在前台运行：关闭视频、离开页面、切换通话或挂断时都会立即停止摄像头与视频拉流；语音通话与 Pocket 4 画面使用独立会话，视频开关或失败不会影响语音连续性。

#### 服务端与 MediaMTX 手机视频配置要求

启用双向手机视频需要服务端提供 `/api/rtc/{whip,whep}/camera/{dad,home}` 路由，并在 MediaMTX 中配置纯视频路径 `camera/dad` 与 `camera/home`，同时在服务端配置以下最小权限账号（各角色 publish 与 read 用户名需不同，切勿复用语音或 API 账号）：

- `MTX_CAMERA_DAD_PUBLISH_USER` / `MTX_CAMERA_DAD_PUBLISH_PASS`
- `MTX_CAMERA_DAD_READ_USER` / `MTX_CAMERA_DAD_READ_PASS`
- `MTX_CAMERA_HOME_PUBLISH_USER` / `MTX_CAMERA_HOME_PUBLISH_PASS`
- `MTX_CAMERA_HOME_READ_USER` / `MTX_CAMERA_HOME_READ_PASS`

未配置上述环境变量时，服务端保持手机视频路由关闭，语音通话与 Pocket 4 观看照常运行。详细部署模板见 [deploy/.env.example](../../deploy/.env.example) 与 [deploy/mediamtx.example.yml](../../deploy/mediamtx.example.yml)。

> **MediaMTX `webrtcTrackGatherTimeout` 说明**：MediaMTX v1.22.1 默认的 `webrtcTrackGatherTimeout` 为 `2s`。移动端 Camera2 首次启动偏慢时，建议在生产 `mediamtx.yml` 中将该值设置为 `12s`。如果出现本机显示已开摄像头但对方无画面，请优先核对 4 组 `MTX_CAMERA_*` 账号、MediaMTX 路径就绪状态以及该超时参数。

### 后台通话与来电说明

- 若应用在通话未结束时重启，重新打开后会提示选择显式恢复语音或挂断；恢复后的语音默认处于静音状态。
- 应用处于可见前台时会响铃提醒来电；已接通的语音通话由麦克风前台服务保护，锁屏后可继续通话。
- 应用完全空闲/被系统回收后的锁屏来电唤醒需要额外接入原生推送通道。

## 模拟器集成测试

完整的 7 组 Android API 35 模拟器自动化集成测试（包含语音、HEVC、网络切换、Camera2、Chromium 互看、延迟建链与纯观看模式）说明请参阅 [CI 测试说明](../../docs/ci.md)。测试专用的 `.fixture` 变体、本地临时 CA 与模拟凭据仅在自动化测试中使用，不会进入正常 Debug 或 Release APK。
