<script setup lang="ts">
import { onMounted } from "vue";
import CallOverlay from "./components/CallOverlay.vue";
import CallScreen from "./components/CallScreen.vue";
import DiagnosticsDrawer from "./components/DiagnosticsDrawer.vue";
import HomeView from "./components/HomeView.vue";
import PairingView from "./components/PairingView.vue";
import SettingsModal from "./components/SettingsModal.vue";
import { useAppStore } from "./stores/app";

const store = useAppStore();

onMounted(() => {
  void store.init();
});
</script>

<template>
  <div class="h-full w-full relative">
    <PairingView v-if="!store.isPaired" />
    <HomeView v-else />

    <CallOverlay />
    <CallScreen v-if="store.hasActiveMediaConsent" />
    <section v-else-if="store.isInActiveCall" data-testid="restore-call-overlay"
      class="fixed inset-0 z-30 grid place-content-center gap-5 bg-neutral-950 px-8 text-center text-white">
      <div>
        <h2 class="text-xl font-semibold">还有一通未结束的通话</h2>
        <p class="mt-2 text-sm text-neutral-300">此页面尚未开启麦克风和摄像头。</p>
      </div>
      <div class="flex justify-center gap-3">
        <button type="button" data-testid="resume-call-btn" class="rounded-full bg-emerald-600 px-4 py-2"
          @click="store.resumeCallMedia()">恢复语音</button>
        <button type="button" data-testid="discard-call-btn" class="rounded-full bg-red-600 px-4 py-2"
          @click="store.hangupCall()">挂断</button>
      </div>
    </section>
    <SettingsModal />
    <DiagnosticsDrawer />

    <!-- Subtle Floating Toast -->
    <div
      v-if="store.toastMessage"
      role="status"
      class="fixed top-4 left-1/2 -translate-x-1/2 z-[60] px-4 py-2 rounded-full text-xs font-medium bg-neutral-900/90 text-white shadow-lg backdrop-blur-md max-w-[90vw] text-center"
    >
      {{ store.toastMessage }}
    </div>
  </div>
</template>
