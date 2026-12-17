# PocketFamily

PocketFamily provides family video playback and calls with a web client, server and native Android client. This repository snapshot is for source review and repeatable CI on synthetic, local fixture services. It does not provide production configuration, app signing material or release binaries.

## Development

Use Node.js 26 and the pnpm release pinned in package.json.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

[Android source and validation](apps/android-native/README.md)

Relevant PRs run Web and/or Android checks automatically. Docker-affecting updates to `main` build and smoke-test both Linux images without pushing. Publication to private ACR is a separate manual workflow that never deploys the server. [CI details](.github/PUBLIC_VALIDATION.md) · [Manual private ACR release](.github/ACR_RELEASE.md)

The Android and web tests do not establish physical-device camera, microphone, audio-route or carrier behavior. Test credentials and the test TLS fixtures are for disposable local services only.
