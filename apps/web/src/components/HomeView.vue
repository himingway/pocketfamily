<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { CallMode } from "@pocketfamily/shared";
import { useAppStore } from "../stores/app";
import {
  canUseElementFullscreen,
  canUseVideoNativeFullscreen,
  enterElementFullscreen,
  enterVideoNativeFullscreen,
  exitElementFullscreen,
  isDocumentFullscreen,
} from "../utils/fullscreen";

const store = useAppStore();
const previewVideoRef = ref<HTMLVideoElement | null>(null);
const pocket4StageRef = ref<HTMLDivElement | null>(null);
const headerTapCount = ref(0);
let headerTapTimer: ReturnType<typeof setTimeout> | null = null;

// Pocket 4 Fullscreen state (supports Android/Desktop Fullscreen API + iOS Safari/PWA fallback)
const isPocket4Fullscreen = ref(false);
const elementFsActive = ref(false);
const rotatedLandscape = ref(false);
const fillScreen = ref(false);
const fsControlsVisible = ref(true);
const isPortrait = ref(
  typeof window !== "undefined" ? window.innerHeight >= window.innerWidth : true,
);
let fsControlsTimer: ReturnType<typeof setTimeout> | null = null;
let previousBodyOverflow = "";

const myRoleLabel = computed(() => (store.myRole === "dad" ? "父亲端" : "家人端"));
const peerRoleLabel = computed(() => (store.peerRole === "dad" ? "父亲" : "家里"));
const canNativeVideoFs = computed(
  () => !elementFsActive.value && canUseVideoNativeFullscreen(previewVideoRef.value),
);

function isPocket4VideoLandscape(): boolean {
  const v = previewVideoRef.value;
  return Boolean(v && v.videoWidth > 0 && v.videoHeight > 0 && v.videoWidth > v.videoHeight);
}

function clearFsControlsTimer() {
  if (fsControlsTimer !== null) {
    clearTimeout(fsControlsTimer);
    fsControlsTimer = null;
  }
}

function scheduleHideFsControls() {
  clearFsControlsTimer();
  if (!isPocket4Fullscreen.value) return;
  fsControlsTimer = setTimeout(() => {
    fsControlsVisible.value = false;
  }, 3500);
}

function revealFsControls() {
  fsControlsVisible.value = true;
  scheduleHideFsControls();
}

function handleVideoTap() {
  if (!isPocket4Fullscreen.value) return;
  if (fsControlsVisible.value) {
    clearFsControlsTimer();
    fsControlsVisible.value = false;
  } else {
    revealFsControls();
  }
}

async function enterPocket4Fullscreen() {
  if (!store.shouldWatchPocket4 || !store.pocket4Stream) return;
  const preferLandscape = isPocket4VideoLandscape();
  previousBodyOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  isPocket4Fullscreen.value = true;
  fsControlsVisible.value = true;
  scheduleHideFsControls();

  if (canUseElementFullscreen(pocket4StageRef.value)) {
    const entered = await enterElementFullscreen(pocket4StageRef.value, preferLandscape);
    elementFsActive.value = entered;
  } else {
    elementFsActive.value = false;
  }

  // If browser/OS rotation lock kept the viewport portrait while the Pocket 4 feed is landscape,
  // automatically apply 90-degree widescreen CSS rotation so fullscreen fills the screen immediately.
  if (typeof window !== "undefined") {
    isPortrait.value = window.innerHeight >= window.innerWidth;
  }
  if (isPocket4Fullscreen.value && isPortrait.value && preferLandscape) {
    rotatedLandscape.value = true;
  }
}

async function exitPocket4Fullscreen() {
  clearFsControlsTimer();
  isPocket4Fullscreen.value = false;
  rotatedLandscape.value = false;
  fillScreen.value = false;
  fsControlsVisible.value = true;
  document.body.style.overflow = previousBodyOverflow;

  if (elementFsActive.value || isDocumentFullscreen()) {
    elementFsActive.value = false;
    await exitElementFullscreen();
  }
}

function toggleRotatedLandscape() {
  rotatedLandscape.value = !rotatedLandscape.value;
  revealFsControls();
}

function toggleFillScreen() {
  fillScreen.value = !fillScreen.value;
  revealFsControls();
}

function openNativeIosFullscreen() {
  const video = previewVideoRef.value;
  if (!video) return;
  const ok = enterVideoNativeFullscreen(video);
  if (ok) {
    revealFsControls();
  }
}

async function startExternalCallFromFullscreen() {
  await exitPocket4Fullscreen();
  store.initiateCall("external");
}

function redialFromHistory(mode: CallMode) {
  const targetMode: CallMode =
    mode === "external" && !store.presence.pocket4Online ? "voice" : mode;
  store.initiateCall(targetMode);
}

function handleFullscreenChange() {
  const active = isDocumentFullscreen();
  if (!active && elementFsActive.value) {
    elementFsActive.value = false;
    if (isPocket4Fullscreen.value) {
      void exitPocket4Fullscreen();
    }
  }
}

function handleKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && isPocket4Fullscreen.value) {
    void exitPocket4Fullscreen();
  }
}

function handleViewportResize() {
  if (typeof window === "undefined") return;
  isPortrait.value = window.innerHeight >= window.innerWidth;
  if (!isPortrait.value && rotatedLandscape.value) {
    // Device was physically rotated to landscape — avoid double rotation
    rotatedLandscape.value = false;
  }
}

function handleWebkitEndFullscreen() {
  // iOS Safari may pause MediaStream video when exiting native player fullscreen
  void previewVideoRef.value?.play().catch(() => {});
}

function handleHeaderTap() {
  headerTapCount.value += 1;
  if (headerTapTimer !== null) clearTimeout(headerTapTimer);
  if (headerTapCount.value >= 5) {
    headerTapCount.value = 0;
    store.diagnosticsOpen = true;
    return;
  }
  headerTapTimer = setTimeout(() => {
    headerTapCount.value = 0;
  }, 1500);
}

function formatCallTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (sameDay) return `今天 ${hhmm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
}

function formatDuration(entry: { answeredAt: number | null; endedAt: number }): string {
  if (!entry.answeredAt) return "未接通";
  const sec = Math.max(0, Math.round((entry.endedAt - entry.answeredAt) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}

function modeLabel(mode: string): string {
  if (mode === "external") return "外置镜头通话";
  if (mode === "video") return "视频通话";
  return "语音通话";
}

onMounted(() => {
  store.registerHomePreviewVideo(previewVideoRef.value);
  document.addEventListener("fullscreenchange", handleFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
  window.addEventListener("keydown", handleKeydown);
  window.addEventListener("resize", handleViewportResize);
  window.addEventListener("orientationchange", handleViewportResize);
});

watch(previewVideoRef, (el, prev) => {
  prev?.removeEventListener("webkitendfullscreen", handleWebkitEndFullscreen);
  el?.addEventListener("webkitendfullscreen", handleWebkitEndFullscreen);
  store.registerHomePreviewVideo(el);
});

watch(
  () => store.isInActiveCall,
  (inCall) => {
    if (inCall && isPocket4Fullscreen.value) {
      void exitPocket4Fullscreen();
    }
  },
);

watch(
  () => store.pocket4Stream,
  (stream) => {
    if (!stream && isPocket4Fullscreen.value) {
      void exitPocket4Fullscreen();
    }
  },
);

onBeforeUnmount(() => {
  if (headerTapTimer !== null) {
    clearTimeout(headerTapTimer);
    headerTapTimer = null;
  }
  previewVideoRef.value?.removeEventListener("webkitendfullscreen", handleWebkitEndFullscreen);
  document.removeEventListener("fullscreenchange", handleFullscreenChange);
  document.removeEventListener("webkitfullscreenchange", handleFullscreenChange);
  window.removeEventListener("keydown", handleKeydown);
  window.removeEventListener("resize", handleViewportResize);
  window.removeEventListener("orientationchange", handleViewportResize);
  if (isPocket4Fullscreen.value) {
    void exitPocket4Fullscreen();
  }
  store.registerHomePreviewVideo(null);
});
</script>

<template>
  <div class="min-h-full flex flex-col max-w-lg mx-auto px-5 pb-8 safe-top safe-bottom">
    <!-- Minimal Warm Header -->
    <header class="flex items-center justify-between py-3">
      <button
        type="button"
        class="text-left focus:outline-none"
        @click="handleHeaderTap"
      >
        <div class="flex items-center gap-2">
          <span class="text-lg font-semibold tracking-tight">PocketFamily</span>
          <span class="text-[11px] px-2 py-0.5 rounded-full pf-muted-surface font-medium" style="color: var(--pf-muted)">
            {{ myRoleLabel }}
          </span>
        </div>
        <div class="flex items-center gap-1.5 mt-0.5 text-xs" style="color: var(--pf-muted)">
          <span
            class="inline-block w-2 h-2 rounded-full transition-colors"
            :style="{ background: store.wsConnected ? (store.peerOnline ? 'var(--pf-ok)' : 'var(--pf-warn)') : 'var(--pf-muted)' }"
          />
          <span v-if="!store.wsConnected">正在连接家庭空间...</span>
          <span v-else-if="store.peerOnline">{{ peerRoleLabel }}在线</span>
          <span v-else>{{ peerRoleLabel }}暂未打开页面</span>
        </div>
      </button>

      <div class="flex items-center gap-2">
        <button
          type="button"
          aria-label="切换深浅色主题"
          class="w-10 h-10 rounded-full pf-card flex items-center justify-center transition active:scale-95"
          @click="store.toggleTheme()"
        >
          <svg v-if="store.theme === 'dark'" class="w-4.5 h-4.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <circle cx="12" cy="12" r="4" />
            <path stroke-linecap="round" d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" />
          </svg>
          <svg v-else class="w-4.5 h-4.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="设置"
          data-testid="open-settings-btn"
          class="w-10 h-10 rounded-full pf-card flex items-center justify-center transition active:scale-95"
          @click="store.settingsOpen = true"
        >
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.573-1.066Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
      </div>
    </header>

    <!-- Session Replaced Gentle Notice -->
    <div
      v-if="store.sessionReplacedReason"
      class="mt-2 px-4 py-3 rounded-2xl text-xs leading-relaxed"
      style="background: rgba(217, 119, 6, 0.14); color: var(--pf-warn)"
    >
      {{ store.sessionReplacedReason }}
    </div>

    <!-- Main Hero Card: DJI Pocket 4 External Camera Live -->
    <section
      class="mt-3 pf-card rounded-3xl shadow-sm"
      :class="isPocket4Fullscreen ? '' : 'overflow-hidden'"
    >
      <div
        ref="pocket4StageRef"
        data-testid="home-pocket4-stage"
        :data-fullscreen="isPocket4Fullscreen ? 'true' : 'false'"
        :class="
          isPocket4Fullscreen
            ? 'fixed inset-0 z-50 bg-black flex items-center justify-center overflow-hidden select-none'
            : 'relative aspect-video rounded-t-3xl bg-neutral-950 flex items-center justify-center overflow-hidden'
        "
      >
        <div
          :class="
            isPocket4Fullscreen && rotatedLandscape
              ? 'absolute top-1/2 left-1/2 w-[100dvh] h-[100vw] -translate-x-1/2 -translate-y-1/2 rotate-90'
              : 'w-full h-full'
          "
          @click="handleVideoTap"
          @dblclick="!isPocket4Fullscreen && enterPocket4Fullscreen()"
        >
          <video
            v-show="store.shouldWatchPocket4 && store.pocket4Stream"
            ref="previewVideoRef"
            data-testid="home-pocket4-video"
            autoplay
            playsinline
            :muted="store.pocket4AudioMuted"
            :class="
              isPocket4Fullscreen && fillScreen
                ? 'w-full h-full object-cover'
                : 'w-full h-full object-contain bg-black'
            "
          />
        </div>

        <!-- Live badge (normal card mode) -->
        <div
          v-if="store.presence.pocket4Online && !isPocket4Fullscreen"
          data-testid="pocket4-live-badge"
          class="absolute top-3 left-3 flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-black/60 text-white backdrop-blur-md"
        >
          <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span>Pocket 4 直播中</span>
        </div>

        <!-- Normal card bottom-right controls: Dad preview hide + Audio + Fullscreen -->
        <div
          v-if="store.shouldWatchPocket4 && store.pocket4Stream && !isPocket4Fullscreen"
          class="absolute bottom-3 right-3 flex items-center gap-1.5"
        >
          <button
            v-if="store.myRole === 'dad' && store.pocket4UserWatchEnabled"
            type="button"
            class="px-2.5 py-1.5 rounded-full text-xs font-medium bg-black/60 text-white/90 backdrop-blur-md active:scale-95 transition"
            @click="store.toggleDadPocket4Preview()"
          >
            收起预览
          </button>
          <button
            v-if="store.pocket4HasAudioTrack"
            type="button"
            data-testid="home-pocket4-audio-btn"
            class="px-3 py-1.5 rounded-full text-xs font-medium bg-black/60 text-white backdrop-blur-md active:scale-95 transition"
            @click="store.togglePocket4Audio()"
          >
            {{ store.pocket4AudioMuted ? "点击开声" : "静音预览" }}
          </button>
          <button
            type="button"
            data-testid="home-pocket4-fullscreen-btn"
            aria-label="全屏观看 Pocket 4"
            class="flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-medium bg-black/70 text-white backdrop-blur-md active:scale-95 transition"
            @click="enterPocket4Fullscreen()"
          >
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
            </svg>
            <span>全屏</span>
          </button>
        </div>

        <!-- Fullscreen Floating Top Bar -->
        <div
          v-if="isPocket4Fullscreen && fsControlsVisible"
          class="absolute top-0 inset-x-0 px-4 pt-3 pb-8 safe-top z-20 flex items-center justify-between bg-gradient-to-b from-black/75 to-transparent"
          @click.stop
        >
          <div class="flex items-center gap-2 px-3 py-1 rounded-full text-xs font-medium bg-black/55 text-white backdrop-blur-md">
            <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span>Pocket 4 直播中</span>
          </div>

          <button
            type="button"
            data-testid="home-pocket4-exit-fullscreen-btn"
            class="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-medium bg-white/15 text-white backdrop-blur-md active:scale-95 transition"
            @click="exitPocket4Fullscreen()"
          >
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
            </svg>
            <span>退出全屏</span>
          </button>
        </div>

        <!-- Fullscreen Floating Bottom Controls -->
        <div
          v-if="isPocket4Fullscreen && fsControlsVisible"
          class="absolute bottom-0 inset-x-0 px-4 pt-10 pb-5 safe-bottom z-20 flex flex-wrap items-center justify-center gap-2 bg-gradient-to-t from-black/80 via-black/40 to-transparent"
          @click.stop
        >
          <button
            v-if="store.pocket4HasAudioTrack"
            type="button"
            class="px-3.5 py-2 rounded-full text-xs font-medium bg-white/15 text-white backdrop-blur-md active:scale-95 transition"
            @click="
              store.togglePocket4Audio();
              revealFsControls();
            "
          >
            {{ store.pocket4AudioMuted ? "点击开声" : "静音预览" }}
          </button>

          <button
            v-if="isPortrait || rotatedLandscape"
            type="button"
            data-testid="home-pocket4-rotate-btn"
            class="px-3.5 py-2 rounded-full text-xs font-medium backdrop-blur-md active:scale-95 transition"
            :class="rotatedLandscape ? 'bg-amber-400 text-neutral-950' : 'bg-white/15 text-white'"
            @click="toggleRotatedLandscape()"
          >
            {{ rotatedLandscape ? "恢复竖屏" : "横屏旋转" }}
          </button>

          <button
            type="button"
            data-testid="home-pocket4-fit-btn"
            class="px-3.5 py-2 rounded-full text-xs font-medium bg-white/15 text-white backdrop-blur-md active:scale-95 transition"
            @click="toggleFillScreen()"
          >
            {{ fillScreen ? "原始比例" : "铺满屏幕" }}
          </button>

          <button
            v-if="canNativeVideoFs"
            type="button"
            data-testid="home-pocket4-native-fs-btn"
            class="px-3.5 py-2 rounded-full text-xs font-medium bg-white/15 text-white backdrop-blur-md active:scale-95 transition"
            @click="openNativeIosFullscreen()"
          >
            系统全屏
          </button>

          <button
            v-if="store.presence.pocket4Online"
            type="button"
            class="px-3.5 py-2 rounded-full text-xs font-medium pf-btn-accent active:scale-95 transition"
            @click="startExternalCallFromFullscreen()"
          >
            {{ store.peerVoiceOnly ? "语音＋本机看 Pocket" : "外置镜头通话" }}
          </button>
        </div>

        <!-- Placeholder States -->
        <div v-if="!store.presence.pocket4Online" class="px-6 text-center text-neutral-300">
          <div class="w-12 h-12 rounded-2xl bg-white/10 flex items-center justify-center mx-auto mb-3">
            <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <rect x="3" y="6" width="14" height="12" rx="2.5" />
              <path d="m17 10 4-2.5v9L17 14" />
            </svg>
          </div>
          <p class="text-sm font-medium text-white">外置高清镜头未开播</p>
          <p class="text-xs text-neutral-400 mt-1">
            {{ store.myRole === "dad" ? "开启 DJI Pocket 4 推流后，家人将立即看到画面" : "父亲开启 DJI Pocket 4 后，画面会自动出现在这里" }}
          </p>
        </div>

        <div
          v-else-if="store.myRole === 'dad' && !store.pocket4UserWatchEnabled"
          class="px-6 text-center text-neutral-200"
        >
          <p class="text-sm font-medium text-white">Pocket 4 已在线直播</p>
          <p class="text-xs text-neutral-400 mt-1 mb-3">默认关闭本地回看以节省流量</p>
          <button
            type="button"
            class="px-4 py-2 rounded-full text-xs font-medium bg-white/15 text-white hover:bg-white/25 transition active:scale-95"
            @click="store.toggleDadPocket4Preview()"
          >
            预览 Pocket 4 画面
          </button>
        </div>

        <div
          v-else-if="store.shouldWatchPocket4 && !store.pocket4Stream"
          class="flex items-center gap-2 text-xs text-neutral-300"
        >
          <span class="inline-block w-4 h-4 rounded-full border-2 border-white/25 border-t-white animate-spin" />
          <span>正在加载高清画面...</span>
        </div>
      </div>

      <!-- Primary Action Footer inside Hero Card -->
      <div class="p-4 flex items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="text-sm font-semibold">
            {{ store.presence.pocket4Online ? "一起看外置高清画面" : "随时一键联系家人" }}
          </p>
          <p class="text-xs mt-0.5 truncate" style="color: var(--pf-muted)">
            {{ store.presence.pocket4Online ? "主画面高清无转码 · 语音实时互动" : "语音优先 · 手机视频随心切换" }}
          </p>
        </div>
        <button
          v-if="store.presence.pocket4Online"
          type="button"
          data-testid="call-external-btn"
          class="shrink-0 h-11 px-4 rounded-2xl text-sm font-medium pf-btn-accent shadow-sm transition active:scale-[0.98]"
          @click="store.initiateCall('external')"
        >
          外置镜头通话
        </button>
      </div>
    </section>

    <!-- Clean Call Action Buttons (Mobile-First Large Touch Targets) -->
    <section class="mt-4 grid grid-cols-2 gap-3">
      <button
        type="button"
        data-testid="call-video-btn"
        class="pf-card rounded-3xl p-4 text-left flex flex-col justify-between h-28 transition active:scale-[0.98] shadow-sm hover:shadow"
        @click="store.initiateCall('video')"
      >
        <div class="w-10 h-10 rounded-2xl flex items-center justify-center" style="background: rgba(217, 107, 67, 0.14); color: var(--pf-accent)">
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="2.5" y="6" width="13.5" height="12" rx="2.5" />
            <path d="m16 10 5-3v10l-5-3" />
          </svg>
        </div>
        <div>
          <p class="text-sm font-semibold">{{ store.peerVoiceOnly ? "语音＋可选手机视频" : "视频通话" }}</p>
          <p class="text-xs mt-0.5" style="color: var(--pf-muted)">{{ store.peerVoiceOnly ? "接通后可各自开启视频" : "面对面聊聊" }}</p>
        </div>
      </button>

      <button
        type="button"
        data-testid="call-voice-btn"
        class="pf-card rounded-3xl p-4 text-left flex flex-col justify-between h-28 transition active:scale-[0.98] shadow-sm hover:shadow"
        @click="store.initiateCall('voice')"
      >
        <div class="w-10 h-10 rounded-2xl flex items-center justify-center" style="background: rgba(16, 185, 129, 0.14); color: var(--pf-ok)">
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z" />
          </svg>
        </div>
        <div>
          <p class="text-sm font-semibold">语音通话</p>
          <p class="text-xs mt-0.5" style="color: var(--pf-muted)">低流量清晰语音</p>
        </div>
      </button>
    </section>

    <!-- Gentle Recent Activity with Quick Redial -->
    <section class="mt-6">
      <h2 class="text-xs font-medium px-1 mb-2.5" style="color: var(--pf-muted)">最近联系</h2>
      <div v-if="store.callHistory.length === 0" class="pf-card rounded-3xl px-4 py-6 text-center text-xs" style="color: var(--pf-muted)">
        还没有通话记录，随时点击上方按钮开始
      </div>
      <ul v-else class="pf-card rounded-3xl divide-y overflow-hidden" style="border-color: var(--pf-border)">
        <li
          v-for="item in store.callHistory.slice(0, 6)"
          :key="item.id"
          class="px-4 py-3 flex items-center justify-between gap-3 text-sm"
          style="border-color: var(--pf-border)"
        >
          <div class="flex items-center gap-3 min-w-0">
            <span
              class="w-9 h-9 rounded-2xl shrink-0 flex items-center justify-center"
              :style="
                item.missed
                  ? 'background: rgba(220, 38, 38, 0.1); color: var(--pf-danger)'
                  : 'background: var(--pf-surface-muted); color: var(--pf-muted)'
              "
            >
              <svg v-if="item.callerRole === store.myRole" class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M7 17 17 7m0 0H9m8 0v8" />
              </svg>
              <svg v-else class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M17 7 7 17m0 0h8m-8 0V9" />
              </svg>
            </span>
            <div class="min-w-0">
              <p class="font-medium flex items-center gap-1.5">
                <span class="truncate">{{ modeLabel(item.mode) }}</span>
                <span
                  v-if="item.missed"
                  class="text-[11px] px-2 py-0.5 rounded-full shrink-0"
                  style="background: rgba(220, 38, 38, 0.1); color: var(--pf-danger)"
                >
                  未接
                </span>
              </p>
              <p class="text-xs mt-0.5" style="color: var(--pf-muted)">
                {{ item.callerRole === store.myRole ? "我发起" : "对方发起" }} · {{ formatCallTime(item.startedAt) }}
              </p>
            </div>
          </div>

          <div class="flex items-center gap-2 shrink-0">
            <span class="text-xs font-medium tabular-nums" style="color: var(--pf-muted)">
              {{ formatDuration(item) }}
            </span>
            <button
              type="button"
              :aria-label="`回拨${modeLabel(item.mode)}`"
              class="w-8 h-8 rounded-full pf-muted-surface flex items-center justify-center transition active:scale-90"
              style="color: var(--pf-ok)"
              @click="redialFromHistory(item.mode)"
            >
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z" />
              </svg>
            </button>
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>
