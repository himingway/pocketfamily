<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { WhepReader } from "@pocketfamily/rtc-core";
import type { PhoneCameraError, PhoneCameraPublisher } from "../services/phone-camera";
import { useAppStore } from "../stores/app";

const store = useAppStore();
const video = ref<HTMLVideoElement | null>(null);
const localVideo = ref<HTMLVideoElement | null>(null);
const localStream = shallowRef<MediaStream | null>(null);
const opened = ref(false);
const playing = ref(false);
const sharing = ref(false);
const status = ref("");
const shareStatus = ref("");
let reader: WhepReader | null = null;
let publisher: PhoneCameraPublisher | null = null;
let timeout: ReturnType<typeof setTimeout> | null = null;
let frameWatch: ReturnType<typeof setInterval> | null = null;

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
    stream: (stream) => { if (publisher === source) localStream.value = stream; },
    connected: () => { if (publisher === source) shareStatus.value = "正在发送本机画面"; },
    error: (reason) => { if (publisher === source) fail(reason); },
  });
  if (!source) {
    shareStatus.value = "关闭网页镜头或等摄像头操作完成后再试。";
    return;
  }
  publisher = source;
  sharing.value = true;
  shareStatus.value = "正在连接本机摄像头…";
  startReading();
  source.start();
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
  <div class="relative mx-auto mb-2 flex max-w-md flex-wrap items-center gap-2">
    <video
      v-show="opened"
      ref="video"
      data-testid="peer-phone-video"
      class="pointer-events-none absolute bottom-full left-0 mb-2 max-h-56 w-48 rounded-xl border border-white/25 bg-black object-contain"
      autoplay
      muted
      playsinline
      @playing="onPlaying"
    />
    <video
      v-show="localStream"
      ref="localVideo"
      data-testid="local-phone-video"
      class="pointer-events-none absolute bottom-full right-0 mb-2 max-h-24 w-24 -scale-x-100 rounded-xl border border-white/25 bg-black object-contain"
      autoplay
      muted
      playsinline
    />
    <button
      v-if="store.activeCall?.mode === 'voice'"
      type="button"
      data-testid="phone-video-toggle"
      :disabled="!sharing && (store.phoneCameraBusy || store.cameraEnabled)"
      class="rounded-xl border border-white/25 bg-white px-3 py-2 text-xs font-semibold text-neutral-950 disabled:opacity-45"
      @click="toggleVideo"
    >{{ sharing ? "关闭视频" : "开启视频" }}</button>
    <button
      type="button"
      data-testid="peer-phone-camera-toggle"
      class="rounded-xl border border-white/25 bg-black/70 px-3 py-2 text-xs"
      @click="toggleReader"
    >{{ opened ? (playing ? "关闭对方画面" : "取消连接") : "只看对方" }}</button>
    <span v-if="shareStatus" data-testid="phone-video-status" role="status" class="rounded bg-black/70 px-2 py-1 text-xs">{{ shareStatus }}</span>
    <span v-if="status" role="status" class="rounded bg-black/70 px-2 py-1 text-xs">{{ status }}</span>
  </div>
</template>
