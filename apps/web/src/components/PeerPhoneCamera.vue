<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { WhepReader } from "@pocketfamily/rtc-core";
import type { PhoneCameraError, PhoneCameraFacing, PhoneCameraPublisher } from "../services/phone-camera";
import { useAppStore } from "../stores/app";

const props = withDefaults(
  defineProps<{
    pocket4Primary?: boolean;
    legacyVideoActive?: boolean;
    canPromote?: boolean;
    controlsHidden?: boolean;
  }>(),
  {
    pocket4Primary: false,
    legacyVideoActive: false,
    controlsHidden: false,
  },
);

const emit = defineEmits<{
  stageActive: [active: boolean];
  stageTap: [];
  promote: [];
  videoUnavailable: [];
}>();

const store = useAppStore();
const video = ref<HTMLVideoElement | null>(null);
const localVideo = ref<HTMLVideoElement | null>(null);
const localStream = shallowRef<MediaStream | null>(null);
const opened = ref(false);
const playing = ref(false);
const sharing = ref(false);
const flipping = ref(false);
const flipReady = ref(false);
const localFacing = ref<PhoneCameraFacing | null>(null);
const peerFill = ref(false);
const status = ref("");
const shareStatus = ref("");
let reader: WhepReader | null = null;
let publisher: PhoneCameraPublisher | null = null;
let timeout: ReturnType<typeof setTimeout> | null = null;
let frameWatch: ReturnType<typeof setInterval> | null = null;

const peerTakesMainStage = computed(
  () => opened.value && playing.value && !props.pocket4Primary && !props.legacyVideoActive,
);

const peerVideoClass = computed(() => {
  if (!props.pocket4Primary && !props.legacyVideoActive) {
    const fit = peerFill.value ? "object-cover" : "object-contain";
    return `absolute inset-0 z-10 w-full h-full bg-black ${fit} transition-opacity duration-200 ${playing.value ? "opacity-100" : "opacity-0 pointer-events-none"}`;
  }
  if (props.controlsHidden) {
    return "hidden";
  }
  return "absolute top-20 left-4 z-20 w-32 sm:w-40 aspect-[3/4] rounded-2xl border border-white/25 bg-black object-cover shadow-xl";
});

watch(
  peerTakesMainStage,
  (active) => {
    emit("stageActive", active);
  },
  { immediate: true },
);

function clearTimeoutOnce() {
  if (timeout !== null) clearTimeout(timeout);
  timeout = null;
}

function closeReader() {
  const previous = reader;
  reader = null;
  store.setViewingPeerPhoneCamera(false);
  clearTimeoutOnce();
  if (frameWatch !== null) clearInterval(frameWatch);
  frameWatch = null;
  opened.value = false;
  playing.value = false;
  emit("videoUnavailable");
  peerFill.value = false;
  if (video.value) {
    video.value.pause();
    video.value.srcObject = null;
  }
  previous?.close();
}

function closePublisher() {
  const previous = publisher;
  publisher = null;
  sharing.value = false;
  flipping.value = false;
  flipReady.value = false;
  localFacing.value = null;
  localStream.value = null;
  if (localVideo.value) localVideo.value.srcObject = null;
  previous?.close();
}

function closeVideo() {
  closePublisher();
  closeReader();
  status.value = "";
  shareStatus.value = "";
}

function startReading() {
  if (reader) return;
  if (document.visibilityState === "hidden" || store.networkAdaptationLevel !== "normal") {
    status.value = "先保留语音，网络恢复后再试。";
    return;
  }
  let current: WhepReader | null = null;
  const fail = (reason?: "not-configured" | "no-route") => {
    if (!current || reader !== current) return;
    closeReader();
    status.value = reason === "not-configured" ? "服务器尚未开启对方摄像头。" :
      reason === "no-route" ? "服务器没有提供可用的对方摄像头接口，请检查版本或视频配置。" :
        "暂时看不到对方手机。请对方开启视频再试。";
  };
  current = store.createPeerPhoneCameraReader((stream) => {
    if (reader !== current || !video.value || !stream.getVideoTracks().length) return;
    video.value.srcObject = stream;
    void video.value.play().catch(() => {});
  }, fail);
  if (!current) return;
  reader = current;
  store.setViewingPeerPhoneCamera(true);
  if (reader !== current) return; // Weak-network state may synchronously close the reader.
  status.value = "等对方开启视频…";
  opened.value = true;
  timeout = setTimeout(fail, 35_000);
  reader.start();
}

function toggleReader() {
  if (!opened.value) { startReading(); return; }
  closeReader();
  status.value = "";
}

function toggleVideo() {
  if (sharing.value) { closeVideo(); return; }
  if (store.networkAdaptationLevel !== "normal") {
    shareStatus.value = "网络较弱，先保留语音。";
    return;
  }
  const fail = (reason: PhoneCameraError) => {
    closePublisher();
    shareStatus.value = reason === "not-configured" ? "服务器尚未开启本机摄像头。" :
      reason === "no-route" ? "服务器没有提供可用的本机摄像头接口，请检查版本或视频配置。" :
        reason === "denied" ? "未取得摄像头权限，仍可看对方，语音不受影响。" :
          "未能开启本机摄像头，语音仍可使用。";
  };
  const source = store.createPhoneCameraPublisher({
    stream: (stream, facing) => {
      if (publisher !== source) return;
      localStream.value = stream;
      localFacing.value = facing;
    },
    ready: (ready) => {
      if (publisher !== source) return;
      flipReady.value = ready;
      if (!ready) shareStatus.value = "正在连接本机摄像头…";
    },
    connected: () => { if (publisher === source) shareStatus.value = "正在发送本机画面"; },
    error: (reason) => { if (publisher === source) fail(reason); },
  });
  if (!source) {
    shareStatus.value = "关闭网页镜头或等摄像头操作完成后再试。";
    return;
  }
  publisher = source;
  sharing.value = true;
  flipReady.value = false;
  localFacing.value = null;
  shareStatus.value = "正在连接本机摄像头…";
  startReading();
  source.start();
}

async function flipLocalCamera() {
  const active = publisher;
  if (!active || !flipReady.value || flipping.value) return;
  flipping.value = true;
  try {
    await active.flip();
  } finally {
    if (publisher === active) flipping.value = false;
  }
}

function handlePeerVideoClick() {
  if (peerTakesMainStage.value) {
    emit("stageTap");
  } else if (playing.value && props.canPromote) {
    emit("promote");
  }
}

function onPlaying() {
  const current = reader;
  const element = video.value;
  if (!current || !element) return;
  clearTimeoutOnce();
  playing.value = true;
  status.value = "";
  if (frameWatch !== null) clearInterval(frameWatch);
  const progress = () => element.getVideoPlaybackQuality?.().totalVideoFrames ?? element.currentTime;
  let last = progress();
  let seen = performance.now();
  frameWatch = setInterval(() => {
    if (reader !== current) return;
    const latest = progress();
    const now = performance.now();
    if (latest !== last) {
      last = latest;
      seen = now;
    } else if (now - seen >= 9_000) {
      closeReader();
      status.value = "对方画面已中断，语音不受影响。";
    }
  }, 2_000);
}

function onVisibility() {
  if (document.visibilityState === "hidden") closeVideo();
}

watch([localVideo, localStream], ([element, stream]) => {
  if (!element) return;
  element.srcObject = stream;
  if (stream) void element.play().catch(() => {});
}, { flush: "post" });
watch([() => store.activeCall?.id, () => store.activeCall?.mode, () => store.isInActiveCall,
  () => store.currentDeviceId, () => store.peerRole, () => store.hasActiveMediaConsent], closeVideo, { flush: "sync" });
watch(() => store.networkAdaptationLevel, (level) => {
  if (level === "normal" || (!reader && !publisher)) return;
  closeVideo();
  status.value = "网络较弱，已停止手机画面，保留语音。";
}, { flush: "sync" });
onMounted(() => {
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", closeVideo);
});
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", onVisibility);
  window.removeEventListener("pagehide", closeVideo);
  closeVideo();
});
</script>

<template>
  <!-- Peer phone video: full main stage when no Pocket 4 / legacy video takes primary, else floating PiP -->
  <video
    v-show="opened"
    ref="video"
    data-testid="peer-phone-video"
    :class="peerVideoClass"
    :role="playing && canPromote ? 'button' : undefined"
    :tabindex="playing && canPromote ? 0 : undefined"
    :aria-label="playing && canPromote ? '放大对方手机画面' : undefined"
    @keydown.enter.prevent="handlePeerVideoClick"
    @keydown.space.prevent="handlePeerVideoClick"
    autoplay
    muted
    playsinline
    @playing="onPlaying"
    @click="handlePeerVideoClick"
    @dblclick="peerTakesMainStage && (peerFill = !peerFill)"
  />

  <!-- Local phone camera floating PiP in top-right corner with quick flip button -->
  <div
    v-show="localStream && !controlsHidden"
    class="absolute top-20 right-4 z-20 w-24 sm:w-32 aspect-[3/4] rounded-2xl overflow-hidden border border-white/25 bg-neutral-900 shadow-xl"
  >
    <video
      ref="localVideo"
      data-testid="local-phone-video"
      class="w-full h-full object-cover"
      :class="localFacing === 'user' ? '-scale-x-100' : ''"
      autoplay
      muted
      playsinline
    />
    <button
      type="button"
      aria-label="翻转手机摄像头"
      :disabled="flipping || !flipReady"
      class="absolute bottom-1.5 right-1.5 w-7 h-7 rounded-full bg-black/60 text-white backdrop-blur-md flex items-center justify-center active:scale-90 transition disabled:opacity-50"
      @click.stop="flipLocalCamera()"
    >
      <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path stroke-linecap="round" stroke-linejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182" />
      </svg>
    </button>
  </div>

  <!-- Compact frosted controls perched cleanly above the main bottom glass dock -->
  <div
    v-show="!controlsHidden"
    class="absolute bottom-[118px] inset-x-4 safe-bottom z-[25] flex flex-col items-center gap-1.5 pointer-events-none"
  >
    <div v-if="shareStatus || status" class="flex flex-wrap items-center justify-center gap-1.5">
      <span
        v-if="shareStatus"
        data-testid="phone-video-status"
        role="status"
        class="rounded-full bg-black/70 border border-white/10 px-3 py-1 text-[11px] text-neutral-100 backdrop-blur-md"
      >
        {{ shareStatus }}
      </span>
      <span
        v-if="status"
        role="status"
        class="rounded-full bg-black/70 border border-white/10 px-3 py-1 text-[11px] text-neutral-100 backdrop-blur-md"
      >
        {{ status }}
      </span>
    </div>

    <div class="pointer-events-auto flex flex-wrap items-center justify-center gap-2">
      <button
        v-if="store.activeCall?.mode === 'voice'"
        type="button"
        data-testid="phone-video-toggle"
        :disabled="!sharing && (store.phoneCameraBusy || store.cameraEnabled)"
        class="flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-xs font-medium backdrop-blur-md shadow-sm transition active:scale-95 disabled:opacity-45"
        :class="
          sharing
            ? 'border-emerald-400/50 bg-emerald-500 text-neutral-950'
            : 'border-white/25 bg-white text-neutral-950'
        "
        @click="toggleVideo"
      >
        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="2.5" y="6" width="13.5" height="12" rx="2.5" />
          <path d="m16 10 5-3v10l-5-3" />
        </svg>
        <span>{{ sharing ? "关闭视频" : "开启视频" }}</span>
      </button>

      <button
        type="button"
        data-testid="peer-phone-camera-toggle"
        class="flex items-center gap-1.5 rounded-full border border-white/20 bg-black/65 px-3.5 py-2 text-xs font-medium text-white backdrop-blur-md shadow-sm transition active:scale-95"
        @click="toggleReader"
      >
        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M2.036 12.322a1 1 0 0 1 0-.644C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178a1 1 0 0 1 0 .644C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.964-7.178Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
        <span>{{ opened ? (playing ? "关闭对方画面" : "取消连接") : "只看对方" }}</span>
      </button>

      <button
        v-if="peerTakesMainStage"
        type="button"
        class="rounded-full border border-white/20 bg-black/65 px-3 py-2 text-xs font-medium text-white/90 backdrop-blur-md transition active:scale-95"
        @click="peerFill = !peerFill"
      >
        {{ peerFill ? "原始比例" : "铺满屏幕" }}
      </button>
    </div>
  </div>
</template>
