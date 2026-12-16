import "./styles.css";
import {
  AudioController,
  buildMediaEndpointUrl,
  buildSanitizedDiagnosticsJson,
  detectCodecCapabilities,
  formatCompactHealthSummary,
  MediaDeviceManager,
  MediaSession,
  NetworkChangeObserver,
  redactSensitiveText,
} from "@pocketfamily/rtc-core";
import type {
  AudioPlaybackMode,
  AuthCredentials,
  CodecCapabilitySummary,
  DiagnosticSnapshot,
  LogEntry,
  PublishVideoPreset,
  QualityGrade,
  SessionHealthSummary,
  StreamRole,
} from "@pocketfamily/shared";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return el as T;
};

// DOM references
const envSecureEl = $<HTMLSpanElement>("env-secure");
const envNetEl = $<HTMLSpanElement>("env-net");
const envVisEl = $<HTMLSpanElement>("env-vis");

const audioBannerEl = $<HTMLDivElement>("audio-banner");
const audioBannerTextEl = $<HTMLSpanElement>("audio-banner-text");
const overallGradeEl = $<HTMLSpanElement>("overall-grade");
const healthSummaryBoxEl = $<HTMLPreElement>("health-summary-box");

const cfgBaseUrlEl = $<HTMLInputElement>("cfg-base-url");
const cfgPublishPathEl = $<HTMLInputElement>("cfg-publish-path");
const cfgPeerPathEl = $<HTMLInputElement>("cfg-peer-path");
const cfgPocket4PathEl = $<HTMLInputElement>("cfg-pocket4-path");
const cfgUserEl = $<HTMLInputElement>("cfg-user");
const cfgPassEl = $<HTMLInputElement>("cfg-pass");

const capsSummaryEl = $<HTMLDivElement>("caps-summary");
const audioSettingsEl = $<HTMLDivElement>("audio-settings");

const videoLocalEl = $<HTMLVideoElement>("video-local");
const videoPeerEl = $<HTMLVideoElement>("video-peer");
const videoPocket4El = $<HTMLVideoElement>("video-pocket4");

const pubPresetEl = $<HTMLSelectElement>("pub-preset");
const pubBitrateEl = $<HTMLSelectElement>("pub-bitrate");
const pubAecEl = $<HTMLInputElement>("pub-aec");
const pubNsEl = $<HTMLInputElement>("pub-ns");
const pubAgcEl = $<HTMLInputElement>("pub-agc");
const pubH264El = $<HTMLInputElement>("pub-h264");

const peerAudioModeEl = $<HTMLSelectElement>("peer-audio-mode");
const peerWatchdogRecoverEl = $<HTMLInputElement>("peer-watchdog-recover");

const p4PreferH265El = $<HTMLInputElement>("p4-prefer-h265");
const p4VideoOnlyEl = $<HTMLInputElement>("p4-video-only");
const p4WatchdogRecoverEl = $<HTMLInputElement>("p4-watchdog-recover");

const btnPubStart = $<HTMLButtonElement>("btn-pub-start");
const btnPubMute = $<HTMLButtonElement>("btn-pub-mute");
const btnPubCam = $<HTMLButtonElement>("btn-pub-cam");
const btnPubFlip = $<HTMLButtonElement>("btn-pub-flip");
const btnPubRebuild = $<HTMLButtonElement>("btn-pub-rebuild");
const btnPubStop = $<HTMLButtonElement>("btn-pub-stop");

const btnPeerStart = $<HTMLButtonElement>("btn-peer-start");
const btnPeerUnlock = $<HTMLButtonElement>("btn-peer-unlock");
const btnPeerRebuild = $<HTMLButtonElement>("btn-peer-rebuild");
const btnPeerStop = $<HTMLButtonElement>("btn-peer-stop");

const btnP4Start = $<HTMLButtonElement>("btn-p4-start");
const btnP4Rebuild = $<HTMLButtonElement>("btn-p4-rebuild");
const btnP4Stop = $<HTMLButtonElement>("btn-p4-stop");

const btnWakeLock = $<HTMLButtonElement>("btn-wakelock");
const btnClockToggle = $<HTMLButtonElement>("btn-clock-toggle");
const latencyClockEl = $<HTMLDivElement>("latency-clock");
const latencyPulseEl = $<HTMLDivElement>("latency-pulse");
const diagTableEl = $<HTMLDivElement>("diag-table");
const eventLogEl = $<HTMLPreElement>("event-log");

// Runtime state
let currentRole: "dad" | "home" = "dad";
let capabilities: CodecCapabilitySummary | null = null;
let wakeLockSentinel: WakeLockSentinel | null = null;
let activeDiagTab: StreamRole = "publish";
let clockRafId: number | null = null;

const logs: LogEntry[] = [];
const MAX_LOGS = 200;

const snapshots: Record<StreamRole, DiagnosticSnapshot | null> = {
  publish: null,
  peer: null,
  pocket4: null,
};
const summaries: Record<StreamRole, SessionHealthSummary | null> = {
  publish: null,
  peer: null,
  pocket4: null,
};

let publishSession: MediaSession | null = null;
let peerSession: MediaSession | null = null;
let pocket4Session: MediaSession | null = null;

const networkObserver = new NetworkChangeObserver({ interfaceDebounceMs: 800 });

const deviceManager = new MediaDeviceManager({
  cameraReleaseDelayMs: 150,
  onTrackEnded: (kind) => {
    appendLog("publish", "warn", `OS/hardware ended local ${kind} track — triggering auto-reacquire`);
    void publishSession?.handleLocalTrackEnded(kind);
  },
  onTrackMuteChanged: (kind, muted) => {
    appendLog("publish", muted ? "warn" : "info", `Local ${kind} track hardware muted=${muted}`);
    updateAudioTrackInspector();
  },
  onDeviceChange: () => {
    appendLog("system", "info", "Audio/video device list changed (e.g., Bluetooth headset)");
    updateAudioTrackInspector();
  },
  onLog: (level, msg) => appendLog("publish", level, msg),
});

const peerAudioController = new AudioController({
  onPlaybackStateChange: (state) => {
    if (state.autoplayBlocked || state.audioSuspended) {
      audioBannerEl.classList.remove("hidden");
      audioBannerTextEl.textContent = state.autoplayBlocked
        ? "远端声音被浏览器自动播放策略阻止，请轻点恢复声音。"
        : `远端音频已暂停（${state.lastError ?? "需手动恢复"}）。`;
    } else {
      audioBannerEl.classList.add("hidden");
    }
  },
  onLog: (level, msg) => appendLog("peer", level, msg),
});

const pocket4AudioController = new AudioController({
  onLog: (level, msg) => appendLog("pocket4", level, msg),
});

function appendLog(
  stream: StreamRole | "system",
  level: "info" | "warn" | "error",
  message: string,
): void {
  const ts = new Date().toISOString().slice(11, 23);
  logs.push({ ts, stream, level, message: redactSensitiveText(message) });
  if (logs.length > MAX_LOGS) {
    logs.shift();
  }
  eventLogEl.textContent = logs
    .slice(-80)
    .map((l) => `[${l.ts}] [${l.stream}] [${l.level.toUpperCase()}] ${l.message}`)
    .join("\n");
  eventLogEl.scrollTop = eventLogEl.scrollHeight;
}

function getAuthCredentials(): AuthCredentials {
  return {
    user: cfgUserEl.value.trim(),
    pass: cfgPassEl.value,
  };
}

function applyRolePreset(role: "dad" | "home"): void {
  currentRole = role;
  if (role === "dad") {
    cfgPublishPathEl.value = "test/dad";
    cfgPeerPathEl.value = "test/home";
    cfgPocket4PathEl.value = "live/pocket4";
    cfgUserEl.value = "m0_dad";
    pubPresetEl.value = "audio-only";
  } else {
    cfgPublishPathEl.value = "test/home";
    cfgPeerPathEl.value = "test/dad";
    cfgPocket4PathEl.value = "live/pocket4";
    cfgUserEl.value = "m0_home";
    pubPresetEl.value = "480p";
  }
  appendLog("system", "info", `Switched role preset to ${role.toUpperCase()}`);
}

function formatVal(val: unknown, suffix = ""): string {
  if (val === null || val === undefined || val === "") {
    return "N/A";
  }
  return `${String(val)}${suffix}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setBadge(el: HTMLElement, text: string, variant: string): void {
  el.textContent = text;
  el.className = `badge badge-${variant}`;
}

function gradeToBadgeVariant(grade: QualityGrade): string {
  if (grade === "good") return "ok";
  if (grade === "warn") return "reconnecting";
  if (grade === "bad") return "fault";
  return "idle";
}

function refreshOverallSummary(): void {
  healthSummaryBoxEl.textContent = formatCompactHealthSummary(snapshots, summaries);

  const grades = (["publish", "peer", "pocket4"] as StreamRole[])
    .map((k) => summaries[k]?.grade)
    .filter((g): g is QualityGrade => Boolean(g && g !== "unknown"));

  let overall: QualityGrade = "unknown";
  if (grades.includes("bad")) overall = "bad";
  else if (grades.includes("warn")) overall = "warn";
  else if (grades.includes("good")) overall = "good";

  setBadge(overallGradeEl, overall.toUpperCase(), gradeToBadgeVariant(overall));
}

function updateStreamCard(
  streamKey: StreamRole,
  snapshot: DiagnosticSnapshot,
  summary: SessionHealthSummary,
): void {
  snapshots[streamKey] = snapshot;
  summaries[streamKey] = summary;

  const statusEl = $<HTMLSpanElement>(`status-${streamKey}`);
  const faultEl = $<HTMLSpanElement>(`fault-${streamKey}`);
  const briefEl = $<HTMLDivElement>(`brief-${streamKey}`);

  setBadge(statusEl, snapshot.lifecycleState, snapshot.lifecycleState);
  setBadge(
    faultEl,
    snapshot.faultCategory,
    snapshot.faultCategory === "NONE" ? "ok" : "fault",
  );

  const codec =
    snapshot.negotiatedVideoCodec?.split(" ")[0] ?? snapshot.negotiatedAudioCodec ?? "N/A";
  briefEl.textContent = [
    `Grade:${summary.grade.toUpperCase()}`,
    `ICE:${formatVal(snapshot.iceConnectionState)}`,
    `Proto:${formatVal(snapshot.transportProtocol)}`,
    `Pair:${formatVal(snapshot.localCandidateType)}->${formatVal(snapshot.remoteCandidateType)}`,
    `Codec:${codec}`,
    `Rate:${formatVal(snapshot.bitrateKbps, "kbps")}`,
    `RTT:${formatVal(snapshot.rttMs, "ms")}`,
    `FPS:${formatVal(snapshot.framesPerSecond)}`,
    `Freeze:${summary.totalFreezeDelta}`,
  ].join(" | ");

  refreshOverallSummary();
  if (activeDiagTab === streamKey) {
    renderDiagnosticsTable();
  }
}

function renderDiagnosticsTable(): void {
  const snap = snapshots[activeDiagTab];
  const sum = summaries[activeDiagTab];
  if (!snap) {
    diagTableEl.innerHTML = `<div class="kv-item"><div class="kv-key">状态</div><div class="kv-val">尚未启动此流</div></div>`;
    return;
  }

  const rows: Array<[string, string]> = [
    ["Objective Grade", sum ? sum.grade.toUpperCase() : "N/A"],
    ["Lifecycle State", formatVal(snap.lifecycleState)],
    ["PeerConnection State", formatVal(snap.peerConnectionState)],
    ["ICE Gathering State", formatVal(snap.iceGatheringState)],
    ["ICE Connection State", formatVal(snap.iceConnectionState)],
    ["Signaling State", formatVal(snap.signalingState)],
    ["Selected Candidate Pair", formatVal(snap.selectedCandidatePair)],
    ["Local Candidate Type", formatVal(snap.localCandidateType)],
    ["Remote Candidate Type", formatVal(snap.remoteCandidateType)],
    ["Transport Protocol", formatVal(snap.transportProtocol)],
    ["ICE Server", formatVal(snap.iceServer)],
    ["Negotiated Video Codec", formatVal(snap.negotiatedVideoCodec)],
    ["Negotiated Audio Codec", formatVal(snap.negotiatedAudioCodec)],
    ["RTT (current / max)", `${formatVal(snap.rttMs)} / ${formatVal(sum?.maxRttMs)} ms`],
    ["Jitter (current / max)", `${formatVal(snap.jitterMs)} / ${formatVal(sum?.maxJitterMs)} ms`],
    [
      "Packet Loss (cur / max)",
      `${formatVal(snap.packetLossPct)} / ${formatVal(sum?.maxPacketLossPct)} %`,
    ],
    [
      snap.direction === "publish" ? "Sent Bitrate" : "Received Bitrate",
      formatVal(snap.bitrateKbps, " kbps"),
    ],
    [
      "Video / Audio Bitrate",
      `${formatVal(snap.videoBitrateKbps)} / ${formatVal(snap.audioBitrateKbps)} kbps`,
    ],
    [
      snap.direction === "publish" ? "Frames Encoded" : "Frames Received",
      formatVal(snap.framesReceived),
    ],
    ["Frames Decoded", formatVal(snap.framesDecoded)],
    [
      "FPS (cur / min / avg)",
      `${formatVal(snap.framesPerSecond)} / ${formatVal(sum?.minFps)} / ${formatVal(sum?.avgFps)}`,
    ],
    ["Freeze Count (total delta)", `${formatVal(snap.freezeCount)} (Δ${sum?.totalFreezeDelta ?? 0})`],
    [
      "Last Frame Timestamp",
      snap.lastFrameTimestamp
        ? new Date(snap.lastFrameTimestamp).toISOString().slice(11, 23)
        : "N/A",
    ],
    [
      "Connect / Recovery ms",
      `${formatVal(sum?.firstConnectMs)} / ${formatVal(sum?.lastRecoveryMs)} ms`,
    ],
    ["Reconnect / TrackEnded", `${snap.reconnectCount} / ${sum?.trackEndedCount ?? 0}`],
    ["Watchdog Fault", formatVal(snap.faultCategory)],
    ["MediaMTX Session ID", formatVal(snap.sessionId)],
    ["Page Visibility", formatVal(snap.pageVisibility)],
    ["Last Error", formatVal(snap.lastError)],
  ];

  diagTableEl.innerHTML = rows
    .map(
      ([k, v]) =>
        `<div class="kv-item"><div class="kv-key">${escapeHtml(k)}</div><div class="kv-val">${escapeHtml(v)}</div></div>`,
    )
    .join("");
}

function updateAudioTrackInspector(): void {
  const stream = deviceManager.currentStream;
  if (!stream) {
    audioSettingsEl.textContent =
      "当前未采集麦克风（开始推流后显示真实采样率 / 蓝牙设备 / AEC 参数）";
    return;
  }
  const audioTrack = stream.getAudioTracks()[0];
  const videoTrack = stream.getVideoTracks()[0];
  const aSettings = audioTrack?.getSettings?.() ?? {};
  const vSettings = videoTrack?.getSettings?.() ?? {};

  audioSettingsEl.textContent = [
    `Mic: ${audioTrack?.label || "unknown"} | ready=${formatVal(audioTrack?.readyState)} | enabled=${String(audioTrack?.enabled)} | muted=${String(audioTrack?.muted)}`,
    `Audio settings: sampleRate=${formatVal(aSettings.sampleRate)}Hz, ch=${formatVal(aSettings.channelCount)}, AEC=${formatVal(aSettings.echoCancellation)}, NS=${formatVal(aSettings.noiseSuppression)}, AGC=${formatVal(aSettings.autoGainControl)}`,
    videoTrack
      ? `Cam: ${videoTrack.label || "unknown"} | ${formatVal(vSettings.width)}x${formatVal(vSettings.height)}@${formatVal(vSettings.frameRate)}fps (${formatVal(vSettings.facingMode)})`
      : "Cam: Audio-only mode (no video capture)",
  ].join("\n");
}

function bindLocalPreview(stream: MediaStream | null): void {
  if (!stream || stream.getVideoTracks().length === 0) {
    videoLocalEl.srcObject = null;
    return;
  }
  // Always bind a fresh video-only MediaStream reference to prevent Chromium black-screen on switch
  const preview = new MediaStream(stream.getVideoTracks());
  videoLocalEl.srcObject = preview;
  videoLocalEl.muted = true;
  videoLocalEl.playsInline = true;
  void videoLocalEl.play().catch(() => {});
}

async function refreshCapabilities(): Promise<void> {
  capabilities = await detectCodecCapabilities();
  const c = capabilities;
  const items: Array<[string, string]> = [
    ["Secure Context (HTTPS)", c.secureContext ? "YES" : "NO (getUserMedia 将被阻止)"],
    ["WebRTC H.265 Receive (SDP)", c.webrtcH265ReceiveAdvertised ? "Advertised" : "NOT advertised"],
    ["WebRTC H.264 Send", c.webrtcH264SendAdvertised ? "Advertised" : "NOT advertised"],
    ["WebRTC Opus", c.webrtcOpusAdvertised ? "Advertised" : "NOT advertised"],
    [
      "MediaCapabilities H.265",
      c.mediaCapabilitiesH265
        ? `supported=${c.mediaCapabilitiesH265.supported}, smooth=${c.mediaCapabilitiesH265.smooth}, powerEfficient=${c.mediaCapabilitiesH265.powerEfficient}`
        : "N/A (以实测解码为准)",
    ],
    ["Wake Lock / rVFC", `${c.hasWakeLock ? "YES" : "NO"} / ${c.hasRequestVideoFrameCallback ? "YES" : "NO"}`],
  ];

  capsSummaryEl.innerHTML = items
    .map(
      ([k, v]) =>
        `<div class="kv-item"><div class="kv-key">${escapeHtml(k)}</div><div class="kv-val">${escapeHtml(v)}</div></div>`,
    )
    .join("");
  envSecureEl.textContent = `HTTPS: ${c.secureContext ? "OK" : "INSECURE"}`;
}

// --- Publish (WHIP) actions ---
function setPublishControls(active: boolean): void {
  const hasVideo = Boolean(deviceManager.currentStream?.getVideoTracks().length);
  btnPubStart.disabled = active;
  btnPubMute.disabled = !active;
  btnPubCam.disabled = !active || !hasVideo;
  btnPubFlip.disabled = !active || !hasVideo || deviceManager.isSwitchingCamera;
  btnPubRebuild.disabled = !active;
  btnPubStop.disabled = !active;
  btnPubMute.textContent = deviceManager.isAudioMuted ? "取消静音" : "静音麦";
  btnPubCam.textContent = deviceManager.isVideoPaused ? "开启视频" : "关视频";
}

async function startPublish(): Promise<void> {
  await stopPublish();
  const preset = pubPresetEl.value as PublishVideoPreset;
  const maxBitrateKbps = Number(pubBitrateEl.value) || 900;

  let endpointUrl: string;
  try {
    endpointUrl = buildMediaEndpointUrl(cfgBaseUrlEl.value, cfgPublishPathEl.value, "whip");
  } catch (err) {
    appendLog("publish", "error", String(err));
    return;
  }

  try {
    const stream = await deviceManager.acquire({
      preset,
      echoCancellation: pubAecEl.checked,
      noiseSuppression: pubNsEl.checked,
      autoGainControl: pubAgcEl.checked,
    });
    bindLocalPreview(stream);
    updateAudioTrackInspector();
  } catch (err) {
    appendLog("publish", "error", `getUserMedia failed: ${String(err)}`);
    return;
  }

  publishSession = new MediaSession({
    streamKey: "publish",
    direction: "publish",
    endpointUrl,
    auth: getAuthCredentials(),
    deviceManager,
    networkObserver,
    preferredVideoCodec: pubH264El.checked ? "video/h264" : undefined,
    maxVideoBitrateKbps: preset === "audio-only" ? undefined : maxBitrateKbps,
    audioBitrateKbps: 32,
    autoRecoverOnStall: true,
    autoRecoverOnNetworkChange: true,
    onStateChange: (s) => setBadge($("status-publish"), s, s),
    onDiagnostics: (snap, sum) => updateStreamCard("publish", snap, sum),
    onStreamReacquired: (fresh) => {
      bindLocalPreview(fresh);
      updateAudioTrackInspector();
    },
    onCircuitBreakerOpen: (reason) => appendLog("publish", "error", reason),
    onLog: (level, msg) => appendLog("publish", level, msg),
  });

  setPublishControls(true);
  await publishSession.start();
}

async function stopPublish(): Promise<void> {
  if (publishSession) {
    await publishSession.stop();
    publishSession = null;
  }
  deviceManager.release();
  bindLocalPreview(null);
  updateAudioTrackInspector();
  snapshots.publish = null;
  summaries.publish = null;
  setPublishControls(false);
  setBadge($("status-publish"), "idle", "idle");
  setBadge($("fault-publish"), "NONE", "ok");
  $("brief-publish").textContent = "已停止（本地设备与服务端会话已清理）";
  refreshOverallSummary();
}

async function flipCamera(): Promise<void> {
  if (!publishSession?.publisher || deviceManager.isSwitchingCamera) {
    return;
  }
  btnPubFlip.disabled = true;
  try {
    const pub = publishSession.publisher;
    await deviceManager.switchCamera({
      onDetachVideoTrack: async () => {
        await pub.replaceVideoTrack(null);
      },
      onAttachVideoTrack: async (track) => {
        await pub.replaceVideoTrack(track);
      },
      onPreviewStreamUpdated: (freshStream) => {
        bindLocalPreview(freshStream);
        updateAudioTrackInspector();
      },
    });
  } catch (err) {
    appendLog("publish", "error", `Camera switch failed: ${String(err)}`);
  } finally {
    setPublishControls(Boolean(publishSession));
  }
}

// --- Peer Call (WHEP) actions ---
function setPeerControls(active: boolean): void {
  btnPeerStart.disabled = active;
  btnPeerUnlock.disabled = !active;
  btnPeerRebuild.disabled = !active;
  btnPeerStop.disabled = !active;
}

async function startPeer(): Promise<void> {
  await stopPeer();
  let endpointUrl: string;
  try {
    endpointUrl = buildMediaEndpointUrl(cfgBaseUrlEl.value, cfgPeerPathEl.value, "whep");
  } catch (err) {
    appendLog("peer", "error", String(err));
    return;
  }

  peerSession = new MediaSession({
    streamKey: "peer",
    direction: "subscribe",
    endpointUrl,
    auth: getAuthCredentials(),
    includeVideoTransceiver: true,
    includeAudioTransceiver: true,
    autoRecoverOnStall: peerWatchdogRecoverEl.checked,
    autoRecoverOnNetworkChange: peerWatchdogRecoverEl.checked,
    networkObserver,
    getVideoElement: () => videoPeerEl,
    onStreamReady: (stream) => {
      const mode = peerAudioModeEl.value as AudioPlaybackMode;
      void peerAudioController.attachOutput(videoPeerEl, stream, { muted: false, mode });
    },
    onStateChange: (s) => setBadge($("status-peer"), s, s),
    onDiagnostics: (snap, sum) => updateStreamCard("peer", snap, sum),
    onCircuitBreakerOpen: (reason) => appendLog("peer", "error", reason),
    onLog: (level, msg) => appendLog("peer", level, msg),
  });

  setPeerControls(true);
  await peerSession.start();
}

async function stopPeer(): Promise<void> {
  if (peerSession) {
    await peerSession.stop();
    peerSession = null;
  }
  peerAudioController.detach();
  snapshots.peer = null;
  summaries.peer = null;
  setPeerControls(false);
  setBadge($("status-peer"), "idle", "idle");
  setBadge($("fault-peer"), "NONE", "ok");
  $("brief-peer").textContent = "已停止";
  refreshOverallSummary();
}

// --- Pocket 4 Live (WHEP, strictly muted, video-only default) ---
function setPocket4Controls(active: boolean): void {
  btnP4Start.disabled = active;
  btnP4Rebuild.disabled = !active;
  btnP4Stop.disabled = !active;
}

async function startPocket4(): Promise<void> {
  await stopPocket4();
  let endpointUrl: string;
  try {
    endpointUrl = buildMediaEndpointUrl(cfgBaseUrlEl.value, cfgPocket4PathEl.value, "whep");
  } catch (err) {
    appendLog("pocket4", "error", String(err));
    return;
  }

  pocket4Session = new MediaSession({
    streamKey: "pocket4",
    direction: "subscribe",
    endpointUrl,
    auth: getAuthCredentials(),
    includeVideoTransceiver: true,
    includeAudioTransceiver: !p4VideoOnlyEl.checked,
    preferredVideoCodec: p4PreferH265El.checked ? "video/h265" : undefined,
    autoRecoverOnStall: p4WatchdogRecoverEl.checked,
    autoRecoverOnNetworkChange: p4WatchdogRecoverEl.checked,
    networkObserver,
    getVideoElement: () => videoPocket4El,
    onStreamReady: (stream) => {
      void pocket4AudioController.attachOutput(videoPocket4El, stream, {
        muted: true,
        mode: "element",
      });
    },
    onStateChange: (s) => setBadge($("status-pocket4"), s, s),
    onDiagnostics: (snap, sum) => updateStreamCard("pocket4", snap, sum),
    onCircuitBreakerOpen: (reason) => appendLog("pocket4", "error", reason),
    onLog: (level, msg) => appendLog("pocket4", level, msg),
  });

  setPocket4Controls(true);
  await pocket4Session.start();
}

async function stopPocket4(): Promise<void> {
  if (pocket4Session) {
    await pocket4Session.stop();
    pocket4Session = null;
  }
  pocket4AudioController.detach();
  snapshots.pocket4 = null;
  summaries.pocket4 = null;
  setPocket4Controls(false);
  setBadge($("status-pocket4"), "idle", "idle");
  setBadge($("fault-pocket4"), "NONE", "ok");
  $("brief-pocket4").textContent = "已停止";
  refreshOverallSummary();
}

async function stopAll(): Promise<void> {
  await Promise.all([stopPublish(), stopPeer(), stopPocket4()]);
  await releaseWakeLock();
  appendLog("system", "info", "All sessions stopped and resources released");
}

async function toggleWakeLock(): Promise<void> {
  if (wakeLockSentinel) {
    await releaseWakeLock();
    return;
  }
  if (!("wakeLock" in navigator)) {
    appendLog("system", "warn", "Screen Wake Lock API not supported on this browser");
    return;
  }
  try {
    wakeLockSentinel = await navigator.wakeLock.request("screen");
    btnWakeLock.textContent = "释放 Wake Lock (已激活)";
    wakeLockSentinel.addEventListener("release", () => {
      wakeLockSentinel = null;
      btnWakeLock.textContent = "开启 Wake Lock";
      appendLog("system", "info", "Wake Lock released");
    });
    appendLog("system", "info", "Wake Lock acquired");
  } catch (err) {
    appendLog("system", "warn", `Wake Lock request failed: ${String(err)}`);
  }
}

async function releaseWakeLock(): Promise<void> {
  if (wakeLockSentinel) {
    await wakeLockSentinel.release().catch(() => {});
    wakeLockSentinel = null;
    btnWakeLock.textContent = "开启 Wake Lock";
  }
}

function toggleLatencyClock(): void {
  if (clockRafId !== null) {
    cancelAnimationFrame(clockRafId);
    clockRafId = null;
    btnClockToggle.textContent = "启动毫秒计时器";
    latencyPulseEl.classList.remove("active");
    return;
  }
  btnClockToggle.textContent = "停止毫秒计时器";
  const tick = (): void => {
    const now = new Date();
    const h = String(now.getHours()).padStart(2, "0");
    const m = String(now.getMinutes()).padStart(2, "0");
    const s = String(now.getSeconds()).padStart(2, "0");
    const ms = String(now.getMilliseconds()).padStart(3, "0");
    latencyClockEl.textContent = `${h}:${m}:${s}.${ms}`;
    latencyPulseEl.classList.toggle("active", now.getMilliseconds() < 200);
    clockRafId = requestAnimationFrame(tick);
  };
  clockRafId = requestAnimationFrame(tick);
}

async function copyTextWithFallback(text: string, filename: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    appendLog("system", "info", `${label} copied to clipboard`);
  } catch {
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    appendLog("system", "info", `${label} downloaded`);
  }
}

// --- Event wiring ---
cfgBaseUrlEl.value = window.location.origin;

$("preset-dad").addEventListener("click", () => applyRolePreset("dad"));
$("preset-home").addEventListener("click", () => applyRolePreset("home"));

$("btn-start-preset").addEventListener("click", () => {
  void (async () => {
    await startPublish();
    await startPeer();
    if (currentRole === "home") {
      await startPocket4();
    }
  })();
});
$("btn-stop-all").addEventListener("click", () => void stopAll());
btnWakeLock.addEventListener("click", () => void toggleWakeLock());
$("btn-copy-summary").addEventListener("click", () => {
  const summary = formatCompactHealthSummary(snapshots, summaries);
  void copyTextWithFallback(
    summary,
    `pocketfamily-summary-${Date.now()}.txt`,
    "5-line objective summary",
  );
});
$("btn-export").addEventListener("click", () => {
  const json = buildSanitizedDiagnosticsJson({
    rolePreset: currentRole,
    userAgent: navigator.userAgent,
    online: navigator.onLine,
    visibility: document.visibilityState,
    capabilities,
    audioTrackSettings: deviceManager.currentStream?.getAudioTracks()[0]?.getSettings?.() ?? null,
    videoTrackSettings: deviceManager.currentStream?.getVideoTracks()[0]?.getSettings?.() ?? null,
    snapshots,
    summaries,
    recentLogs: logs,
  });
  void copyTextWithFallback(
    json,
    `pocketfamily-m1-diag-${Date.now()}.json`,
    "Sanitized diagnostics JSON",
  );
});
$("btn-refresh-caps").addEventListener("click", () => void refreshCapabilities());

btnPubStart.addEventListener("click", () => void startPublish());
btnPubStop.addEventListener("click", () => void stopPublish());
btnPubRebuild.addEventListener("click", () => void publishSession?.rebuild("manual button"));
btnPubMute.addEventListener("click", () => {
  deviceManager.setAudioMuted(!deviceManager.isAudioMuted);
  setPublishControls(Boolean(publishSession));
  updateAudioTrackInspector();
  appendLog("publish", "info", `Microphone ${deviceManager.isAudioMuted ? "muted" : "unmuted"}`);
});
btnPubCam.addEventListener("click", () => {
  deviceManager.setVideoPaused(!deviceManager.isVideoPaused);
  setPublishControls(Boolean(publishSession));
  updateAudioTrackInspector();
  appendLog("publish", "info", `Camera video ${deviceManager.isVideoPaused ? "paused" : "resumed"}`);
});
btnPubFlip.addEventListener("click", () => void flipCamera());
pubBitrateEl.addEventListener("change", () => {
  const kbps = Number(pubBitrateEl.value);
  if (publishSession?.publisher && kbps > 0) {
    void publishSession.publisher.setMaxVideoBitrate(kbps).catch(() => {});
  }
});

btnPeerStart.addEventListener("click", () => void startPeer());
btnPeerStop.addEventListener("click", () => void stopPeer());
btnPeerRebuild.addEventListener("click", () => void peerSession?.rebuild("manual button"));
const unlockPeerAudio = (): void => {
  void peerAudioController.resumeFromUserGesture().then((s) => {
    appendLog("peer", "info", `Audio resume requested (blocked=${s.autoplayBlocked}, mode=${s.mode})`);
  });
};
btnPeerUnlock.addEventListener("click", unlockPeerAudio);
$("btn-banner-unlock").addEventListener("click", unlockPeerAudio);
peerAudioModeEl.addEventListener("change", () => {
  const stream = peerSession?.reader?.currentStream;
  if (stream) {
    const mode = peerAudioModeEl.value as AudioPlaybackMode;
    void peerAudioController.attachOutput(videoPeerEl, stream, { muted: false, mode });
    appendLog("peer", "info", `Switched peer audio output mode -> ${mode}`);
  }
});

btnP4Start.addEventListener("click", () => void startPocket4());
btnP4Stop.addEventListener("click", () => void stopPocket4());
btnP4Rebuild.addEventListener("click", () => void pocket4Session?.rebuild("manual button"));

btnClockToggle.addEventListener("click", toggleLatencyClock);
$("btn-clear-logs").addEventListener("click", () => {
  logs.length = 0;
  eventLogEl.textContent = "";
});

document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    activeDiagTab = (btn.dataset.tab as StreamRole) ?? "publish";
    renderDiagnosticsTable();
  });
});

// Observe network/visibility transitions for top status pills & log visibility
const updateEnvPills = (): void => {
  envNetEl.textContent = `NET: ${navigator.onLine ? "online" : "offline"}`;
  envVisEl.textContent = `VIS: ${document.visibilityState}`;
};

networkObserver.subscribe((evt) => {
  updateEnvPills();
  appendLog(
    "system",
    evt.kind === "offline" || evt.kind === "interface_changed" ? "warn" : "info",
    `NetworkObserver: ${evt.kind} (${evt.detail})`,
  );
});

updateEnvPills();
applyRolePreset("dad");
renderDiagnosticsTable();
refreshOverallSummary();
void refreshCapabilities();
