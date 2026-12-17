<script setup lang="ts">
import type { AudioMuteStrategy, DiagnosticSnapshot, StreamRole } from "@pocketfamily/shared";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useAppStore } from "../stores/app";

const store = useAppStore();
const activeTab = ref<StreamRole | "ios-audio">("peer");

const tabs: Array<{ key: StreamRole | "ios-audio"; label: string }> = [
  { key: "publish", label: "上行 WHIP" },
  { key: "peer", label: "对端 WHEP" },
  { key: "pocket4", label: "Pocket 4" },
  { key: "ios-audio", label: "iOS 音频" },
];

const muteStrategies: Array<{ value: AudioMuteStrategy; label: string }> = [
  { value: "track-enabled", label: "track.enabled=false（默认）" },
  { value: "replace-track-null", label: "replaceTrack(null)" },
  { value: "track-stop", label: "track.stop()" },
];

watch(
  () => [store.diagnosticsOpen, activeTab.value] as const,
  ([open, tab]) => {
    if (open && tab === "ios-audio") {
      void store.refreshIosAudioDiagnostics();
    }
  },
);

const currentSnap = computed<DiagnosticSnapshot | null>(() =>
  activeTab.value === "ios-audio" ? null : store.snapshots[activeTab.value],
);
const currentSummary = computed(() =>
  activeTab.value === "ios-audio" ? null : store.summaries[activeTab.value],
);
const compactText = computed(() => store.getCompactHealthSummary());

function fmt(val: unknown, suffix = ""): string {
  if (val === null || val === undefined || val === "") {
    return "N/A";
  }
  return `${String(val)}${suffix}`;
}

const rows = computed<Array<[string, string]>>(() => {
  if (activeTab.value === "ios-audio") return [];
  const s = currentSnap.value;
  return [
    ["1. lifecycleState", fmt(s?.lifecycleState ?? store.streamStates[activeTab.value])],
    ["2. peerConnectionState", fmt(s?.peerConnectionState)],
    ["3. iceGatheringState", fmt(s?.iceGatheringState)],
    ["4. iceConnectionState", fmt(s?.iceConnectionState)],
    ["5. signalingState", fmt(s?.signalingState)],
    ["6. selectedCandidatePair", fmt(s?.selectedCandidatePair)],
    ["7. localCandidateType", fmt(s?.localCandidateType)],
    ["8. remoteCandidateType", fmt(s?.remoteCandidateType)],
    ["9. transportProtocol", fmt(s?.transportProtocol)],
    ["10. iceServer", fmt(s?.iceServer)],
    ["11. negotiatedVideoCodec", fmt(s?.negotiatedVideoCodec)],
    ["12. negotiatedAudioCodec", fmt(s?.negotiatedAudioCodec)],
    ["13. rttMs", fmt(s?.rttMs, " ms")],
    ["14. jitterMs", fmt(s?.jitterMs, " ms")],
    ["15. packetLossPct", fmt(s?.packetLossPct, " %")],
    ["音频 RTP 丢包", fmt(s?.audioPacketLossPct, " %")],
    ["音频 RTP 抖动", fmt(s?.audioJitterMs, " ms")],
    ["音频 RTCP RTT（单段）", fmt(s?.audioRttMs, " ms")],
    ["音频接收丢失补偿", fmt(s?.audioConcealedPct, " %")],
    ["音频接收缓冲延迟", fmt(s?.audioJitterBufferDelayMs, " ms")],
    ["16. bitrateKbps (total/a/v)", `${fmt(s?.bitrateKbps)} / ${fmt(s?.audioBitrateKbps)} / ${fmt(s?.videoBitrateKbps)} kbps`],
    ["17. framesReceived / Decoded", `${fmt(s?.framesReceived)} / ${fmt(s?.framesDecoded)}`],
    ["18. framesPerSecond", fmt(s?.framesPerSecond)],
    ["19. freezeCount", fmt(s?.freezeCount)],
    ["20. reconnectCount / fault", `${fmt(s?.reconnectCount)} / ${fmt(s?.faultCategory)}`],
    ["21. pageVisibility / session", `${fmt(s?.pageVisibility)} / ${fmt(s?.sessionId)}`],
  ];
});

const iosRows = computed<Array<[string, string]>>(() => {
  const d = store.iosAudioDiagnostics;
  const rtp = d.rtpStats;
  const rtpUnavailable = rtp === "Unavailable while backgrounded";

  return [
    ["1. Browser Type", d.browserType],
    ["2. iOS Version", fmt(d.iosVersion)],
    ["3. Safari / PWA Mode", d.pwaMode],
    ["4. Audio Session API Support", d.audioSessionSupported ? "supported" : "unsupported"],
    ["5. Audio Session Type", fmt(d.audioSessionType)],
    ["6. Microphone Permission", d.microphonePermission],
    ["7. Background Lifecycle", d.lifecycleState],
    [
      "8. Local Audio Track State",
      d.localAudioTrackState
        ? `${d.localAudioTrackState.readyState} | muted=${d.localAudioTrackState.muted} | enabled=${d.localAudioTrackState.enabled} | userMuted=${d.localAudioTrackState.userMuted} | sysMuted=${d.localAudioTrackState.systemMuted}`
        : "N/A",
    ],
    [
      "9. Remote Audio Track State",
      d.remoteAudioTrackState
        ? `${d.remoteAudioTrackState.readyState} | muted=${d.remoteAudioTrackState.muted} | enabled=${d.remoteAudioTrackState.enabled}`
        : "N/A",
    ],
    [
      "10. Audio Element State",
      d.audioElementState
        ? `ready=${d.audioElementState.readyState} | paused=${d.audioElementState.paused} | muted=${d.audioElementState.muted} | blocked=${d.audioElementState.autoplayBlocked}`
        : "N/A",
    ],
    ["11. Audio Playback Status", d.audioPlaybackStatus],
    [
      "12. PeerConnection State",
      `pub=${fmt(d.peerConnectionState.publish)} / peer=${fmt(d.peerConnectionState.peer)}`,
    ],
    ["13. ICE State", `pub=${fmt(d.iceState.publish)} / peer=${fmt(d.iceState.peer)}`],
    [
      "14. RTP Outbound (pkts/bytes/lvl)",
      rtpUnavailable
        ? "Unavailable while backgrounded"
        : `${fmt(rtp.outboundPacketsSent)} / ${fmt(rtp.outboundBytesSent)} / ${fmt(rtp.outboundAudioLevel)}`,
    ],
    [
      "15. RTP Inbound (pkts/bytes/lost/jit)",
      rtpUnavailable
        ? "Unavailable while backgrounded"
        : `${fmt(rtp.inboundPacketsReceived)} / ${fmt(rtp.inboundBytesReceived)} / ${fmt(rtp.inboundPacketsLost)} / ${fmt(rtp.inboundJitterMs, "ms")}`,
    ],
    [
      "16. Audio Energy / Concealed / Pair",
      rtpUnavailable
        ? "Unavailable while backgrounded"
        : `energy=${fmt(rtp.inboundTotalAudioEnergy)} | concealed=${fmt(rtp.inboundConcealedSamples)} | pair=${fmt(rtp.candidatePairState)} (${fmt(rtp.currentRoundTripTimeMs, "ms")})`,
    ],
    [
      "17. Last Interruption / Reconnects",
      `${d.lastInterruption ? `${d.lastInterruption.cause}: ${d.lastInterruption.detail}` : "None"} | reconn=${d.reconnectCount}`,
    ],
  ];
});

async function copyCompactSummary() {
  try {
    await navigator.clipboard.writeText(compactText.value);
    store.showToast("已复制客观健康摘要");
  } catch {
    store.showToast("复制失败，请手动选中文本");
  }
}

async function copyFullJson() {
  try {
    await navigator.clipboard.writeText(store.getSanitizedDiagnosticsJson());
    store.showToast("已复制脱敏诊断 JSON");
  } catch {
    store.showToast("复制失败，请检查剪贴板权限");
  }
}
function handleKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && store.diagnosticsOpen) {
    store.diagnosticsOpen = false;
  }
}

onMounted(() => {
  window.addEventListener("keydown", handleKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleKeydown);
});
</script>

<template>
  <div
    v-if="store.diagnosticsOpen"
    class="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
    @click.self="store.diagnosticsOpen = false"
  >
    <div
      data-testid="diagnostics-drawer"
      class="w-full max-w-xl rounded-t-3xl sm:rounded-3xl p-5 safe-bottom max-h-[88vh] overflow-y-auto pf-card shadow-2xl"
    >
      <div class="flex items-center justify-between mb-4">
        <div>
          <h2 class="text-base font-semibold">RTC 连接诊断（脱敏）</h2>
          <p class="text-xs mt-0.5" style="color: var(--pf-muted)">
            H.265 接收: {{ store.capabilities?.webrtcH265ReceiveAdvertised ? "支持" : "不支持" }} ·
            H.264 发送: {{ store.capabilities?.webrtcH264SendAdvertised ? "支持" : "不支持" }} ·
            状态机: {{ store.backgroundLifecycleState }}
          </p>
        </div>
        <button
          type="button"
          class="w-9 h-9 rounded-full pf-muted-surface flex items-center justify-center text-sm"
          @click="store.diagnosticsOpen = false"
        >
          ✕
        </button>
      </div>

      <!-- 5-line objective summary -->
      <pre
        data-testid="diagnostics-compact-summary"
        class="text-[11px] leading-relaxed p-3 rounded-2xl pf-muted-surface overflow-x-auto whitespace-pre-wrap font-mono mb-3"
      >{{ compactText }}</pre>

      <div class="flex flex-wrap gap-2 mb-4">
        <button
          type="button"
          data-testid="copy-summary-btn"
          class="px-3 py-1.5 rounded-xl text-xs font-medium pf-btn-accent"
          @click="copyCompactSummary"
        >
          复制 5 行摘要
        </button>
        <button
          type="button"
          data-testid="copy-json-btn"
          class="px-3 py-1.5 rounded-xl text-xs font-medium pf-muted-surface"
          @click="copyFullJson"
        >
          复制脱敏 JSON
        </button>
        <button
          type="button"
          class="px-3 py-1.5 rounded-xl text-xs font-medium pf-muted-surface"
          @click="store.manualRebuildAll()"
        >
          手动重连全部通道
        </button>
      </div>

      <!-- Stream & iOS Audio Tabs -->
      <div class="grid grid-cols-4 gap-1.5 p-1 rounded-2xl pf-muted-surface mb-3">
        <button
          v-for="tab in tabs"
          :key="tab.key"
          type="button"
          :data-testid="`diag-tab-${tab.key}`"
          class="py-1.5 rounded-xl text-xs font-medium transition"
          :class="activeTab === tab.key ? 'pf-card shadow-sm' : ''"
          @click="activeTab = tab.key"
        >
          {{ tab.label }}
        </button>
      </div>

      <!-- Standard RTC Stream Diagnostics -->
      <template v-if="activeTab !== 'ios-audio'">
        <div
          v-if="currentSummary"
          class="flex items-center justify-between px-3 py-2 rounded-xl pf-muted-surface mb-3 text-xs"
        >
          <span>客观评级: <strong class="uppercase">{{ currentSummary.grade }}</strong></span>
          <span>首连: {{ fmt(currentSummary.firstConnectMs, "ms") }} · 重连: {{ currentSummary.totalReconnects }}</span>
        </div>

        <dl
          class="divide-y rounded-2xl pf-muted-surface px-3 text-xs font-mono"
          style="border-color: var(--pf-border)"
        >
          <div
            v-for="[label, value] in rows"
            :key="label"
            class="py-2 flex items-center justify-between gap-3"
            style="border-color: var(--pf-border)"
          >
            <dt style="color: var(--pf-muted)">{{ label }}</dt>
            <dd class="text-right break-all">{{ value }}</dd>
          </div>
        </dl>

        <div
          v-if="currentSnap?.lastError"
          class="mt-3 p-3 rounded-xl text-xs font-mono break-all"
          style="background: rgba(220, 38, 38, 0.1); color: var(--pf-danger)"
        >
          lastError: {{ currentSnap.lastError }}
        </div>
      </template>

      <!-- Hidden iOS Audio Diagnostics Tab (Section 12) -->
      <template v-else>
        <div
          data-testid="ios-audio-diagnostics-panel"
          class="space-y-3"
        >
          <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl pf-muted-surface text-xs">
            <label for="pf-mute-strategy" style="color: var(--pf-muted)">静音对比策略:</label>
            <select
              id="pf-mute-strategy"
              :value="store.audioMuteStrategy"
              :disabled="store.audioMuted"
              class="px-2 py-1 rounded-lg pf-card text-xs"
              @change="store.setAudioMuteStrategy(($event.target as HTMLSelectElement).value as AudioMuteStrategy)"
            >
              <option v-for="opt in muteStrategies" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </div>

          <dl
            class="divide-y rounded-2xl pf-muted-surface px-3 text-xs font-mono"
            style="border-color: var(--pf-border)"
          >
            <div
              v-for="[label, value] in iosRows"
              :key="label"
              class="py-2 flex items-center justify-between gap-3"
              style="border-color: var(--pf-border)"
            >
              <dt style="color: var(--pf-muted)">{{ label }}</dt>
              <dd class="text-right break-all">{{ value }}</dd>
            </div>
          </dl>

          <div
            v-if="store.iosAudioDiagnostics.lastError"
            class="p-3 rounded-xl text-xs font-mono break-all"
            style="background: rgba(220, 38, 38, 0.1); color: var(--pf-danger)"
          >
            lastError: {{ store.iosAudioDiagnostics.lastError }}
          </div>
        </div>
      </template>
    </div>
  </div>
</template>
