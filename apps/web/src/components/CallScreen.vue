<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useAppStore } from "../stores/app";
import PeerPhoneCamera from "./PeerPhoneCamera.vue";
import {
  canUseElementFullscreen,
  enterElementFullscreen,
  exitElementFullscreen,
  isDocumentFullscreen,
} from "../utils/fullscreen";

const store = useAppStore();

const callRootRef = ref<HTMLDivElement | null>(null);
const localVideoRef = ref<HTMLVideoElement | null>(null);
const peerVideoRef = ref<HTMLVideoElement | null>(null);
const pocket4VideoRef = ref<HTMLVideoElement | null>(null);
const swapExternalPrimary = ref(false);
const phonePromoted = ref(false);
const peerPhoneStageActive = ref(false);

// Fullscreen / Immersive state for CallScreen (NEVER uses iOS webkitEnterFullscreen so voice session stays intact)
const isFullscreen = ref(false);
const elementFsActive = ref(false);
const controlsHidden = ref(false);
const pocket4Fill = ref(false);
const rotatedLandscape = ref(false);
const isPortrait = ref(
  typeof window !== "undefined" ? window.innerHeight >= window.innerWidth : true,
);

const peerName = computed(() => (store.peerRole === "dad" ? "父亲" : "家里"));

const formattedClock = computed(() => {
  const sec = store.callDurationSec;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
});

const showPocket4Canvas = computed(
  () => store.localPocket4InCall && store.shouldWatchPocket4,
);

const isPocket4Primary = computed(() => {
  if (!showPocket4Canvas.value) return false;
  return !phonePromoted.value && !(swapExternalPrimary.value && store.peerVideoExpected);
});

const hasAnyVideoStage = computed(
  () => showPocket4Canvas.value || store.peerVideoExpected || store.cameraEnabled || peerPhoneStageActive.value,
);

const modeBadgeText = computed(() => {
  if (store.localPocket4InCall) return "外置镜头";
  if (store.peerVideoExpected || store.cameraEnabled || peerPhoneStageActive.value) return "视频通话";
  return "语音通话";
});

const pocket4VideoClass = computed(() => {
  if (!isPocket4Primary.value) {
    const corner = phonePromoted.value ? "left-4" : "right-4";
    return `absolute top-20 ${corner} w-36 aspect-video rounded-2xl object-cover border border-white/25 shadow-lg z-20 cursor-pointer bg-black`;
  }
  const fit = pocket4Fill.value ? "object-cover" : "object-contain";
  if (rotatedLandscape.value) {
    return `absolute top-1/2 left-1/2 w-[100dvh] h-[100vw] -translate-x-1/2 -translate-y-1/2 rotate-90 ${fit} bg-black`;
  }
  return `absolute inset-0 w-full h-full ${fit} bg-black`;
});

function isPocket4VideoLandscape(): boolean {
  const v = pocket4VideoRef.value;
  return Boolean(v && v.videoWidth > 0 && v.videoHeight > 0 && v.videoWidth > v.videoHeight);
}

function syncElements() {
  store.registerCallVideoElements({
    local: localVideoRef.value,
    peer: peerVideoRef.value,
    pocket4: pocket4VideoRef.value,
  });
}

function handleCameraButton() {
  // Toggle ONLY this phone's camera — never forces the peer's camera on!
  void store.toggleCamera();
}

function handleExternalToggle() {
  // Toggle Pocket 4 view ONLY on this phone — never hijacks the other person's call view or camera!
  if (store.localPocket4InCall) {
    rotatedLandscape.value = false;
    controlsHidden.value = false;
  }
  store.toggleCallPocket4();
}

function handlePocket4VideoClick() {
  if (!isPocket4Primary.value) {
    swapExternalPrimary.value = false;
    phonePromoted.value = false;
    return;
  }
  controlsHidden.value = !controlsHidden.value;
}

function handlePeerStageTap() {
  if (isFullscreen.value) {
    controlsHidden.value = !controlsHidden.value;
  }
}

async function toggleCallFullscreen() {
  if (isFullscreen.value) {
    isFullscreen.value = false;
    controlsHidden.value = false;
    rotatedLandscape.value = false;
    if (elementFsActive.value || isDocumentFullscreen()) {
      elementFsActive.value = false;
      await exitElementFullscreen();
    }
    return;
  }

  const preferLandscape = isPocket4Primary.value && isPocket4VideoLandscape();
  isFullscreen.value = true;
  if (canUseElementFullscreen(callRootRef.value)) {
    const entered = await enterElementFullscreen(callRootRef.value, preferLandscape);
    elementFsActive.value = entered;
    if (isPocket4Primary.value) {
      controlsHidden.value = true;
    }
  } else {
    // iOS Safari / PWA: immersive full-viewport mode without hijacking WebRTC AudioSession
    elementFsActive.value = false;
    controlsHidden.value = true;
  }

  if (typeof window !== "undefined") {
    isPortrait.value = window.innerHeight >= window.innerWidth;
  }
  if (isFullscreen.value && isPortrait.value && preferLandscape) {
    rotatedLandscape.value = true;
  }
}

function handleFullscreenChange() {
  if (!isDocumentFullscreen() && elementFsActive.value) {
    elementFsActive.value = false;
    isFullscreen.value = false;
    controlsHidden.value = false;
    rotatedLandscape.value = false;
  }
}

function handleKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && isFullscreen.value) {
    void toggleCallFullscreen();
  }
}

function handleViewportResize() {
  if (typeof window === "undefined") return;
  isPortrait.value = window.innerHeight >= window.innerWidth;
  if (!isPortrait.value && rotatedLandscape.value) {
    rotatedLandscape.value = false;
  }
}

onMounted(() => {
  syncElements();
  document.addEventListener("fullscreenchange", handleFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
  window.addEventListener("keydown", handleKeydown);
  window.addEventListener("resize", handleViewportResize);
  window.addEventListener("orientationchange", handleViewportResize);
});

watch([localVideoRef, peerVideoRef, pocket4VideoRef], () => {
  syncElements();
});

watch(showPocket4Canvas, (shown) => {
  if (!shown) {
    phonePromoted.value = false;
    swapExternalPrimary.value = false;
  }
});

watch(isPocket4Primary, (primary) => {
  if (!primary) {
    rotatedLandscape.value = false;
    if (!isFullscreen.value) {
      controlsHidden.value = false;
    }
  }
});

onBeforeUnmount(() => {
  document.removeEventListener("fullscreenchange", handleFullscreenChange);
  document.removeEventListener("webkitfullscreenchange", handleFullscreenChange);
  window.removeEventListener("keydown", handleKeydown);
  window.removeEventListener("resize", handleViewportResize);
  window.removeEventListener("orientationchange", handleViewportResize);
  if (elementFsActive.value || isDocumentFullscreen()) {
    void exitElementFullscreen();
  }
  store.registerCallVideoElements({ local: null, peer: null, pocket4: null });
});
</script>

<template>
  <div
    ref="callRootRef"
    data-testid="active-call-screen"
    :data-fullscreen="isFullscreen ? 'true' : 'false'"
    class="fixed inset-0 z-30 bg-neutral-950 text-white flex flex-col overflow-hidden select-none"
  >
    <!-- Video Stage -->
    <div class="relative flex-1 w-full h-full overflow-hidden">
      <!-- Pocket 4 External HD Video Element (Primary in External Camera Mode on Home) -->
      <video
        v-show="showPocket4Canvas && store.pocket4Stream"
        ref="pocket4VideoRef"
        data-testid="call-pocket4-video"
        autoplay
        playsinline
        muted
        :class="pocket4VideoClass"
        :role="!isPocket4Primary ? 'button' : undefined"
        :tabindex="!isPocket4Primary ? 0 : undefined"
        :aria-label="!isPocket4Primary ? '放大 Pocket 4 画面' : undefined"
        @keydown.enter.prevent="handlePocket4VideoClick"
        @keydown.space.prevent="handlePocket4VideoClick"
        @click="handlePocket4VideoClick"
      />

      <!-- Peer Interactive Video Element (always muted; peer voice plays via persistent AudioSessionManager HTMLAudioElement) -->
      <video
        ref="peerVideoRef"
        data-testid="call-peer-video"
        autoplay
        playsinline
        muted
        :class="
          !store.peerVideoExpected || phonePromoted
            ? 'sr-only'
            : isPocket4Primary
              ? controlsHidden
                ? 'hidden'
                : 'absolute top-20 right-4 w-28 sm:w-36 aspect-[3/4] rounded-2xl object-cover border border-white/25 shadow-lg z-20 cursor-pointer bg-neutral-900'
              : 'absolute inset-0 w-full h-full object-cover bg-neutral-950'
        "
        @click="isPocket4Primary && (swapExternalPrimary = !swapExternalPrimary)"
      />

      <!-- Opt-in Bilateral Phone Camera Stage + Floating PiP + Compact Action Pills -->
      <PeerPhoneCamera
        :pocket4-primary="isPocket4Primary"
        :legacy-video-active="store.peerVideoExpected && !phonePromoted"
        :can-promote="isPocket4Primary"
        @promote="phonePromoted = true"
        @video-unavailable="phonePromoted = false"
        :controls-hidden="(isPocket4Primary || peerPhoneStageActive) && controlsHidden"
        @stage-active="peerPhoneStageActive = $event"
        @stage-tap="handlePeerStageTap"
      />

      <!-- Local Legacy Camera Floating PiP (portrait & landscape safe, mirrored for front camera) -->
      <video
        v-show="store.cameraEnabled && store.localStream && !(isPocket4Primary && controlsHidden)"
        ref="localVideoRef"
        data-testid="call-local-video"
        autoplay
        playsinline
        muted
        :class="[
          store.cameraFacing === 'user' ? '-scale-x-100' : '',
          isPocket4Primary && store.peerVideoExpected
            ? 'absolute top-20 left-4 w-24 sm:w-32 aspect-[3/4] rounded-2xl object-cover border border-white/25 shadow-lg z-20 bg-neutral-900'
            : 'absolute top-20 right-4 w-24 sm:w-32 aspect-[3/4] rounded-2xl object-cover border border-white/25 shadow-lg z-20 bg-neutral-900',
        ]"
      />

      <!-- Voice-only or Waiting-for-video Calm Backdrop -->
      <div
        v-if="
          (!showPocket4Canvas || !store.pocket4Stream) && !store.peerVideoExpected && !peerPhoneStageActive
        "
        class="absolute inset-0 flex flex-col items-center justify-center px-6 text-center pointer-events-none"
      >
        <div
          class="w-24 h-24 rounded-full flex items-center justify-center text-3xl font-semibold mb-4 shadow-xl"
          style="background: var(--pf-accent)"
        >
          {{ peerName.slice(0, 1) }}
        </div>
        <p class="text-xl font-semibold">{{ peerName }}</p>
        <p class="text-sm text-neutral-400 mt-1.5">
          <template v-if="store.localPocket4InCall && !store.presence.pocket4Online">
            外置镜头暂未推流 · {{ store.voiceConnectionLabel }}
          </template>
          <template v-else-if="store.localPocket4InCall">正在连接 Pocket 4 高清画面...</template>
          <template v-else>{{ store.voiceConnectionLabel }}</template>
        </p>
      </div>

      <!-- Minimal corner tap pill when controls are hidden in immersive view -->
      <button
        v-if="(isPocket4Primary || peerPhoneStageActive) && controlsHidden"
        type="button"
        data-testid="call-restore-controls-btn"
        class="absolute top-3 right-3 safe-top z-20 px-3.5 py-1.5 rounded-full text-xs font-medium bg-black/60 border border-white/15 text-white/95 backdrop-blur-md shadow-md active:scale-95 transition"
        @click="controlsHidden = false"
      >
        显示控制栏
      </button>

      <!-- Top Floating Status Header -->
      <div
        v-show="!((isPocket4Primary || peerPhoneStageActive) && controlsHidden)"
        class="absolute top-0 inset-x-0 px-3.5 sm:px-4 pt-3 safe-top z-20 flex items-center justify-between gap-2 bg-gradient-to-b from-black/75 to-transparent pb-8"
      >
        <div class="flex items-center gap-2 min-w-0">
          <span class="px-2.5 py-1 rounded-full text-xs font-medium bg-white/15 backdrop-blur-md shrink-0">
            {{ modeBadgeText }}
          </span>
          <span data-testid="call-timer" class="text-sm font-medium tabular-nums text-white/90 shrink-0">
            {{ formattedClock }}
          </span>
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          <button
            v-if="isPocket4Primary && (isPortrait || rotatedLandscape)"
            type="button"
            data-testid="call-rotate-btn"
            class="px-2.5 py-1.5 rounded-full text-xs backdrop-blur-md transition active:scale-95"
            :class="rotatedLandscape ? 'bg-amber-400 text-neutral-950 font-medium' : 'bg-white/15 text-white/95'"
            @click="rotatedLandscape = !rotatedLandscape"
          >
            {{ rotatedLandscape ? "竖屏" : "横屏" }}
          </button>

          <button
            v-if="isPocket4Primary"
            type="button"
            data-testid="call-fit-btn"
            class="px-2.5 py-1.5 rounded-full text-xs bg-white/15 backdrop-blur-md text-white/95 active:scale-95 transition"
            @click="pocket4Fill = !pocket4Fill"
          >
            {{ pocket4Fill ? "适应" : "铺满" }}
          </button>

          <button
            v-if="hasAnyVideoStage"
            type="button"
            data-testid="call-fullscreen-btn"
            class="px-2.5 py-1.5 rounded-full text-xs bg-white/15 backdrop-blur-md text-white/95 active:scale-95 transition"
            @click="toggleCallFullscreen()"
          >
            {{ isFullscreen ? "退出全屏" : "全屏" }}
          </button>

          <button
            type="button"
            class="px-2.5 py-1.5 rounded-full text-xs bg-white/15 backdrop-blur-md text-white/95 active:scale-95 transition"
            @click="store.diagnosticsOpen = true"
          >
            状态
          </button>
        </div>
      </div>

      <!-- Gentle Floating Notices (Autoplay / Weak Network / Reconnecting) -->
      <div class="absolute top-24 inset-x-4 z-30 flex flex-col items-center gap-2 pointer-events-none">
        <button
          v-if="store.autoplayBlocked"
          type="button"
          data-testid="autoplay-unlock-btn"
          class="pointer-events-auto px-4 py-2 rounded-full text-xs font-medium bg-amber-500 text-neutral-950 shadow-lg active:scale-95 transition"
          @click="store.unlockAudioPlayback()"
        >
          浏览器限制了声音播放 · 点击恢复通话声音
        </button>

        <button
          v-if="store.voiceSendFailed"
          type="button"
          data-testid="retry-voice-uplink"
          class="pointer-events-auto px-4 py-2 rounded-full text-xs font-medium bg-red-500/95 text-white shadow-lg active:scale-95 transition"
          @click="store.retryVoiceLeg('publish')"
        >
          对方可能听不见你 · 重试发送语音
        </button>
        <button
          v-if="store.voiceReceiveFailed"
          type="button"
          data-testid="retry-voice-downlink"
          class="pointer-events-auto px-4 py-2 rounded-full text-xs font-medium bg-red-500/95 text-white shadow-lg active:scale-95 transition"
          @click="store.retryVoiceLeg('peer')"
        >
          暂时收不到对方语音 · 重试接收
        </button>

        <div
          v-if="store.isReconnectingAny"
          class="px-4 py-1.5 rounded-full text-xs bg-black/70 text-amber-200 border border-white/10 backdrop-blur-md"
        >
          网络波动，正在自动恢复连接...
        </div>

        <div
          v-if="store.weakNetworkNotice"
          class="pointer-events-auto flex items-center gap-2 px-4 py-1.5 rounded-full text-xs bg-black/75 text-neutral-100 border border-white/10 backdrop-blur-md"
        >
          <span>{{ store.weakNetworkNotice }}</span>
          <button
            v-if="store.networkAdaptationLevel === 'voice_only_emergency'"
            type="button"
            class="underline text-amber-300 font-medium"
            @click="store.retryPocket4Watch()"
          >
            尝试恢复高清
          </button>
        </div>

        <button
          v-if="store.circuitBreakerNotice"
          type="button"
          class="pointer-events-auto px-4 py-2 rounded-full text-xs font-medium bg-red-500/95 text-white shadow-lg active:scale-95 transition"
          @click="store.manualRebuildAll()"
        >
          {{ store.circuitBreakerNotice }}
        </button>
      </div>

      <!-- Floating Glass Bottom Control Dock (Unified SVG Icons) -->
      <div
        v-show="!((isPocket4Primary || peerPhoneStageActive) && controlsHidden)"
        class="pointer-events-none absolute bottom-0 inset-x-0 px-4 pb-5 safe-bottom z-20 bg-gradient-to-t from-black/85 via-black/45 to-transparent pt-8"
      >
        <div class="pointer-events-auto max-w-md mx-auto flex items-center justify-around gap-1.5 px-3 py-3 rounded-3xl bg-white/10 backdrop-blur-xl border border-white/15 shadow-2xl">
          <!-- Mute -->
          <button
            type="button"
            data-testid="call-mute-btn"
            class="flex flex-col items-center gap-1 min-w-12 active:scale-95 transition"
            @click="store.toggleMute()"
          >
            <span
              class="w-12 h-12 rounded-full flex items-center justify-center transition"
              :class="store.audioMuted ? 'bg-white text-neutral-950 shadow-md' : 'bg-white/15 text-white'"
            >
              <svg v-if="store.audioMuted" class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M3 3l18 18M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6M19 11a7 7 0 0 1-1.26 4M5 11a7 7 0 0 0 11.15 5.63M12 18v3m-3 0h6" />
              </svg>
              <svg v-else class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="2" width="6" height="12" rx="3" />
                <path stroke-linecap="round" stroke-linejoin="round" d="M5 10a7 7 0 0 0 14 0M12 17v4m-3 0h6" />
              </svg>
            </span>
            <span class="text-[11px] text-neutral-200">{{ store.audioMuted ? "已静音" : "麦克风" }}</span>
          </button>

          <!-- Legacy browser-to-browser camera: the separate control above also works with Android. -->
          <button
            type="button"
            data-testid="call-camera-btn"
            v-if="!store.peerVoiceOnly || store.cameraEnabled"
            title="网页间视频通道；与安卓互看时请使用上方开启视频"
            :disabled="store.phoneCameraBusy"
            class="flex flex-col items-center gap-1 min-w-12 active:scale-95 transition disabled:opacity-45"
            @click="handleCameraButton()"
          >
            <span
              class="w-12 h-12 rounded-full flex items-center justify-center transition"
              :class="store.cameraEnabled ? 'bg-emerald-500 text-neutral-950 shadow-md' : 'bg-white/15 text-white'"
            >
              <svg v-if="store.cameraEnabled" class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="2.5" y="6" width="13.5" height="12" rx="2.5" />
                <path d="m16 10 5-3v10l-5-3" />
              </svg>
              <svg v-else class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M3 3l18 18M10.5 6h3A2.5 2.5 0 0 1 16 8.5v2l5-3v9l-2.5-1.5M16 15.5a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 15.5v-7A2.5 2.5 0 0 1 5 6h1.2" />
              </svg>
            </span>
            <span class="text-[11px] text-neutral-200">
              {{ store.cameraEnabled ? "关镜头" : "开网页镜头" }}
            </span>
          </button>

          <!-- Flip Camera (when legacy web camera is on) -->
          <button
            v-if="store.cameraEnabled"
            type="button"
            data-testid="call-flip-btn"
            :disabled="store.switchingCamera"
            class="flex flex-col items-center gap-1 min-w-12 active:scale-95 transition disabled:opacity-50"
            @click="store.flipCamera()"
          >
            <span class="w-12 h-12 rounded-full bg-white/15 text-white flex items-center justify-center">
              <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182" />
              </svg>
            </span>
            <span class="text-[11px] text-neutral-200">翻转</span>
          </button>

          <!-- External Camera Mode Toggle (Local-only view; never alters peer device) -->
          <button
            type="button"
            data-testid="call-external-mode-btn"
            class="flex flex-col items-center gap-1 min-w-12 active:scale-95 transition"
            @click="handleExternalToggle()"
          >
            <span
              class="w-12 h-12 rounded-full flex items-center justify-center transition"
              :class="store.localPocket4InCall ? 'bg-amber-400 text-neutral-950 shadow-md' : 'bg-white/15 text-white'"
            >
              <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
                <circle cx="12" cy="12" r="3" />
                <path stroke-linecap="round" d="M6.5 8.5h.01" />
              </svg>
            </span>
            <span class="text-[11px] text-neutral-200">
              {{ store.localPocket4InCall ? "关闭Pocket" : "看Pocket" }}
            </span>
          </button>

          <!-- Hangup -->
          <button
            type="button"
            data-testid="call-hangup-btn"
            class="flex flex-col items-center gap-1 min-w-12 active:scale-95 transition"
            @click="store.hangupCall()"
          >
            <span class="w-12 h-12 rounded-full bg-red-600 text-white flex items-center justify-center shadow-lg">
              <svg class="w-5 h-5 rotate-[135deg]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z" />
              </svg>
            </span>
            <span class="text-[11px] text-neutral-200">挂断</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
