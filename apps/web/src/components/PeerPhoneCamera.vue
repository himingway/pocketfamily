<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { WhepReader } from "@pocketfamily/rtc-core";
import { useAppStore } from "../stores/app";

const store = useAppStore();
const video = ref<HTMLVideoElement | null>(null);
const opened = ref(false);
const playing = ref(false);
const status = ref("");
let reader: WhepReader | null = null;
let timeout: ReturnType<typeof setTimeout> | null = null;

function clearTimeoutOnce() {
  if (timeout !== null) clearTimeout(timeout);
  timeout = null;
}

function close() {
  const previous = reader;
  reader = null;
  clearTimeoutOnce();
  opened.value = false;
  playing.value = false;
  if (video.value) {
    video.value.pause();
    video.value.srcObject = null;
  }
  previous?.close();
}

function toggle() {
  if (opened.value) { close(); status.value = ""; return; }
  if (document.visibilityState === "hidden" || store.networkAdaptationLevel !== "normal") {
    status.value = "先保留语音，网络恢复后再试。";
    return;
  }
  let current: WhepReader | null = null;
  const fail = () => {
    if (!current || reader !== current) return;
    close();
    status.value = "暂时看不到对方手机。请确认对方已开启摄像头再试。";
  };
  current = store.createPeerPhoneCameraReader((stream) => {
    if (reader !== current || !video.value || !stream.getVideoTracks().length) return;
    video.value.srcObject = stream;
    void video.value.play().catch(() => {});
  }, fail);
  if (!current) return;
  reader = current;
  status.value = "";
  opened.value = true;
  timeout = setTimeout(fail, 20000);
  reader.start();
}

function onPlaying() {
  if (!reader) return;
  clearTimeoutOnce();
  playing.value = true;
}

function onVisibility() {
  if (document.visibilityState === "hidden") {
    close();
    status.value = "";
  }
}

watch([() => store.activeCall?.id, () => store.currentDeviceId, () => store.peerRole], () => {
  close();
  status.value = "";
}, { flush: "sync" });
watch(() => store.networkAdaptationLevel, (level) => {
  if (level === "normal" || !reader) return;
  close();
  status.value = "网络较弱，已停止看对方手机，保留语音。";
}, { flush: "sync" });
onMounted(() => document.addEventListener("visibilitychange", onVisibility));
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", onVisibility);
  close();
});
</script>

<template>
  <div class="relative mx-auto mb-2 flex max-w-md flex-wrap items-center gap-2">
    <video
      v-show="opened"
      ref="video"
      data-testid="peer-phone-video"
      class="pointer-events-none absolute bottom-full left-0 mb-2 max-h-48 w-40 rounded-xl border border-white/25 bg-black object-contain"
      autoplay
      muted
      playsinline
      @playing="onPlaying"
    />
    <button
      type="button"
      data-testid="peer-phone-camera-toggle"
      class="rounded-xl border border-white/25 bg-black/70 px-3 py-2 text-xs"
      @click="toggle"
    >{{ opened ? (playing ? "关闭对方画面" : "取消连接") : "看对方手机" }}</button>
    <span v-if="status" role="status" class="rounded bg-black/70 px-2 py-1 text-xs">{{ status }}</span>
  </div>
</template>
