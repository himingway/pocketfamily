# 自托管部署指南

本文说明如何使用 Docker Compose 部署 PocketFamily 控制面服务端、Web PWA 与 MediaMTX 媒体服务器。

## 1. 环境要求

- 支持 Docker Engine 与 Docker Compose v2 的 Linux 主机（支持 `amd64` 与 `arm64`）
- 一个可用的 HTTPS 反向代理（如 Nginx、Caddy 或 Traefik），提供 TLS 证书与 WebSocket 转发
  - 浏览器 WebRTC 麦克风/摄像头权限、Web Push 及 Android 客户端均要求通过 HTTPS 访问
- 防火墙/路由器放行 MediaMTX 的 WebRTC UDP 媒体端口（默认 `8189/udp`）

## 2. 准备配置文件

从仓库提供的模板创建本地配置（`deploy/.env` 与 `deploy/mediamtx.yml` 已加入 `.gitignore`，不会被 Git 追踪）：

```sh
cd deploy
cp .env.example .env
cp mediamtx.example.yml mediamtx.yml
```

### 2.1 选择容器镜像版本

在 `deploy/.env` 中将 `POCKETFAMILY_IMAGE` 替换为实际的 GHCR 镜像版本（建议固定到具体版本号或 Digest，避免意外跨大版本升级）：

```env
POCKETFAMILY_IMAGE=ghcr.io/<owner>/pocketfamily:v0.2.0
```

如需直接从本地源码构建镜像，可取消 `deploy/docker-compose.yml` 中 `pocketfamily.build` 的注释并执行 `docker compose up -d --build`。

### 2.2 生成控制面安全密钥

使用容器内附带的管理 CLI 生成随机密钥，填入 `deploy/.env` 的 `JWT_SECRET` 和 `ADMIN_SECRET`：

```sh
docker compose run --rm --no-deps pocketfamily node dist/cli.js gen-secrets
```

如需开启 Web 浏览器推送通知（Web Push），可一并生成 VAPID 密钥对并填写 `VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY` 与 `VAPID_SUBJECT`：

```sh
docker compose run --rm --no-deps pocketfamily node dist/cli.js gen-vapid
```

### 2.3 配置 MediaMTX 最小权限账号

PocketFamily 通过内网请求 MediaMTX，客户端本身永远不会获得 MediaMTX 凭据。请为每条路径配置独立的最小权限账号，并保证 `deploy/.env` 与 `deploy/mediamtx.yml` 中的用户名和密码一一对应：

| 用途 | MediaMTX 路径 / 权限 | `deploy/.env` 环境变量 |
| --- | --- | --- |
| 控制面状态轮询与会话清理 | `api` | `MEDIAMTX_API_USER` / `MEDIAMTX_API_PASS` |
| Pocket 4 观看（只读） | `live/pocket4` (`read`) | `MTX_POCKET4_READ_USER` / `MTX_POCKET4_READ_PASS` |
| `dad` 语音发布 | `call/dad` (`publish`) | `MTX_DAD_PUBLISH_USER` / `MTX_DAD_PUBLISH_PASS` |
| `dad` 语音读取 | `call/dad` (`read`) | `MTX_DAD_READ_USER` / `MTX_DAD_READ_PASS` |
| `home` 语音发布 | `call/home` (`publish`) | `MTX_HOME_PUBLISH_USER` / `MTX_HOME_PUBLISH_PASS` |
| `home` 语音读取 | `call/home` (`read`) | `MTX_HOME_READ_USER` / `MTX_HOME_READ_PASS` |
| 可选：`dad` 手机视频 | `camera/dad` (`publish` / `read`) | `MTX_CAMERA_DAD_PUBLISH_*` / `MTX_CAMERA_DAD_READ_*` |
| 可选：`home` 手机视频 | `camera/home` (`publish` / `read`) | `MTX_CAMERA_HOME_PUBLISH_*` / `MTX_CAMERA_HOME_READ_*` |

安全与兼容性注意事项：

- **手机摄像头路径默认关闭**：只有同时为对应角色配置了 `PUBLISH` 与 `READ` 账号，且两者用户名不同时，服务端才会开启 `/api/rtc/{whip,whep}/camera/{dad,home}` 路由。切勿复用语音账号或 API 账号。
- **`webrtcTrackGatherTimeout: 12s`**：模板默认将该项设为 `12s`（MediaMTX v1.22.1 官方默认值为 `2s`），以兼容移动端摄像头首次采集建链较慢的场景。
- **自定义媒体端口**：在 `deploy/.env` 设置 `MEDIAMTX_WEBRTC_UDP_PORT`。Compose 会用同一个端口配置 MediaMTX UDP 监听（也是 ICE 候选端口）和 Docker 端口映射。防火墙和路由器也要放行并转发同号 UDP；不要只改 Docker 宿主机侧。修改后重新创建 MediaMTX 容器。
- **公网 / NAT 地址**：如果服务端部署在 NAT 后或公网主机上，请在 `deploy/mediamtx.yml` 中配置 `webrtcAdditionalHosts`（填入公网 IP 或域名），并在需要穿透严格对称 NAT 时配置 `webrtcICEServers2`（STUN/TURN）。

## 3. 启动服务与健康检查

```sh
cd deploy
docker compose up -d
docker compose ps
```

容器内置健康检查会定期探测 `/api/health`，也可在宿主机本机直接检查：

```sh
curl -fsS http://127.0.0.1:3000/api/health
```

正常响应示例：

```json
{"status":"ok"}
```

## 4. 前置 HTTPS 反向代理要点

`deploy/docker-compose.yml` 默认仅将服务绑定到 `127.0.0.1:3000`，由宿主机上的反向代理统一终止 TLS 并对外暴露。配置反向代理时请注意：

1. **启用 HTTPS（TLS 1.2+）**：浏览器 `getUserMedia` / Web Push 及 Android 客户端均强制要求 HTTPS。
2. **支持 WebSocket Upgrade**：确保 `/ws` 路径转发 `Upgrade` 与 `Connection: upgrade` 请求头，并适当延长读取超时（如 `proxy_read_timeout 3600s`）。
3. **透传 `Authorization` 请求头**：API 鉴权与 WHIP/WHEP 代理依赖 `Authorization: Bearer ...` 请求头。
4. **可信代理地址**：服务端默认仅信任私网与本机回环地址（`127.0.0.1`、`::1`、RFC 1918 私网段）的 `X-Forwarded-*` 头。

Nginx 最小参考片段：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

## 5. 生成设备配对码

服务端启动后，使用内置 CLI 生成一次性设备邀请码（默认有效期 24 小时，可通过 `--hours` 调整）：

```sh
# 为 dad 角色生成配对码
docker compose exec pocketfamily node dist/cli.js invite --role dad --hours 24

# 为 home 角色生成配对码
docker compose exec pocketfamily node dist/cli.js invite --role home --hours 24
```

在 Web PWA 或 Android 客户端中输入服务器 HTTPS 地址与一次性配对码即可完成绑定。

## 6. 升级与备份

- **数据持久化**：SQLite 数据库位于容器卷 `pocketfamily_data` 对应的 `/app/data/pocketfamily.sqlite`。升级前建议先暂停服务或备份该目录。
- **平滑升级**：修改 `deploy/.env` 中的 `POCKETFAMILY_IMAGE` 版本号后执行：

  ```sh
  cd deploy
  docker compose pull pocketfamily
  docker compose up -d pocketfamily
  ```

## 7. 常见问题排查

- **语音正常但对方看不到手机视频**：
  1. 确认 `deploy/.env` 中已完整配置 4 个 `MTX_CAMERA_{DAD|HOME}_*` 环境变量，且 publish 与 read 用户名不同；
  2. 确认 `deploy/mediamtx.yml` 中存在 `camera/dad`、`camera/home` 路径及对应账号权限；
  3. 检查 `deploy/mediamtx.yml` 是否已配置 `webrtcTrackGatherTimeout: 12s`。
- **信令正常但媒体无声/黑屏**：检查防火墙是否放行 `MEDIAMTX_WEBRTC_UDP_PORT` 对应的 UDP 端口（默认 `8189/udp`），并确认 `mediamtx.yml` 中的 `webrtcAdditionalHosts` 是否填写了客户端可达的外网地址。
