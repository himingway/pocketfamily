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
    <section
      v-else-if="store.isInActiveCall"
      data-testid="restore-call-overlay"
      class="fixed inset-0 z-30 flex flex-col items-center justify-center bg-neutral-950/95 px-6 text-center text-white backdrop-blur-xl safe-top safe-bottom"
    >
      <div class="w-full max-w-sm rounded-3xl border border-white/10 bg-white/5 p-6 shadow-2xl">
        <div
          class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl text-white shadow-lg"
          style="background: var(--pf-accent)"
        >
          <svg class="h-7 w-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z" />
          </svg>
        </div>
        <h2 class="text-lg font-semibold">还有一通未结束的通话</h2>
        <p class="mt-2 text-sm leading-relaxed text-neutral-300">
          此页面尚未开启麦克风和摄像头。你可以选择恢复语音或直接结束通话。
        </p>
        <div class="mt-6 grid grid-cols-2 gap-3">
          <button
            type="button"
            data-testid="discard-call-btn"
            class="h-11 rounded-2xl bg-red-600 px-4 text-sm font-medium text-white shadow-sm transition active:scale-[0.98]"
            @click="store.hangupCall()"
          >
            挂断
          </button>
          <button
            type="button"
            data-testid="resume-call-btn"
            class="h-11 rounded-2xl bg-emerald-500 px-4 text-sm font-medium text-neutral-950 shadow-sm transition active:scale-[0.98]"
            @click="store.resumeCallMedia()"
          >
            恢复语音
          </button>
        </div>
      </div>
    </section>
    <SettingsModal />
    <DiagnosticsDrawer />

    <!-- Subtle Floating Toast -->
    <Transition name="pf-toast">
      <div
        v-if="store.toastMessage"
        role="status"
        class="fixed top-4 left-1/2 -translate-x-1/2 z-[60] px-4 py-2 rounded-full text-xs font-medium bg-neutral-900/92 text-white shadow-xl border border-white/10 backdrop-blur-md max-w-[90vw] text-center"
      >
        {{ store.toastMessage }}
      </div>
    </Transition>
  </div>
</template>
