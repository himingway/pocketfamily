<script setup lang="ts">
import { computed } from "vue";
import { useAppStore } from "../stores/app";

const store = useAppStore();

const peerName = computed(() => (store.peerRole === "dad" ? "父亲" : "家里"));

const modeTitle = computed(() => {
  const mode = store.activeCall?.mode;
  if (mode === "external") return "邀请你一起看 Pocket 4";
  if (mode === "video") return "视频通话";
  return "语音通话";
});
</script>

<template>
  <div
    v-if="store.isIncomingRinging || store.isOutgoingRinging"
    data-testid="call-ringing-overlay"
    class="fixed inset-0 z-40 flex flex-col items-center justify-between px-6 py-12 safe-top safe-bottom backdrop-blur-xl"
    style="background: rgba(18, 17, 16, 0.92); color: #fff"
  >
    <div class="text-center mt-10">
      <div
        class="w-24 h-24 rounded-full mx-auto mb-6 flex items-center justify-center text-3xl font-semibold shadow-lg animate-pulse"
        style="background: var(--pf-accent)"
      >
        {{ peerName.slice(0, 1) }}
      </div>
      <h2 class="text-2xl font-semibold">{{ peerName }}</h2>
      <p class="text-sm text-neutral-300 mt-2">
        {{ store.isIncomingRinging ? `正在发来${modeTitle}...` : `正在呼叫 · ${modeTitle}...` }}
      </p>
    </div>

    <div class="w-full max-w-xs flex items-center justify-around mb-8">
      <template v-if="store.isIncomingRinging">
        <button
          type="button"
          data-testid="reject-call-btn"
          class="flex flex-col items-center gap-2"
          @click="store.rejectCall()"
        >
          <span class="w-16 h-16 rounded-full bg-red-600 flex items-center justify-center text-white text-xl shadow-lg active:scale-95 transition">
            ✕
          </span>
          <span class="text-xs text-neutral-300">稍后</span>
        </button>

        <button
          type="button"
          data-testid="accept-call-btn"
          class="flex flex-col items-center gap-2"
          @click="store.acceptCall()"
        >
          <span class="w-16 h-16 rounded-full bg-emerald-500 flex items-center justify-center text-white text-xl shadow-lg active:scale-95 transition">
            ✓
          </span>
          <span class="text-xs text-neutral-300">接听</span>
        </button>
      </template>

      <template v-else>
        <button
          type="button"
          data-testid="cancel-call-btn"
          class="flex flex-col items-center gap-2"
          @click="store.cancelCall()"
        >
          <span class="w-16 h-16 rounded-full bg-red-600 flex items-center justify-center text-white text-xl shadow-lg active:scale-95 transition">
            ✕
          </span>
          <span class="text-xs text-neutral-300">取消呼叫</span>
        </button>
      </template>
    </div>
  </div>
</template>
