import {
  AudioController,
  AudioRecoveryController,
  AudioSessionManager,
  AudioTrackManager,
  BackgroundAudioManager,
  MediaDeviceManager,
  MediaSession,
  NetworkChangeObserver,
  RTCBackgroundMonitor,
  WhepReader,
  buildSanitizedDiagnosticsJson,
  detectCodecCapabilities,
  formatCompactHealthSummary,
  type AudioPlaybackState,
  type AudioSessionSnapshot,
} from "@pocketfamily/rtc-core";
import type {
  AudioMuteStrategy,
  BackgroundCallLifecycleState,
  CallHistoryEntry,
  CallMode,
  CallSessionSnapshot,
  CameraFacingMode,
  CodecCapabilitySummary,
  DeviceInfo,
  DiagnosticSnapshot,
  IosAudioDiagnosticsSnapshot,
  LogEntry,
  MemberRole,
  PresenceSnapshot,
  ServerWsMessage,
  SessionHealthSummary,
  SessionLifecycleState,
  StreamRole,
} from "@pocketfamily/shared";
import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import { ApiClient } from "../services/api";
import { LocalCallIntents } from "../services/local-call-intent";
import { isPhoneCameraNotConfigured, PhoneCameraPublisher, type PhoneCameraPublisherEvents } from "../services/phone-camera";
import { detectPushSupport, readExistingBrowserPush, subscribeBrowserPush, type PushSupportInfo } from "../services/push";
import { WeakNetworkController, type NetworkAdaptationLevel } from "../services/weak-network";
import { SignalingWsClient } from "../services/ws-client";

const THEME_STORAGE_KEY = "pf_theme_v1";

export type AppTheme = "light" | "dark";

export interface VideoElementBindings {
  local: HTMLVideoElement | null;
  peer: HTMLVideoElement | null;
  pocket4: HTMLVideoElement | null;
}

function formatLogTime(date = new Date()): string {
  return date.toISOString().slice(11, 23);
}

export const useAppStore = defineStore("pocketfamily", () => {
  // --- Auth & Device ---
  const device = ref<DeviceInfo | null>(null);
  const authError = ref<string | null>(null);
  const pairingBusy = ref(false);
  const devices = ref<DeviceInfo[]>([]);
  const currentDeviceId = ref<string | null>(null);

  // --- Theme & Modals ---
  const theme = ref<AppTheme>(loadInitialTheme());
  const settingsOpen = ref(false);
  const diagnosticsOpen = ref(false);
  const toastMessage = ref<string | null>(null);
  const sessionReplacedReason = ref<string | null>(null);

  // --- Realtime Presence & Call ---
  const wsConnected = ref(false);
  const presence = ref<PresenceSnapshot>({
    dadOnline: false,
    homeOnline: false,
    pocket4Online: false,
    pocket4ReadySince: null,
    activeCall: null,
    serverTime: Date.now(),
  });
  const callHistory = ref<CallHistoryEntry[]>([]);
  const callDurationSec = ref(0);

  // --- Local Media Controls ---
  const audioMuted = ref(false);
  const audioMuteStrategy = ref<AudioMuteStrategy>("track-enabled");
  const cameraEnabled = ref(false);
  const phoneCameraLease = shallowRef<symbol | null>(null);
  const phoneCameraBusy = computed(() => phoneCameraLease.value !== null);
  const viewingPeerPhoneCamera = ref(false);
  let legacyCameraOpenings = 0;
  const cameraFacing = ref<CameraFacingMode>("user");
  const switchingCamera = ref(false);
  const pocket4AudioMuted = ref(true);
  const pocket4HasAudioTrack = ref(false);
  const pocket4UserWatchEnabled = ref(false);
  const localPocket4InCall = ref(false);
  const pocket4Fullscreen = ref(false);
  const backgroundVideoPaused = ref(false);

  // --- Streams (shallowRef avoids Vue proxying native MediaStream objects) ---
  const localStream = shallowRef<MediaStream | null>(null);
  const peerStream = shallowRef<MediaStream | null>(null);
  const pocket4Stream = shallowRef<MediaStream | null>(null);

  // --- Lifecycle & Diagnostics ---
  const backgroundLifecycleState = ref<BackgroundCallLifecycleState>("IDLE");
  const streamStates = ref<Record<StreamRole, SessionLifecycleState>>({
    publish: "idle",
    peer: "idle",
    pocket4: "idle",
  });
  const snapshots = ref<Record<StreamRole, DiagnosticSnapshot | null>>({
    publish: null,
    peer: null,
    pocket4: null,
  });
  const summaries = ref<Record<StreamRole, SessionHealthSummary | null>>({
    publish: null,
    peer: null,
    pocket4: null,
  });
  const capabilities = ref<CodecCapabilitySummary | null>(null);
  const recentLogs = ref<LogEntry[]>([]);

  const audioSessionState = ref<AudioSessionSnapshot>({
    supported: false,
    type: null,
    appliedPlayAndRecord: false,
    lastError: null,
    autoplayBlocked: false,
    audioElementState: null,
  });
  const pocket4AudioState = ref<AudioPlaybackState>({
    mode: "element",
    muted: true,
    autoplayBlocked: false,
    audioSuspended: false,
    lastError: null,
  });

  const networkAdaptationLevel = ref<NetworkAdaptationLevel>("normal");
  const weakNetworkNotice = ref<string | null>(null);
  const circuitBreakerNotice = ref<string | null>(null);

  // --- Web Push ---
  const pushSupport = ref<PushSupportInfo>(detectPushSupport());
  const pushServerEnabled = ref(false);
  const pushSubscribed = ref(false);
  const pushBusy = ref(false);
  let pushVapidPublicKey: string | null = null;

  // --- Non-reactive Controllers & Handles ---
  let initialized = false;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let callClockTimer: ReturnType<typeof setInterval> | null = null;
  let wakeLockSentinel: WakeLockSentinel | null = null;
  let activeCallMediaId: string | null = null;
  let activeCallMode: CallMode | null = null;
  let callGeneration = 0;
  let cameraSwitchOperation = 0;
  let cameraRecovery: Promise<void> | null = null;
  const cameraIntent = ref<{ callId: string; enabled: boolean } | null>(null);
  let muteOperation = 0;
  const locallyEndedCallId = ref<string | null>(null);
  const mediaConsentCallId = ref<string | null>(null);
  const localCallIntents = new LocalCallIntents();
  let pendingDialConsent: { attemptId: string | null; expiresAt: number; showPocket: boolean } | null = null;
  let localPocketPreferenceCallId: string | null = null;
  let signalRevision = 0;
  let syncLocalIntentsOnPresence = false;
  let activeCallPublishHasVideo = false;
  let activeCallPeerHasVideo = false;
  let pausedByWeakNetwork = false;
  const externalPausedByWeakNetwork = ref(false);
  let lastAudioError: string | null = null;
  const microphoneCaptureFailed = ref(false);

  let publishSession: MediaSession | null = null;
  let peerSession: MediaSession | null = null;
  let pocket4Session: MediaSession | null = null;
  let cleanupPocket4TrackListeners: (() => void) | null = null;

  let callVideos: VideoElementBindings = { local: null, peer: null, pocket4: null };
  let homePreviewVideoEl: HTMLVideoElement | null = null;

  const networkObserver = new NetworkChangeObserver();
  const weakNetwork = new WeakNetworkController();
  let lastWeakNetworkEvalAt = 0;
  let weakNetworkSuppressUntil = 0;

  // 1. iOS AudioSession + Persistent DOM-Independent HTMLAudioElement (Remote Peer Voice)
  const audioSession = new AudioSessionManager({
    onStateChange: (st) => {
      audioSessionState.value = st;
    },
    onPlaybackInterrupted: (cause, detail) => {
      if (!isInActiveCall.value) return;
      backgroundAudio.recordInterruption(cause, detail);
      if (!backgroundAudio.isBackgrounded) {
        void audioRecovery.handleFailure("audio_playback_interrupted");
      }
    },
    onDeviceChange: () => {
      pushLog("system", "info", "Audio device route changed (AirPods/Bluetooth/Speaker)");
      if (isInActiveCall.value) {
        backgroundAudio.recordInterruption("device_change", "Audio device list changed");
        if (!backgroundAudio.isBackgrounded) {
          void audioRecovery.handleFailure("audio_playback_interrupted");
        }
      }
    },
    onLog: (level, msg) => pushLog("peer", level, msg),
  });

  // 2. Decoupled Microphone AudioTrackManager (never stopped by video toggles or backgrounding)
  const audioTrackManager = new AudioTrackManager({
    muteStrategy: audioMuteStrategy.value,
    onTrackInterrupted: (cause, detail) => {
      if (!isInActiveCall.value) return;
      backgroundAudio.recordInterruption(cause, detail);
      if (cause === "track_ended") {
        void audioRecovery.handleFailure("audio_track_ended", "publish");
      } else if (cause === "system_track_muted") {
        void audioRecovery.handleFailure("audio_track_muted", "publish");
      }
    },
    onTrackResumed: () => {
      if (isInActiveCall.value && backgroundAudio.lifecycleState === "INTERRUPTED") {
        backgroundAudio.markRecovered();
      }
    },
    onLog: (level, msg) => pushLog("publish", level, msg),
  });

  // 3. Camera / Video Device Manager (uses audioTrackManager's persistent mic track!)
  const deviceManager = new MediaDeviceManager({
    cameraReleaseDelayMs: 150,
    onTrackEnded: (kind) => {
      if (kind === "video") {
        pushLog("publish", "warn", "Local video track ended by OS/hardware");
        void audioRecovery.handleFailure("video_track_failed", "publish");
      }
    },
    onTrackMuteChanged: (kind, muted) => {
      if (kind === "video") {
        pushLog("publish", muted ? "warn" : "info", `Local video track hardware mute=${muted}`);
      }
    },
    onLog: (level, msg) => pushLog("publish", level, msg),
  });

  // Pocket 4 solo preview audio controller (kept strictly separate from peer voice AudioSession)
  const pocket4Audio = new AudioController({
    onPlaybackStateChange: (st) => {
      pocket4AudioState.value = st;
    },
    onLog: (level, msg) => pushLog("pocket4", level, msg),
  });

  const api = new ApiClient(() => {
    void handleAuthLost();
  });

  const wsClient = new SignalingWsClient({
    getAccessToken: () => api.accessToken,
    onRefreshToken: async () => {
      const next = await api.refreshAccessToken();
      return next?.accessToken ?? null;
    },
    onAuthRevoked: () => {
      api.setAuth(null);
      void handleAuthLost();
    },
    onMessage: (msg) => handleServerMessage(msg),
    onConnectionChange: (connected) => {
      wsConnected.value = connected;
      syncLocalIntentsOnPresence = connected;
      pushLog(
        "system",
        connected ? "info" : "warn",
        `Signaling WS ${connected ? "connected" : "disconnected"}`,
      );
      // Control Plane != Audio Plane: WS disconnect NEVER ends active call or stops audio
      if (!connected && isInActiveCall.value && !backgroundAudio.isBackgrounded) {
        backgroundAudio.recordInterruption("ws_disconnected", "Control WebSocket disconnected");
      }
    },
  });

  // 4. iOS Background Call Lifecycle Manager (7-state machine)
  const backgroundAudio = new BackgroundAudioManager({
    onStateChange: (next) => {
      backgroundLifecycleState.value = next;
    },
    onEnterBackground: () => {
      // Video power optimization: pause non-essential HD video & local video rendering
      // WITHOUT touching AudioTrack, voice PeerConnections, or remote HTMLAudioElement!
      backgroundVideoPaused.value = true;
      if (cameraEnabled.value && activeCallPublishHasVideo) {
        deviceManager.setVideoPaused(true);
      }
      void reconcileMediaSessions();
      void iosAudioMonitor.sampleOnce();
    },
    onForegroundRecover: (trigger) => {
      if (!hasActiveMediaConsent.value) return;
      void (async () => {
        await audioRecovery.runForegroundRecovery(trigger);
        if (isInActiveCall.value) {
          backgroundAudio.markRecovered();
          void acquireWakeLock();
        }
        await iosAudioMonitor.sampleOnce();
      })();
    },
    onLog: (level, msg) => pushLog("system", level, msg),
  });

  // 5. Staged Failure-Aware Audio Recovery Controller (Section 11)
  const audioRecovery = new AudioRecoveryController(
    {
      inspect: () => ({
        isForeground: !backgroundAudio.isBackgrounded,
        audioPlaybackPaused: audioSession.needsPlaybackRecovery,
        localAudioTrackEnded: !microphoneIntentionallyIdle() && audioTrackManager.hasEndedTrack(),
        localAudioTrackSystemMuted: audioTrackManager.isSystemMuted,
        publishPcState: publishSession?.publisher?.peerConnection?.connectionState ?? null,
        publishIceState: publishSession?.publisher?.peerConnection?.iceConnectionState ?? null,
        publishLifecycleState: streamStates.value.publish,
        publishIntentionallyIdle:
          microphoneIntentionallyIdle() && !deviceManager.currentStream?.getTracks().length,
        peerPcState: peerSession?.reader?.peerConnection?.connectionState ?? null,
        peerIceState: peerSession?.reader?.peerConnection?.iceConnectionState ?? null,
        peerLifecycleState: streamStates.value.peer,
        wsConnected: wsClient.isConnected,
        videoRecoveryNeeded:
          backgroundVideoPaused.value ||
          (activeCall.value?.mode === "external" &&
            presence.value.pocket4Online &&
            myRole.value === "home" &&
            !pocket4Session),
      }),
      resumeAudioElement: async () => audioSession.resumePlayback(),
      reacquireMicrophoneAndAttach: async () => {
        const myGen = callGeneration;
        if (!hasActiveMediaConsent.value || backgroundAudio.isBackgrounded || microphoneIntentionallyIdle()) {
          return false;
        }
        try {
          const fresh = await audioTrackManager.reacquire();
          if (myGen !== callGeneration || !isInActiveCall.value || fresh !== audioTrackManager.publishTrack) {
            return false;
          }
          syncLocalPublishStream();
          const session = publishSession;
          const replaced = (await session?.publisher?.replaceAudioTrack(fresh)) ?? false;
          if (myGen !== callGeneration || !isInActiveCall.value || fresh !== audioTrackManager.publishTrack) {
            return false;
          }
          if (!replaced && publishSession) {
            await publishSession.rebuild("microphone reacquired without sender");
          }
          return true;
        } catch (err) {
          if (myGen === callGeneration && !audioTrackManager.intentionallyDetached) {
            lastAudioError = `Reacquire mic failed: ${String(err)}`;
            pushLog("publish", "error", lastAudioError);
          }
          return false;
        }
      },
      attemptIceRestart: (target) => {
        if (target === "publish") {
          return publishSession?.publisher?.attemptIceRestart() ?? false;
        }
        return peerSession?.reader?.attemptIceRestart() ?? false;
      },
      rebuildAudioSession: async (target, reason) => {
        if (!isInActiveCall.value) return;
        const st = streamStates.value[target];
        if (st === "connecting" || st === "reconnecting") return;
        if (target === "publish" && publishSession) {
          await publishSession.rebuild(`audio-recovery:${reason}`);
        } else if (target === "peer" && peerSession) {
          await peerSession.rebuild(`audio-recovery:${reason}`);
        }
      },
      reconnectSignalingAndSync: async () => {
        wsClient.ensureConnected();
        await refreshPresence("Foreground");
      },
      recoverVideoIndependently: async () => {
        if (backgroundAudio.isBackgrounded || !isInActiveCall.value) return;
        backgroundVideoPaused.value = false;
        if (activeCallPublishHasVideo) {
          deviceManager.setVideoPaused(!cameraEnabled.value || pausedByWeakNetwork);
          if (cameraEnabled.value && !pausedByWeakNetwork &&
              !deviceManager.isSwitchingCamera && deviceManager.hasEndedTrack()) {
            await recoverEndedCamera();
          }
        }
        attachLocalPreview();
        attachPeerVideoOnly();
        await reconcileMediaSessions();
      },
      onRecoveryExhausted: (reason) => {
        lastAudioError = reason;
        circuitBreakerNotice.value = "音频连接多次恢复未成功，点击手动重连";
      },
      onLog: (level, msg) => pushLog("system", level, msg),
    },
    {
      iceDisconnectedGraceMs: 4000,
      iceRestartVerifyMs: 2500,
      maxAttempts: 5,
    },
  );

  // 6. Section 7 & 12 iOS Audio Background Diagnostics Monitor
  const iosAudioMonitor = new RTCBackgroundMonitor(
    {
      getLifecycleState: () => backgroundAudio.lifecycleState,
      getPublishPeerConnection: () => publishSession?.publisher?.peerConnection ?? null,
      getPeerPeerConnection: () => peerSession?.reader?.peerConnection ?? null,
      getRemoteAudioTrack: () => peerStream.value?.getAudioTracks()[0] ?? null,
      getAudioSession: () => audioSession,
      getAudioTrackManager: () => audioTrackManager,
      getLastInterruption: () => backgroundAudio.latestInterruption,
      getReconnectCount: () =>
        (publishSession?.publisher?.totalReconnects ?? 0) +
        (peerSession?.reader?.totalReconnects ?? 0),
      getLastError: () =>
        lastAudioError ?? snapshots.value.publish?.lastError ?? snapshots.value.peer?.lastError ?? null,
    },
    (snap) => {
      iosAudioDiagnostics.value = snap;
    },
  );
  const iosAudioDiagnostics = ref<IosAudioDiagnosticsSnapshot>(iosAudioMonitor.snapshot);

  // --- Computed ---
  const isPaired = computed(() => Boolean(device.value));
  const myRole = computed<MemberRole | null>(() => device.value?.role ?? null);
  const peerRole = computed<MemberRole | null>(() =>
    myRole.value === "dad" ? "home" : myRole.value === "home" ? "dad" : null,
  );
  const peerOnline = computed(() =>
    myRole.value === "dad" ? presence.value.homeOnline : presence.value.dadOnline,
  );
  const peerVoiceOnly = computed(() => peerRole.value === "dad"
    ? presence.value.dadVoiceOnly === true : presence.value.homeVoiceOnly === true);
  const activeCall = computed<CallSessionSnapshot | null>(() => {
    if (!isPaired.value || sessionReplacedReason.value) return null;
    const call = presence.value.activeCall;
    return call?.id === locallyEndedCallId.value ? null : call;
  });

  const isIncomingRinging = computed(
    () =>
      Boolean(
        activeCall.value &&
          activeCall.value.status === "ringing" &&
          activeCall.value.calleeRole === myRole.value,
      ),
  );
  const isOutgoingRinging = computed(
    () =>
      Boolean(
        activeCall.value &&
          activeCall.value.status === "ringing" &&
          activeCall.value.callerRole === myRole.value,
      ),
  );
  const isInActiveCall = computed(
    () =>
      Boolean(
        activeCall.value &&
          (activeCall.value.status === "connecting" ||
            activeCall.value.status === "active" ||
            activeCall.value.status === "reconnecting"),
      ),
  );

  const hasActiveMediaConsent = computed(() => isInActiveCall.value &&
    mediaConsentCallId.value === activeCall.value?.id);

  const autoplayBlocked = computed(
    () => activeCall.value ? audioSessionState.value.autoplayBlocked : pocket4AudioState.value.autoplayBlocked,
  );

  const isReconnectingAny = computed(() => {
    const s = streamStates.value;
    if (isInActiveCall.value) {
      return (
        s.publish === "reconnecting" ||
        s.peer === "reconnecting" ||
        (localPocket4InCall.value && !backgroundVideoPaused.value && s.pocket4 === "reconnecting")
      );
    }
    return s.pocket4 === "reconnecting";
  });

  const voiceSendFailed = computed(() => hasActiveMediaConsent.value && !audioMuted.value &&
    (microphoneCaptureFailed.value || ["failed", "degraded"].includes(streamStates.value.publish)));
  const voiceReceiveFailed = computed(() => hasActiveMediaConsent.value &&
    activeCall.value && !serverAudioMuted(activeCall.value, peerRole.value) &&
    ["failed", "degraded"].includes(streamStates.value.peer));
  const voiceConnectionLabel = computed(() => {
    if (voiceSendFailed.value) return "语音通道未完全接通";
    if (activeCall.value && serverAudioMuted(activeCall.value, peerRole.value)) return "对方已静音";
    if (voiceReceiveFailed.value) return "语音通道未完全接通";
    if (streamStates.value.publish === "reconnecting" || streamStates.value.peer === "reconnecting") {
      return "正在恢复语音连接…";
    }
    if (streamStates.value.peer === "connected" && peerStream.value?.getAudioTracks().length &&
        (audioMuted.value || streamStates.value.publish === "connected")) {
      return audioMuted.value ? "语音通道已连接 · 你已静音" : "语音通道已连接";
    }
    return "正在连接语音…";
  });

  const peerVideoExpected = computed(() => {
    const call = activeCall.value;
    if (!call) return false;
    return myRole.value === "dad" ? call.media.homeVideoEnabled : call.media.dadVideoEnabled;
  });

  const myVideoExpectedFromCall = computed(() => {
    if (phoneCameraBusy.value || peerVoiceOnly.value) return false;
    const call = activeCall.value;
    if (!call) return false;
    const intent = cameraIntent.value;
    if (intent?.callId === call.id) return intent.enabled;
    return serverCameraEnabled(call);
  });

  function serverAudioMuted(call: CallSessionSnapshot, role = myRole.value): boolean {
    return role === "dad" ? call.media.dadAudioMuted : call.media.homeAudioMuted;
  }

  function serverCameraEnabled(call: CallSessionSnapshot): boolean {
    return myRole.value === "dad" ? call.media.dadVideoEnabled : call.media.homeVideoEnabled;
  }

  const shouldWatchPocket4 = computed(() => {
    if (
      !isPaired.value || sessionReplacedReason.value ||
      !presence.value.pocket4Online ||
      externalPausedByWeakNetwork.value ||
      backgroundVideoPaused.value
    ) {
      return false;
    }
    if (isInActiveCall.value) {
      return localPocket4InCall.value;
    }
    return myRole.value === "home" || pocket4UserWatchEnabled.value;
  });

  // --- Helpers ---
  function loadInitialTheme(): AppTheme {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === "light" || saved === "dark") {
        return saved;
      }
      if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
        return "dark";
      }
    } catch {
      // Ignore
    }
    return "light";
  }

  function applyTheme(next: AppTheme): void {
    theme.value = next;
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", next === "dark");
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore
    }
  }

  function toggleTheme(): void {
    applyTheme(theme.value === "light" ? "dark" : "light");
  }

  function showToast(msg: string, durationMs = 3600): void {
    toastMessage.value = msg;
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(() => {
      toastMessage.value = null;
      toastTimer = null;
    }, durationMs);
  }

  function pushLog(stream: StreamRole | "system", level: "info" | "warn" | "error", message: string): void {
    const entry: LogEntry = {
      ts: formatLogTime(),
      stream,
      level,
      message,
    };
    recentLogs.value = [...recentLogs.value.slice(-149), entry];
  }

  const authedRtcFetch: typeof fetch = async (input, init) => {
    const run = (token: string | null) => {
      const headers = new Headers(init?.headers ?? {});
      if (token) {
        headers.set("Authorization", `Bearer ${token}`);
      }
      return fetch(input, { ...init, headers });
    };

    const auth = api.currentAuth;
    let res = await run(auth?.accessToken ?? null);
    if (res.status === 401 && auth && api.currentAuth?.device.id === auth.device.id) {
      const refreshed = api.currentAuth !== auth ? api.currentAuth : await api.refreshAccessToken();
      if (refreshed?.device.id === auth.device.id && !init?.signal?.aborted) {
        res = await run(refreshed.accessToken);
      } else if (api.currentAuth?.device.id === auth.device.id && !init?.signal?.aborted) {
        // A temporary refresh failure is retryable, unlike a revoked pairing.
        return new Response(null, { status: 503 });
      }
    }
    return res;
  };

  /** Same-origin sidecars never modify the voice, legacy camera or Pocket sessions. */
  function phoneCameraEndpoint(protocol: "whip" | "whep", onNoRoute?: (known: boolean) => void) {
    const callId = activeCall.value?.id;
    const role = protocol === "whip" ? myRole.value : peerRole.value;
    const identity = api.currentAuth?.device.id;
    if (!hasActiveMediaConsent.value || !callId || !role || !identity) return null;
    const endpoint = new URL("/api/rtc/" + protocol + "/camera/" + role, window.location.origin);
    const ownDevice = () => api.currentAuth?.device.id === identity;
    const current = () => hasActiveMediaConsent.value && activeCall.value?.id === callId && ownDevice() &&
      (protocol === "whip" ? myRole.value : peerRole.value) === role &&
      document.visibilityState !== "hidden" && networkAdaptationLevel.value === "normal";
    const ownedSessions = new Set<string>();
    const parse = (input: string | URL) => new URL(input, window.location.origin);
    const cameraFetch: typeof fetch = async (input, init) => {
      const url = parse(typeof input === "string" || input instanceof URL ? input : input.url);
      const method = init?.method ?? "GET";
      if (!ownDevice() || url.origin !== endpoint.origin || url.username || url.password || url.search || url.hash) {
        return new Response(null, { status: 403 });
      }
      const opening = (method === "POST" || method === "OPTIONS") && url.href === endpoint.href;
      const sessionControl = (method === "PATCH" || method === "DELETE") && ownedSessions.has(url.href);
      if ((!opening && !sessionControl) || (method !== "DELETE" && !current())) {
        return new Response(null, { status: 409 });
      }
      const headers = new Headers(init?.headers);
      if (opening) headers.set("x-pf-camera-call-id", callId);
      const res = await authedRtcFetch(url.href, { ...init, method, headers, redirect: "error" });
      if (method === "POST" && res.status === 201) {
        const raw = res.headers.get("Location");
        try {
          if (!raw) throw new Error("Missing session");
          const of = parse(raw);
          if (of.origin !== endpoint.origin || of.search || of.hash || of.username || of.password
              || !/^\/api\/rtc\/sessions\/[A-Za-z0-9_-]{1,128}$/.test(of.pathname)) throw new Error("Invalid session");
          ownedSessions.add(of.href);
          if (!current() || init?.signal?.aborted) {
            if (ownDevice()) {
              void authedRtcFetch(of.href, { method: "DELETE", redirect: "error", keepalive: true }).catch(() => {});
            }
            return new Response(null, { status: 409 });
          }
        } catch { return new Response(null, { status: 502 }); }
      }
      if (method === "OPTIONS" && res.status === 404 && onNoRoute) {
        const known = await isPhoneCameraNotConfigured(res);
        if (current()) onNoRoute(known);
        return new Response(null, { status: 404 });
      }
      if (method === "DELETE" && res.ok) ownedSessions.delete(url.href);
      return res;
    };
    return { endpoint: endpoint.href, cameraFetch, current };
  }

  function setViewingPeerPhoneCamera(viewing: boolean): void {
    viewingPeerPhoneCamera.value = viewing;
    if (viewing) evaluateWeakNetwork();
  }

  function createPeerPhoneCameraReader(
    onStream: (stream: MediaStream) => void,
    onFailure: (reason?: "not-configured" | "no-route") => void,
  ): WhepReader | null {
    const binding = phoneCameraEndpoint("whep", (known) => onFailure(known ? "not-configured" : "no-route"));
    if (!binding?.current()) return null;
    return new WhepReader({
      endpointUrl: binding.endpoint,
      includeAudioTransceiver: false,
      includeVideoTransceiver: true,
      fetchImpl: binding.cameraFetch,
      autoReconnect: true,
      maxReconnectAttempts: 5,
      deleteOnPageHide: true,
      httpTimeoutMs: 8000,
      onStreamReady: (stream) => { if (binding.current()) onStream(stream); },
      onError: ({ willRetry }) => { if (!willRetry) onFailure(); },
    });
  }

  function createPhoneCameraPublisher(events: PhoneCameraPublisherEvents): PhoneCameraPublisher | null {
    if (phoneCameraBusy.value || legacyCameraOpenings || cameraEnabled.value ||
        activeCallPublishHasVideo || activeCall.value?.mode !== "voice") return null;
    const binding = phoneCameraEndpoint("whip");
    if (!binding?.current()) return null;
    const lease = Symbol("phoneCamera");
    phoneCameraLease.value = lease;
    return new PhoneCameraPublisher(
      binding.endpoint, binding.cameraFetch,
      () => binding.current() && phoneCameraLease.value === lease && activeCall.value?.mode === "voice",
      () => { if (phoneCameraLease.value === lease) phoneCameraLease.value = null; },
      events,
    );
  }

  // --- Bootstrap & Lifecycle ---
  async function init(): Promise<void> {
    if (initialized) return;
    initialized = true;

    applyTheme(theme.value);
    networkObserver.start();
    backgroundAudio.start();

    networkObserver.subscribe((evt) => {
      if ((evt.kind === "online" || evt.kind === "interface_changed") && isPaired.value) {
        wsClient.ensureConnected();
      }
    });

    void detectCodecCapabilities().then((caps) => {
      capabilities.value = caps;
      pushLog(
        "system",
        "info",
        `Capabilities: H265_recv=${caps.webrtcH265ReceiveAdvertised}, H264_send=${caps.webrtcH264SendAdvertised}, Opus=${caps.webrtcOpusAdvertised}`,
      );
    });

    if (typeof document !== "undefined") {
      window.addEventListener("pageshow", () => {
        if (isPaired.value && document.visibilityState === "visible") wsClient.ensureConnected();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          if (isPaired.value) {
            wsClient.ensureConnected();
          }
          if (hasActiveMediaConsent.value || pocket4Fullscreen.value) {
            void acquireWakeLock();
          }
        }
      });
    }

    if (api.currentAuth) {
      device.value = api.currentAuth.device;
      currentDeviceId.value = api.currentAuth.device.id;
      await startAuthenticatedSession();
    }
  }

  async function pairDevice(code: string, displayName: string): Promise<void> {
    pairingBusy.value = true;
    authError.value = null;
    try {
      const res = await api.pairDevice(code.trim(), displayName.trim());
      device.value = res.device;
      currentDeviceId.value = res.device.id;
      sessionReplacedReason.value = null;
      pushLog("system", "info", `Paired device as ${res.device.role} (${res.device.displayName})`);
      await startAuthenticatedSession();
      showToast("设备配对成功");
    } catch (err) {
      authError.value = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      pairingBusy.value = false;
    }
  }

  async function startAuthenticatedSession(): Promise<void> {
    const breadcrumb = backgroundAudio.readPersistedBreadcrumb();
    if (breadcrumb) {
      pushLog("system", "info", `Found persisted call breadcrumb (${breadcrumb.callId}); syncing with server`);
    }

    // History or a slow REST request must never block delivery of incoming calls.
    wsClient.connect();
    void refreshPresence("Initial");
    void refreshCallHistory();
    void refreshPushStatus();

    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("action") === "live") {
        pocket4UserWatchEnabled.value = true;
      }
    }

    await reconcileMediaSessions();
  }

  async function logout(): Promise<void> {
    wsClient.disconnect();
    discardCallConsent();
    device.value = null;
    currentDeviceId.value = null;
    pushSubscribed.value = false;
    pushServerEnabled.value = false;
    pushVapidPublicKey = null;
    await Promise.all([stopAllMedia(), api.logout()]);
    devices.value = [];
    callHistory.value = [];
    settingsOpen.value = false;
    diagnosticsOpen.value = false;
    presence.value = {
      dadOnline: false,
      homeOnline: false,
      pocket4Online: false,
      pocket4ReadySince: null,
      activeCall: null,
      serverTime: Date.now(),
    };
  }

  async function handleAuthLost(): Promise<void> {
    const shouldNotify = Boolean(device.value);
    wsClient.disconnect();
    discardCallConsent();
    presence.value = { ...presence.value, activeCall: null, dadOnline: false, homeOnline: false };
    device.value = null;
    currentDeviceId.value = null;
    pushSubscribed.value = false;
    pushServerEnabled.value = false;
    pushVapidPublicKey = null;
    await stopAllMedia();
    if (shouldNotify) showToast("设备授权已失效，请重新输入邀请码配对", 5000);
  }

  // --- Signaling Actions (User Gesture Entry Points) ---
  function initiateCall(mode: CallMode): void {
    if (!wsConnected.value) {
      wsClient.ensureConnected();
      showToast("正在连接服务器，请稍候再试");
      return;
    }
    if (activeCall.value || pendingDialConsent && pendingDialConsent.expiresAt > Date.now()) return;
    const compatibleMode = peerVoiceOnly.value ? "voice" : mode;
    const attemptId = presence.value.capabilities?.callAttemptId
      ? globalThis.crypto?.randomUUID?.() ?? null : null;
    pendingDialConsent = { attemptId, expiresAt: Date.now() + 15_000, showPocket: mode === "external" };
    // Activate iOS AudioSession + singleton HTMLAudioElement inside user tap gesture.
    audioSession.activateForCall();
    if (!wsClient.send({ type: "call:initiate", mode: compatibleMode, ...(attemptId ? { attemptId } : {}) })) {
      pendingDialConsent = null;
      audioSession.deactivateCallSession();
      showToast("信令通道暂未就绪");
    }
  }

  function acceptCall(): void {
    const call = activeCall.value;
    if (!call || !isIncomingRinging.value) return;
    audioSession.activateForCall();
    mediaConsentCallId.value = call.id;
    if (!wsClient.send({ type: "call:accept", callId: call.id })) {
      mediaConsentCallId.value = null;
      audioSession.deactivateCallSession();
      wsClient.ensureConnected();
      showToast("信令暂未连接，请恢复网络后接听");
      return;
    }
    void unlockAudioPlayback();
  }

  function resumeCallMedia(): void {
    const call = activeCall.value;
    if (!call || !isInActiveCall.value || hasActiveMediaConsent.value) return;
    // A new page may recover a server call but never inherits the old page's capture permission.
    // The resume button opts into audio only; camera must be opened again separately.
    cameraIntent.value = { callId: call.id, enabled: false };
    if (serverCameraEnabled(call)) {
      wsClient.send({ type: "call:media_state", callId: call.id, videoEnabled: false });
    }
    audioSession.activateForCall();
    mediaConsentCallId.value = call.id;
    syncCallClock();
    void unlockAudioPlayback();
    void reconcileMediaSessions();
  }

  function discardCallConsent(): void {
    callGeneration += 1;
    pendingDialConsent = null;
    localPocketPreferenceCallId = null;
    mediaConsentCallId.value = null;
    cameraIntent.value = null;
    audioRecovery.cancelAll();
    backgroundAudio.markTerminated();
    cancelCameraSwitch();
    audioTrackManager.stop();
    deviceManager.release();
    audioSession.deactivateCallSession();
    syncCallClock();
  }

  function rejectCall(): void {
    if (isIncomingRinging.value) hangupCall();
  }

  function cancelCall(): void {
    if (isOutgoingRinging.value) hangupCall();
  }

  function hangupCall(): void {
    const call = activeCall.value;
    if (!call) return;
    // Works in both ringing and active phases, including accept/cancel races.
    // If offline, replay only this paired device's exact call after reconnect/reload.
    localCallIntents.record(currentDeviceId.value, call.id, { ended: true });
    locallyEndedCallId.value = call.id;
    discardCallConsent();
    void stopCallMediaOnly();
    if (!wsClient.send({ type: "call:hangup", callId: call.id })) wsClient.ensureConnected();
    void reconcileMediaSessions();
  }

  function switchCallMode(mode: CallMode): void {
    const call = activeCall.value;
    if (!call || !hasActiveMediaConsent.value || call.mode === mode || peerVoiceOnly.value) return;
    wsClient.send({ type: "call:switch_mode", callId: call.id, mode });
  }

  function syncLocalPublishStream(): void {
    localStream.value = deviceManager.bindExternalAudioTrack(audioTrackManager.publishTrack);
    attachLocalPreview();
  }

  function microphoneIntentionallyIdle(): boolean {
    return audioTrackManager.intentionallyDetached ||
      (audioMuted.value && !audioTrackManager.currentTrack);
  }

  async function toggleMute(): Promise<void> {
    const call = activeCall.value;
    if (!call || !hasActiveMediaConsent.value) return;

    const gen = callGeneration;
    const operation = ++muteOperation;
    const muted = !audioMuted.value;
    const isCurrent = () => operation === muteOperation && gen === callGeneration &&
      activeCall.value?.id === call.id && isInActiveCall.value;
    audioMuted.value = muted;
    if (muted) localCallIntents.record(currentDeviceId.value, call.id, { muted: true });
    let attachRequested = false;
    let attachedTo: MediaSession | null = null;
    try {
      const pending = audioTrackManager.setUserMuted(muted, {
        replaceSenderAudioTrack: async (track) => {
          if (track) attachRequested = true;
          const session = publishSession;
          if (!isCurrent() || !session || (track && track !== audioTrackManager.publishTrack)) {
            return false;
          }
          const replaced = (await session.publisher?.replaceAudioTrack(track)) ?? false;
          if (replaced && track) attachedTo = session;
          return replaced;
        },
      });
      if (audioTrackManager.intentionallyDetached) syncLocalPublishStream();
      await pending;
    } catch (err) {
      if (!isCurrent()) return;
      pushLog("publish", "warn", `Microphone mute transition: ${String(err)}`);
      if (!muted && !audioTrackManager.publishTrack) {
        audioMuted.value = true;
        await audioTrackManager.setUserMuted(true);
        showToast("无法恢复麦克风，已保持静音");
      }
    }
    if (!isCurrent()) return;
    syncLocalPublishStream();
    if (!audioMuted.value && audioTrackManager.publishTrack) {
      const session = publishSession;
      if (!session) {
        void reconcileMediaSessions();
      } else if (
        (attachRequested && attachedTo !== session) ||
        streamStates.value.publish === "idle"
      ) {
        void session.rebuild("unmute with no published audio sender");
      }
    }
    localCallIntents.record(currentDeviceId.value, call.id, { muted: audioMuted.value });
    wsClient.send({
      type: "call:media_state",
      callId: call.id,
      audioMuted: audioMuted.value,
    });
    void iosAudioMonitor.sampleOnce();
  }

  function setAudioMuteStrategy(strategy: AudioMuteStrategy): void {
    if (audioMuted.value) {
      showToast("请先取消静音再切换静音策略");
      return;
    }
    audioMuteStrategy.value = strategy;
    audioTrackManager.setMuteStrategy(strategy);
    void iosAudioMonitor.sampleOnce();
  }

  async function toggleCamera(): Promise<void> {
    if (phoneCameraBusy.value || peerVoiceOnly.value) return;
    const call = activeCall.value;
    if (!call || !hasActiveMediaConsent.value) return;

    const wantVideo = !cameraEnabled.value;
    cameraIntent.value = { callId: call.id, enabled: wantVideo };
    cameraEnabled.value = wantVideo;
    pausedByWeakNetwork = false;

    if (!wantVideo) {
      cancelCameraSwitch();
      deviceManager.releaseVideoOnly();
      syncLocalPublishStream();
    }

    // Announce activation after capture succeeds; a pending permission prompt
    // must not cause the other phone to rebuild its receive connection.
    if (!wantVideo) wsClient.send({
      type: "call:media_state",
      callId: call.id,
      videoEnabled: false,
    });
    void reconcileMediaSessions();
  }

  async function recoverEndedCamera(): Promise<void> {
    if (cameraRecovery) return cameraRecovery;
    if (phoneCameraBusy.value || !cameraEnabled.value) return;
    const session = publishSession;
    const gen = callGeneration;
    if (!session) return;
    const current = () => gen === callGeneration && publishSession === session &&
      cameraEnabled.value && isInActiveCall.value && !backgroundAudio.isBackgrounded &&
      !pausedByWeakNetwork;
    const pending = (async () => {
      const result = await deviceManager.reacquireIfEnded();
      if (!current() || !result.reacquired) return;
      const track = result.stream?.getVideoTracks().find((item) => item.readyState === "live");
      if (!track) return;
      syncLocalPublishStream();
      // Camera-only recovery must not interrupt the healthy audio sender.
      const attached = await session.publisher?.replaceVideoTrack(track);
      if (!attached && current()) pushLog("publish", "warn", "Camera recovered locally; video sender unavailable");
    })();
    cameraRecovery = pending;
    legacyCameraOpenings += 1;
    try {
      await pending;
    } finally {
      legacyCameraOpenings -= 1;
      if (cameraRecovery === pending) cameraRecovery = null;
    }
  }

  function cancelCameraSwitch(): void {
    cameraSwitchOperation += 1;
    cameraRecovery = null;
    switchingCamera.value = false;
  }

  async function flipCamera(): Promise<void> {
    const session = publishSession;
    if (!cameraEnabled.value || switchingCamera.value || !session || !hasActiveMediaConsent.value) return;
    const gen = callGeneration;
    const operation = ++cameraSwitchOperation;
    const current = () => gen === callGeneration && operation === cameraSwitchOperation &&
      isInActiveCall.value && publishSession === session && cameraEnabled.value;
    switchingCamera.value = true;
    legacyCameraOpenings += 1;
    try {
      const nextFacing = await deviceManager.switchCamera({
        onDetachVideoTrack: async () => {
          if (current()) await session.publisher?.replaceVideoTrack(null);
        },
        onAttachVideoTrack: async (track) => {
          if (current()) await session.publisher?.replaceVideoTrack(track);
        },
        onPreviewStreamUpdated: (freshStream) => {
          if (!current()) return;
          localStream.value = freshStream;
          attachLocalPreview();
        },
      });
      if (current()) cameraFacing.value = nextFacing;
    } catch (err) {
      if (current()) {
        pushLog("publish", "error", `Camera switch failed: ${String(err)}`);
        showToast("切换镜头失败");
      }
    } finally {
      legacyCameraOpenings -= 1;
      if (operation === cameraSwitchOperation) switchingCamera.value = false;
    }
  }

  function togglePocket4Audio(): void {
    const hasAudio = syncPocket4HasAudio();
    if (!hasAudio) {
      pocket4AudioMuted.value = true;
      showToast("Pocket 4 直播流不含 WebRTC 音轨（RTMP AAC 零转码），请使用通话语音");
      return;
    }
    pocket4AudioMuted.value = !pocket4AudioMuted.value;
    const el = callVideos.pocket4 ?? homePreviewVideoEl;
    if (el && !isInActiveCall.value) {
      el.volume = 1;
      el.muted = pocket4AudioMuted.value;
    }
    attachPocket4Stream();
  }

  function toggleCallPocket4(): void {
    if (!hasActiveMediaConsent.value) return;
    localPocket4InCall.value = !localPocket4InCall.value;
    if (localPocket4InCall.value) {
      externalPausedByWeakNetwork.value = false;
      weakNetworkSuppressUntil = Math.max(weakNetworkSuppressUntil, Date.now() + 6_000);
    }
    void reconcileMediaSessions();
  }

  function toggleDadPocket4Preview(): void {
    pocket4UserWatchEnabled.value = !pocket4UserWatchEnabled.value;
    void reconcileMediaSessions();
  }

  function retryPocket4Watch(): void {
    weakNetwork.reset();
    networkAdaptationLevel.value = "normal";
    pausedByWeakNetwork = false;
    externalPausedByWeakNetwork.value = false;
    weakNetworkNotice.value = null;
    weakNetworkSuppressUntil = Date.now() + 15_000;
    lastWeakNetworkEvalAt = 0;
    if (cameraEnabled.value && !backgroundVideoPaused.value) {
      deviceManager.setVideoPaused(false);
    }
    if (pocket4Session) {
      void pocket4Session.rebuild("manual retry");
    } else {
      void reconcileMediaSessions();
    }
  }

  async function unlockAudioPlayback(): Promise<void> {
    if (activeCall.value) await audioSession.resumePlayback(true);
    else await pocket4Audio.resumeFromUserGesture();
    void iosAudioMonitor.sampleOnce();
  }

  function retryVoiceLeg(target: "publish" | "peer"): void {
    if (!hasActiveMediaConsent.value) return;
    if (target === "publish") {
      if (audioMuted.value || !voiceSendFailed.value) return;
      microphoneCaptureFailed.value = false;
      if (publishSession) void publishSession.rebuild("manual voice uplink retry");
      else void reconcileMediaSessions();
    } else if (voiceReceiveFailed.value && peerSession) {
      void peerSession.rebuild("manual voice downlink retry");
    }
  }

  function manualRebuildAll(): void {
    circuitBreakerNotice.value = null;
    if (publishSession) void publishSession.rebuild("manual rebuild");
    if (peerSession) void peerSession.rebuild("manual rebuild");
    if (pocket4Session) void pocket4Session.rebuild("manual rebuild");
    showToast("正在重新连接音视频通道...");
  }

  async function refreshPresence(context: string): Promise<void> {
    const deviceId = currentDeviceId.value;
    const revision = signalRevision;
    if (!deviceId) return;
    try {
      const snapshot = await api.getPresence();
      if (deviceId !== currentDeviceId.value || revision !== signalRevision || sessionReplacedReason.value) return;
      applyServerPresence(snapshot);
    } catch (err) {
      pushLog("system", "warn", `${context} presence sync failed: ${String(err)}`);
    }
  }

  function applyServerPresence(snapshot: PresenceSnapshot): void {
    const previous = presence.value.activeCall;
    const call = snapshot.activeCall;
    if (call && localCallIntents.get(currentDeviceId.value, call.id)?.ended) {
      locallyEndedCallId.value = call.id;
    }
    if (mediaConsentCallId.value && mediaConsentCallId.value !== call?.id) {
      discardCallConsent();
      void stopCallMediaOnly();
    }
    const pending = pendingDialConsent;
    if (pending && pending.expiresAt < Date.now()) pendingDialConsent = null;
    else if (pending && call && call.callerRole === myRole.value && call.id !== locallyEndedCallId.value &&
        (!pending.attemptId || call.attemptId === pending.attemptId)) {
      mediaConsentCallId.value = call.id;
      if (pending.showPocket) localPocketPreferenceCallId = call.id;
      pendingDialConsent = null;
    }
    presence.value = snapshot;
    if (call && previous?.id === call.id && serverAudioMuted(previous, peerRole.value) &&
        !serverAudioMuted(call, peerRole.value) && voiceReceiveFailed.value) {
      // A muted peer may not have had a media publisher after their own cold restart.
      // Their explicit unmute is a fresh availability signal, not a reason to rebuild our mic leg.
      retryVoiceLeg("peer");
    }
    syncCallClock();
    void reconcileMediaSessions();
  }

  // --- Server WS Event Handler ---
  function handleServerMessage(msg: ServerWsMessage): void {
    switch (msg.type) {
      case "presence:sync": {
        signalRevision += 1;
        applyServerPresence(msg.presence);
        if (!syncLocalIntentsOnPresence) break;
        syncLocalIntentsOnPresence = false;
        const call = msg.presence.activeCall;
        if (!call) break;
        if (call.id === locallyEndedCallId.value) {
          wsClient.send({ type: "call:hangup", callId: call.id });
        } else if (hasActiveMediaConsent.value) {
          const intent = cameraIntent.value;
          if (intent?.callId === call.id && (!intent.enabled || activeCallPublishHasVideo) &&
              serverCameraEnabled(call) !== intent.enabled) {
            wsClient.send({ type: "call:media_state", callId: call.id, videoEnabled: intent.enabled });
          }
          if (activeCallMediaId === call.id && serverAudioMuted(call) !== audioMuted.value) {
            wsClient.send({ type: "call:media_state", callId: call.id, audioMuted: audioMuted.value });
          }
        }
        break;
      }
      case "call:state":
        signalRevision += 1;
        applyServerPresence({ ...presence.value, activeCall: msg.call });
        break;
      case "call:ended":
        if (presence.value.activeCall && presence.value.activeCall.id !== msg.call.id) break;
        signalRevision += 1;
        presence.value = { ...presence.value, activeCall: null };
        discardCallConsent();
        void stopCallMediaOnly();
        void reconcileMediaSessions();
        void refreshCallHistory();
        if (msg.call.endReason === "rejected") {
          showToast("对方暂时不方便接听");
        } else if (msg.call.endReason === "timeout") {
          showToast("无人接听");
        } else if (msg.call.endReason === "cancelled") {
          showToast("通话已取消");
        } else if (msg.call.endReason === "peer_disconnected") {
          showToast("通话会话已超时结束");
        }
        break;
      case "session:replaced":
        if (msg.reason.toLowerCase().includes("revoked")) {
          api.setAuth(null);
          void handleAuthLost();
          break;
        }
        sessionReplacedReason.value = "同一角色已在其他设备上线，当前页面已暂停通话";
        presence.value = { ...presence.value, activeCall: null };
        discardCallConsent();
        void stopAllMedia();
        break;
      case "error":
        if (pendingDialConsent) {
          pendingDialConsent = null;
          if (!hasActiveMediaConsent.value) audioSession.deactivateCallSession();
        }
        showToast(msg.message);
        pushLog("system", "warn", `Server error [${msg.code}]: ${msg.message}`);
        break;
      case "call:attempt_cancelled":
      case "pong":
        break;
    }
  }

  function syncCallClock(): void {
    const call = activeCall.value;
    if (call && call.answeredAt && hasActiveMediaConsent.value) {
      const update = () => {
        if (activeCall.value?.answeredAt) {
          callDurationSec.value = Math.max(
            0,
            Math.floor((Date.now() - activeCall.value.answeredAt) / 1000),
          );
        }
      };
      update();
      if (callClockTimer === null) {
        callClockTimer = setInterval(update, 1000);
      }
    } else {
      if (callClockTimer !== null) {
        clearInterval(callClockTimer);
        callClockTimer = null;
      }
      callDurationSec.value = 0;
    }
  }

  // --- Media Session Reconciliation (Audio / Video Strictly Decoupled) ---
  let reconcileQueue: Promise<void> = Promise.resolve();

  function reconcileMediaSessions(): Promise<void> {
    reconcileQueue = reconcileQueue.then(doReconcileMediaSessions, doReconcileMediaSessions);
    return reconcileQueue;
  }

  async function doReconcileMediaSessions(): Promise<void> {
    const call = activeCall.value;
    const role = myRole.value;
    const other = peerRole.value;

    if (!role || !other || sessionReplacedReason.value) {
      await stopAllMedia();
      return;
    }

    // 1. Reconcile Call Sessions (publish + peer)
    if (call && hasActiveMediaConsent.value) {
      const wantMyVideo = myVideoExpectedFromCall.value;
      const wantPeerVideo = peerVideoExpected.value;
      const isNewCall = activeCallMediaId !== call.id;

      if (isNewCall) {
        callGeneration += 1;
        const myGen = callGeneration;
        activeCallMediaId = call.id;
        activeCallMode = call.mode;
        audioMuted.value = serverAudioMuted(call) ||
          localCallIntents.get(currentDeviceId.value, call.id)?.muted === true;
        if (audioMuted.value) await audioTrackManager.setUserMuted(true);
        if (myGen !== callGeneration || !hasActiveMediaConsent.value) return;
        if (audioMuted.value !== serverAudioMuted(call)) {
          wsClient.send({ type: "call:media_state", callId: call.id, audioMuted: audioMuted.value });
        }
        cameraEnabled.value = wantMyVideo;
        // Local-only Pocket 4 view in call: auto-enabled ONLY for Home on an "external" call;
        // Dad stays audio-only by default (saves cellular data), and either peer can toggle locally!
        localPocket4InCall.value =
          localPocketPreferenceCallId === call.id ||
          (call.mode === "external" && (role === "home" || pocket4UserWatchEnabled.value));
        pocket4AudioMuted.value = true;
        pausedByWeakNetwork = false;
        externalPausedByWeakNetwork.value = false;
        backgroundVideoPaused.value =
          typeof document !== "undefined" && document.visibilityState === "hidden";
        lastAudioError = null;
        microphoneCaptureFailed.value = false;
        weakNetwork.reset();
        networkAdaptationLevel.value = "normal";
        weakNetworkNotice.value = null;
        circuitBreakerNotice.value = null;
        lastWeakNetworkEvalAt = 0;
        weakNetworkSuppressUntil = Date.now() + 8_000;

        audioSession.activateForCall();
        audioRecovery.arm();
        backgroundAudio.markConnecting({ callId: call.id, mode: call.mode, role });
        iosAudioMonitor.start(2000);
        void acquireWakeLock();

        // Receiving must not wait for the user's camera/microphone permission prompt.
        await startOrUpgradePeerSession(other, wantPeerVideo, myGen);
        if (myGen !== callGeneration || !isInActiveCall.value) return;
        await startOrUpgradePublishSession(wantMyVideo, myGen);
      } else {
        const myGen = callGeneration;
        const modeChanged = activeCallMode !== call.mode;
        activeCallMode = call.mode;
        if (modeChanged) {
          weakNetwork.reset();
          networkAdaptationLevel.value = "normal";
          weakNetworkNotice.value = null;
          pausedByWeakNetwork = false;
          externalPausedByWeakNetwork.value = false;
          lastWeakNetworkEvalAt = 0;
          weakNetworkSuppressUntil = Date.now() + 8_000;
        }

        if (!publishSession && !microphoneCaptureFailed.value && (!microphoneIntentionallyIdle() || wantMyVideo)) {
          await startOrUpgradePublishSession(wantMyVideo, myGen);
        }
        if (myGen !== callGeneration || !isInActiveCall.value) return;

        // Reconcile each peer's phone camera strictly from per-role media flags:
        // opening one phone's camera or viewing Pocket 4 NEVER forces the other phone's camera on.
        if (wantMyVideo && !activeCallPublishHasVideo && !microphoneCaptureFailed.value) {
          cameraEnabled.value = true;
          await startOrUpgradePublishSession(true, myGen);
        } else if (!wantMyVideo && activeCallPublishHasVideo) {
          cameraEnabled.value = false;
          await startOrUpgradePublishSession(false, myGen);
        } else if (activeCallPublishHasVideo) {
          cameraEnabled.value = wantMyVideo;
          deviceManager.setVideoPaused(
            !wantMyVideo || pausedByWeakNetwork || backgroundVideoPaused.value,
          );
        }

        if (myGen !== callGeneration || !isInActiveCall.value) return;
        if (wantPeerVideo && !activeCallPeerHasVideo) {
          await startOrUpgradePeerSession(other, true, myGen);
        } else if (!wantPeerVideo && activeCallPeerHasVideo) {
          await startOrUpgradePeerSession(other, false, myGen);
        }
      }
    } else if (activeCallMediaId !== null) {
      activeCallMediaId = null;
      activeCallMode = null;
      localPocket4InCall.value = false;
      weakNetwork.reset();
      networkAdaptationLevel.value = "normal";
      weakNetworkNotice.value = null;
      circuitBreakerNotice.value = null;
      pausedByWeakNetwork = false;
      externalPausedByWeakNetwork.value = false;
      backgroundVideoPaused.value = false;
      audioRecovery.cancelAll();
      iosAudioMonitor.stop();
      await stopCallMediaOnly();
      if (backgroundAudio.lifecycleState !== "TERMINATED") {
        backgroundAudio.resetToIdle();
      }
      if (!pocket4Fullscreen.value) {
        await releaseWakeLock();
      }
    }

    // 2. Reconcile Independent Pocket 4 Session (decoupled from CallSession & paused in background!)
    if (shouldWatchPocket4.value) {
      if (!pocket4Session) {
        await startPocket4Session();
      }
    } else if (pocket4Session) {
      await stopPocket4Session();
    }
  }

  /**
   * Acquires persistent microphone via AudioTrackManager (never stopped when video toggles!)
   * and acquires/releases camera video independently via MediaDeviceManager.
   */
  async function startOrUpgradePublishSession(
    withVideo: boolean,
    expectedGen = callGeneration,
  ): Promise<void> {
    const role = myRole.value;
    if (!role || expectedGen !== callGeneration || !isInActiveCall.value) return;

    const previous = publishSession;

    // The audio owner is the sole source of the microphone, even on mode changes.
    if (!microphoneIntentionallyIdle()) {
      try {
        await audioTrackManager.acquire();
        if (expectedGen === callGeneration) microphoneCaptureFailed.value = false;
      } catch (err) {
        if (expectedGen !== callGeneration || !hasActiveMediaConsent.value) return;
        if (!microphoneIntentionallyIdle()) {
          microphoneCaptureFailed.value = true;
          lastAudioError = `Microphone capture failed: ${String(err)}`;
          pushLog("publish", "error", lastAudioError);
          showToast("无法访问麦克风，请检查浏览器权限");
          return;
        }
      }
    }
    if (expectedGen !== callGeneration || !isInActiveCall.value) return;
    syncLocalPublishStream();

    // Camera capture is independent. Never re-bind a microphone saved before an await.
    let hasVideo = withVideo && myVideoExpectedFromCall.value;
    if (hasVideo) {
      try {
        legacyCameraOpenings += 1;
        try {
          await deviceManager.acquireVideoOnly("480p", cameraFacing.value);
        } finally {
          legacyCameraOpenings -= 1;
        }
        if (expectedGen !== callGeneration || !isInActiveCall.value) return;
        if (!myVideoExpectedFromCall.value) {
          deviceManager.releaseVideoOnly();
          if (previous) return;
          hasVideo = false;
        } else if (backgroundVideoPaused.value || pausedByWeakNetwork) {
          deviceManager.setVideoPaused(true);
        }
      } catch (err) {
        if (expectedGen !== callGeneration || !isInActiveCall.value) return;
        if (myVideoExpectedFromCall.value) {
          pushLog("publish", "error", `Camera capture failed (keeping live mic): ${String(err)}`);
          showToast("无法开启摄像头，已保持语音通话");
          const call = activeCall.value;
          if (call) {
            cameraIntent.value = { callId: call.id, enabled: false };
            wsClient.send({ type: "call:media_state", callId: call.id, videoEnabled: false });
          }
        }
        cameraEnabled.value = false;
        hasVideo = false;
        if (previous) return;
      }
    } else {
      deviceManager.releaseVideoOnly();
    }
    syncLocalPublishStream();
    // Stop the old WHIP only after capture is ready. Permission denial keeps its voice leg.
    if (previous) {
      await previous.stop();
      if (publishSession === previous) publishSession = null;
    }
    if (expectedGen !== callGeneration || !isInActiveCall.value) return;
    activeCallPublishHasVideo = hasVideo;
    const call = activeCall.value;
    if (hasVideo && call && cameraIntent.value?.callId === call.id &&
        cameraIntent.value.enabled && !serverCameraEnabled(call)) {
      wsClient.send({ type: "call:media_state", callId: call.id, videoEnabled: true });
    }

    const session = new MediaSession({
      streamKey: "publish",
      direction: "publish",
      allowEmptyStream: () => microphoneIntentionallyIdle(),
      endpointUrl: `/api/rtc/whip/call/${role}`,
      deviceManager,
      preferredVideoCodec: activeCallPublishHasVideo ? "video/h264" : undefined,
      maxVideoBitrateKbps: 900,
      audioBitrateKbps: 32,
      // CRITICAL iOS background fixes:
      // 1. pagehide MUST NOT send DELETE on lock screen
      // 2. foreground recovery is orchestrated non-destructively by BackgroundAudioManager + AudioRecoveryController
      deleteOnPageHide: false,
      deferRebuildWhileHidden: true,
      autoRecoverOnForeground: false,
      reacquireTrackInBackground: false,
      networkObserver,
      fetchImpl: authedRtcFetch,
      onStateChange: (st) => {
        if (expectedGen !== callGeneration || publishSession !== session) return;
        streamStates.value.publish = st;
        if (st === "connected" && activeCall.value && myRole.value) {
          backgroundAudio.markActive({
            callId: activeCall.value.id,
            mode: activeCall.value.mode,
            role: myRole.value,
          });
        }
      },
      onDiagnostics: (snap, sum) => {
        if (expectedGen !== callGeneration || publishSession !== session) return;
        snapshots.value.publish = snap;
        summaries.value.publish = sum;
        evaluateWeakNetwork();
      },
      onStreamReacquired: (fresh) => {
        if (expectedGen !== callGeneration || publishSession !== session) return;
        localStream.value = fresh;
        attachLocalPreview();
      },
      onBackgroundTrackInterrupted: (kind) => {
        if (expectedGen !== callGeneration || publishSession !== session) return;
        backgroundAudio.recordInterruption("track_ended", `Local ${kind} track ended in background`);
      },
      onLog: (level, msg) => pushLog("publish", level, msg),
    });

    publishSession = session;
    await session.start();
  }

  async function startOrUpgradePeerSession(
    otherRole: MemberRole,
    withVideo: boolean,
    expectedGen = callGeneration,
  ): Promise<void> {
    if (expectedGen !== callGeneration || !isInActiveCall.value) return;
    if (peerSession) {
      await peerSession.stop();
      peerSession = null;
    }
    if (expectedGen !== callGeneration || !isInActiveCall.value) return;
    audioSession.detachRemoteStream();
    peerStream.value = null;
    activeCallPeerHasVideo = withVideo;

    const session = new MediaSession({
      streamKey: "peer",
      direction: "subscribe",
      endpointUrl: `/api/rtc/whep/call/${otherRole}`,
      includeVideoTransceiver: withVideo,
      includeAudioTransceiver: true,
      expectVideo: () => peerVideoExpected.value && !backgroundVideoPaused.value,
      deleteOnPageHide: false,
      deferRebuildWhileHidden: true,
      autoRecoverOnForeground: false,
      networkObserver,
      fetchImpl: authedRtcFetch,
      getVideoElement: () => callVideos.peer,
      onStateChange: (st) => {
        if (expectedGen !== callGeneration || peerSession !== session) return;
        streamStates.value.peer = st;
        if (st === "connected" && activeCall.value && myRole.value) {
          backgroundAudio.markActive({
            callId: activeCall.value.id,
            mode: activeCall.value.mode,
            role: myRole.value,
          });
        }
      },
      onStreamReady: (stream) => {
        if (expectedGen !== callGeneration || peerSession !== session || !isInActiveCall.value) return;
        peerStream.value = stream;
        // Dedicated persistent HTMLAudioElement plays peer voice; <video> stays muted for video-only!
        void audioSession.attachRemoteStream(stream);
        attachPeerVideoOnly();
      },
      onDiagnostics: (snap, sum) => {
        if (expectedGen !== callGeneration || peerSession !== session) return;
        snapshots.value.peer = snap;
        summaries.value.peer = sum;
        evaluateWeakNetwork();
      },
      onLog: (level, msg) => pushLog("peer", level, msg),
    });

    peerSession = session;
    await session.start();
  }

  async function startPocket4Session(): Promise<void> {
    if (pocket4Session) return;
    const session = new MediaSession({
      streamKey: "pocket4",
      direction: "subscribe",
      endpointUrl: "/api/rtc/whep/live/pocket4",
      includeVideoTransceiver: true,
      includeAudioTransceiver: true,
      preferredVideoCodec: "video/h265",
      deleteOnPageHide: false,
      autoRecoverOnForeground: true,
      networkObserver,
      fetchImpl: authedRtcFetch,
      getVideoElement: () => callVideos.pocket4 ?? homePreviewVideoEl,
      onStateChange: (st) => {
        if (pocket4Session !== session) return;
        streamStates.value.pocket4 = st;
      },
      onStreamReady: (stream) => {
        if (pocket4Session !== session) return;
        pocket4Stream.value = stream;
        bindPocket4AudioTrackObservers(stream);
        syncPocket4HasAudio();
        attachPocket4Stream();
      },
      onDiagnostics: (snap, sum) => {
        if (pocket4Session !== session) return;
        snapshots.value.pocket4 = snap;
        summaries.value.pocket4 = sum;
        syncPocket4HasAudio();
      },
      onCircuitBreakerOpen: () => {
        if (pocket4Session !== session) return;
        weakNetworkNotice.value = "外置高清镜头重连次数过多，点击可手动恢复";
      },
      onLog: (level, msg) => pushLog("pocket4", level, msg),
    });

    pocket4Session = session;
    await session.start();
  }

  async function stopPocket4Session(): Promise<void> {
    if (pocket4Session) {
      const s = pocket4Session;
      pocket4Session = null;
      await s.stop();
    }
    cleanupPocket4TrackListeners?.();
    cleanupPocket4TrackListeners = null;
    pocket4Audio.detach();
    pocket4Stream.value = null;
    pocket4HasAudioTrack.value = false;
    pocket4AudioMuted.value = true;
    streamStates.value.pocket4 = "idle";
    snapshots.value.pocket4 = null;
    summaries.value.pocket4 = null;
  }

  async function stopCallMediaOnly(): Promise<void> {
    cancelCameraSwitch();
    const oldPublish = publishSession;
    const oldPeer = peerSession;
    publishSession = null;
    peerSession = null;
    // Release capture immediately; HTTP cleanup must not hold a microphone or camera open.
    audioSession.deactivateCallSession();
    audioTrackManager.stop();
    deviceManager.release();
    if (callVideos.peer) {
      callVideos.peer.srcObject = null;
    }
    localStream.value = null;
    peerStream.value = null;
    activeCallPublishHasVideo = false;
    activeCallPeerHasVideo = false;
    microphoneCaptureFailed.value = false;
    viewingPeerPhoneCamera.value = false;
    streamStates.value.publish = "idle";
    streamStates.value.peer = "idle";
    snapshots.value.publish = null;
    snapshots.value.peer = null;
    summaries.value.publish = null;
    summaries.value.peer = null;
    await Promise.all([oldPublish?.stop(), oldPeer?.stop()]);
  }

  async function stopAllMedia(): Promise<void> {
    activeCallMediaId = null;
    activeCallMode = null;
    iosAudioMonitor.stop();
    await stopCallMediaOnly();
    await stopPocket4Session();
    await releaseWakeLock();
  }

  // --- Weak Network Adaptation (`Voice > Interactive Video > External HD Video`) ---
  function evaluateWeakNetwork(): void {
    if (!hasActiveMediaConsent.value || backgroundVideoPaused.value) return;
    const hasLocalCamera = cameraEnabled.value && activeCallPublishHasVideo;
    const hasPhoneSidecar = phoneCameraBusy.value || viewingPeerPhoneCamera.value;
    const wantsExternalVideo = localPocket4InCall.value && presence.value.pocket4Online;
    // A suspended sidecar is not active anymore, but fresh good samples must still clear the limit.
    if (!hasLocalCamera && !hasPhoneSidecar && !wantsExternalVideo &&
        !externalPausedByWeakNetwork.value && networkAdaptationLevel.value === "normal") return;

    const now = Date.now();
    if (now < weakNetworkSuppressUntil || now - lastWeakNetworkEvalAt < 2_000) return;

    // A video decoder stall or a stale/replaced PC report cannot diagnose voice quality.
    const voiceLegs = [audioMuted.value ? null : snapshots.value.publish, snapshots.value.peer]
      .filter((snap): snap is DiagnosticSnapshot =>
        snap !== null &&
        snap.peerConnectionState === "connected" &&
        now - snap.timestamp >= 0 &&
        now - snap.timestamp <= 3_000,
      );
    if (voiceLegs.length === 0) return;
    lastWeakNetworkEvalAt = now;
    const rtts = voiceLegs.map((snap) => snap.audioRttMs ?? snap.rttMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const losses = voiceLegs.map((snap) => snap.audioPacketLossPct)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));

    const decision = weakNetwork.evaluate({
      rttMs: rtts.length ? Math.max(...rtts) : null,
      packetLossPct: losses.length ? Math.max(...losses) : null,
      hasActiveStall: false, // Existing watchdog faults are shared with video.
      hasLocalCamera,
    });

    const shouldPausePocket = wantsExternalVideo && decision.shouldPauseExternalHd;
    const pocketPauseChanged = shouldPausePocket !== externalPausedByWeakNetwork.value;
    if (pocketPauseChanged) {
      externalPausedByWeakNetwork.value = shouldPausePocket;
      void reconcileMediaSessions();
    }
    if (decision.level === networkAdaptationLevel.value && !pocketPauseChanged) return;

    networkAdaptationLevel.value = decision.level;

    // Only surface a banner when degradation actually affects an active video stream.
    if (decision.level === "normal") {
      weakNetworkNotice.value = null;
    } else if (decision.shouldPauseExternalHd && wantsExternalVideo) {
      weakNetworkNotice.value = "网络波动，已暂停 Pocket 4 高清预览以优先保障通话";
    } else {
      weakNetworkNotice.value = hasLocalCamera ? decision.notice : null;
    }

    pushLog("system", decision.level === "normal" ? "info" : "warn", `WeakNetwork -> ${decision.level}`);

    if (publishSession?.publisher && decision.targetMobileVideoBitrateKbps > 0) {
      void publishSession.publisher.setMaxVideoBitrate(decision.targetMobileVideoBitrateKbps).catch(() => {});
    }

    if (decision.shouldPauseInteractiveVideo && cameraEnabled.value) {
      pausedByWeakNetwork = true;
      deviceManager.setVideoPaused(true);
    } else if (!decision.shouldPauseInteractiveVideo && pausedByWeakNetwork) {
      pausedByWeakNetwork = false;
      deviceManager.setVideoPaused(!cameraEnabled.value);
    }


  }

  // --- Video Element Bindings (Strictly Video-Only; Voice Lives in AudioSessionManager) ---
  function registerCallVideoElements(bindings: VideoElementBindings): void {
    callVideos = bindings;
    attachLocalPreview();
    attachPeerVideoOnly();
    attachPocket4Stream();
  }

  function registerHomePreviewVideo(el: HTMLVideoElement | null): void {
    homePreviewVideoEl = el;
    attachPocket4Stream();
  }

  function attachLocalPreview(): void {
    const el = callVideos.local;
    const stream = localStream.value;
    if (!el) return;
    if (!stream || stream.getVideoTracks().length === 0) {
      el.srcObject = null;
      return;
    }
    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    el.muted = true;
    el.playsInline = true;
    void el.play().catch(() => {});
  }

  /**
   * Bind ONLY peer video tracks to the <video> element (always muted).
   * Remote audio is owned independently by AudioSessionManager's singleton HTMLAudioElement
   * so unmounting CallScreen or hiding video NEVER interrupts voice and NEVER doubles audio!
   */
  function attachPeerVideoOnly(): void {
    const el = callVideos.peer;
    const stream = peerStream.value;
    if (!el) return;
    if (!stream || stream.getVideoTracks().length === 0) {
      el.srcObject = null;
      return;
    }
    const videoOnlyStream =
      typeof MediaStream !== "undefined" ? new MediaStream(stream.getVideoTracks()) : stream;
    el.srcObject = videoOnlyStream;
    el.muted = true;
    el.playsInline = true;
    void el.play().catch(() => {});
  }

  function bindPocket4AudioTrackObservers(stream: MediaStream): void {
    cleanupPocket4TrackListeners?.();
    const cleanups: Array<() => void> = [];
    for (const track of stream.getAudioTracks()) {
      const onChange = () => {
        syncPocket4HasAudio();
      };
      track.addEventListener("unmute", onChange);
      track.addEventListener("mute", onChange);
      track.addEventListener("ended", onChange);
      cleanups.push(() => {
        track.removeEventListener("unmute", onChange);
        track.removeEventListener("mute", onChange);
        track.removeEventListener("ended", onChange);
      });
    }
    cleanupPocket4TrackListeners = () => {
      for (const fn of cleanups) fn();
    };
  }

  function syncPocket4HasAudio(): boolean {
    const stream = pocket4Stream.value;
    if (!stream) {
      pocket4HasAudioTrack.value = false;
      return false;
    }
    const snap = snapshots.value.pocket4;
    // W3C WebRTC recvonly audio transceivers emit a placeholder MediaStreamTrack with muted=true
    // even when upstream (e.g. MediaMTX RTMP AAC) drops audio. Only mark audio available once
    // an audio track actually unmutes (receives RTP) or getStats() reports real audio codec/bytes.
    const hasLiveUnmutedTrack = stream
      .getAudioTracks()
      .some((t) => t.readyState === "live" && t.muted === false);
    const hasAudioStats =
      snap !== null &&
      (Boolean(snap.negotiatedAudioCodec) || (snap.audioBitrateKbps ?? 0) > 0);
    const hasAudio = hasLiveUnmutedTrack || hasAudioStats;
    pocket4HasAudioTrack.value = hasAudio;
    if (!hasAudio) {
      pocket4AudioMuted.value = true;
    }
    return hasAudio;
  }

  function attachPocket4Stream(): void {
    const el = callVideos.pocket4 ?? homePreviewVideoEl;
    const stream = pocket4Stream.value;
    if (!el || !stream) return;
    const hasAudio = syncPocket4HasAudio();
    const mustMute = isInActiveCall.value || !hasAudio ? true : pocket4AudioMuted.value;
    if (!mustMute) {
      el.volume = 1;
    }
    void pocket4Audio.attachOutput(el, stream, {
      muted: mustMute,
      mode: "element",
    });
  }

  // --- Wake Lock ---
  async function acquireWakeLock(): Promise<void> {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockSentinel.addEventListener("release", () => {
        wakeLockSentinel = null;
      });
    } catch {
      // Ignore WakeLock rejection
    }
  }

  async function releaseWakeLock(): Promise<void> {
    if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch {
        // Ignore
      }
      wakeLockSentinel = null;
    }
  }

  // --- Devices, History & Web Push ---
  async function refreshCallHistory(): Promise<void> {
    const deviceId = currentDeviceId.value;
    if (!deviceId) return;
    try {
      const history = await api.getCallHistory();
      if (currentDeviceId.value === deviceId) callHistory.value = history;
    } catch {
      // Ignore
    }
  }

  async function refreshDevices(): Promise<void> {
    if (!isPaired.value) return;
    const expectedDeviceId = currentDeviceId.value;
    const res = await api.listDevices();
    if (!isPaired.value || (expectedDeviceId && currentDeviceId.value !== expectedDeviceId)) {
      return;
    }
    currentDeviceId.value = res.currentDeviceId;
    devices.value = res.devices;
  }

  async function revokeDevice(id: string): Promise<void> {
    await api.revokeDevice(id);
    if (id === currentDeviceId.value) {
      await handleAuthLost();
      return;
    }
    await refreshDevices();
    showToast("已撤销该设备授权");
  }

  async function refreshPushStatus(): Promise<void> {
    pushSupport.value = detectPushSupport();
    const deviceId = currentDeviceId.value;
    if (!deviceId) return;
    try {
      const info = await api.getVapidKey();
      if (currentDeviceId.value !== deviceId) return;
      pushVapidPublicKey = info.enabled ? info.publicKey : null;
      pushServerEnabled.value = Boolean(pushVapidPublicKey);
      if (!pushServerEnabled.value) {
        pushSubscribed.value = false;
        return;
      }
      if (!pushSupport.value.supported || !pushVapidPublicKey) return;
      const sub = await readExistingBrowserPush(pushVapidPublicKey);
      if (currentDeviceId.value !== deviceId) return;
      // The browser endpoint survives a logout but the server device binding does not.
      if (sub) await api.subscribePush(sub);
      if (currentDeviceId.value === deviceId) pushSubscribed.value = Boolean(sub);
    } catch {
      if (currentDeviceId.value === deviceId) pushSubscribed.value = false;
    }
  }

  async function enableWebPush(): Promise<void> {
    const deviceId = currentDeviceId.value;
    if (!deviceId || !pushVapidPublicKey || pushBusy.value) return;
    pushBusy.value = true;
    try {
      // Request permission directly from the user's tap, before any HTTP request.
      const sub = await subscribeBrowserPush(pushVapidPublicKey);
      if (currentDeviceId.value !== deviceId) return;
      await api.subscribePush(sub);
      if (currentDeviceId.value !== deviceId) return;
      pushSubscribed.value = true;
      pushSupport.value = detectPushSupport();
      showToast("已开启来电与开播提醒");
    } catch (err) {
      if (currentDeviceId.value === deviceId) showToast(err instanceof Error ? err.message : String(err), 4500);
    } finally {
      pushBusy.value = false;
    }
  }

  // --- Diagnostics Export ---
  async function refreshIosAudioDiagnostics(): Promise<void> {
    await iosAudioMonitor.sampleOnce();
  }

  function getCompactHealthSummary(): string {
    return formatCompactHealthSummary(snapshots.value, summaries.value);
  }

  function getSanitizedDiagnosticsJson(): string {
    const audioTrack = audioTrackManager.currentTrack;
    const videoTrack = localStream.value?.getVideoTracks()[0] ?? null;
    const base = buildSanitizedDiagnosticsJson({
      rolePreset: myRole.value ?? "unpaired",
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "unknown",
      online: typeof navigator !== "undefined" ? navigator.onLine : true,
      visibility: typeof document !== "undefined" ? document.visibilityState : "visible",
      capabilities: capabilities.value,
      audioTrackSettings: audioTrack?.getSettings ? audioTrack.getSettings() : null,
      videoTrackSettings: videoTrack?.getSettings ? videoTrack.getSettings() : null,
      snapshots: snapshots.value,
      summaries: summaries.value,
      recentLogs: recentLogs.value,
    });
    try {
      const parsed = JSON.parse(base) as Record<string, unknown>;
      parsed.iosAudio = iosAudioDiagnostics.value;
      return JSON.stringify(parsed, null, 2);
    } catch {
      return base;
    }
  }

  return {
    // State
    device,
    authError,
    pairingBusy,
    devices,
    currentDeviceId,
    theme,
    settingsOpen,
    diagnosticsOpen,
    toastMessage,
    sessionReplacedReason,
    wsConnected,
    presence,
    callHistory,
    callDurationSec,
    audioMuted,
    audioMuteStrategy,
    cameraEnabled,
    phoneCameraBusy,
    cameraFacing,
    switchingCamera,
    pocket4AudioMuted,
    pocket4HasAudioTrack,
    pocket4UserWatchEnabled,
    localPocket4InCall,
    pocket4Fullscreen,
    backgroundVideoPaused,
    backgroundLifecycleState,
    localStream,
    peerStream,
    pocket4Stream,
    streamStates,
    snapshots,
    summaries,
    capabilities,
    recentLogs,
    audioSessionState,
    iosAudioDiagnostics,
    autoplayBlocked,
    networkAdaptationLevel,
    weakNetworkNotice,
    circuitBreakerNotice,
    pushSupport,
    pushServerEnabled,
    pushSubscribed,
    pushBusy,

    // Computed
    isPaired,
    myRole,
    peerRole,
    peerOnline,
    peerVoiceOnly,
    activeCall,
    isIncomingRinging,
    isOutgoingRinging,
    isInActiveCall,
    hasActiveMediaConsent,
    isReconnectingAny,
    voiceConnectionLabel,
    voiceSendFailed,
    voiceReceiveFailed,
    peerVideoExpected,
    shouldWatchPocket4,

    // Actions
    init,
    pairDevice,
    logout,
    toggleTheme,
    showToast,
    initiateCall,
    acceptCall,
    resumeCallMedia,
    rejectCall,
    cancelCall,
    hangupCall,
    switchCallMode,
    toggleMute,
    setAudioMuteStrategy,
    toggleCamera,
    flipCamera,
    togglePocket4Audio,
    createPeerPhoneCameraReader,
    setViewingPeerPhoneCamera,
    createPhoneCameraPublisher,
    toggleCallPocket4,
    toggleDadPocket4Preview,
    retryPocket4Watch,
    unlockAudioPlayback,
    manualRebuildAll,
    retryVoiceLeg,
    registerCallVideoElements,
    registerHomePreviewVideo,
    refreshDevices,
    revokeDevice,
    refreshPushStatus,
    enableWebPush,
    refreshIosAudioDiagnostics,
    getCompactHealthSummary,
    getSanitizedDiagnosticsJson,
  };
});
