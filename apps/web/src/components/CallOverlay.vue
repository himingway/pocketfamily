<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useAppStore } from "../stores/app";

const store = useAppStore();
const actionBusy = ref(false);

const peerName = computed(() => (store.peerRole === "dad" ? "父亲" : "家里"));

const modeTitle = computed(() => {
  const mode = store.activeCall?.mode;
  if (mode === "external") return "邀请你一起看 Pocket 4";
  if (mode === "video") return "视频通话";
  return "语音通话";
});

watch(
  () => [store.isIncomingRinging, store.isOutgoingRinging, store.activeCall?.id],
  () => {
    actionBusy.value = false;
  },
);

async function runAction(fn: () => Promise<void> | void) {
  if (actionBusy.value) return;
  actionBusy.value = true;
  try {
    await fn();
  } finally {
    actionBusy.value = false;
  }
}
</script>

<template>
  <div
    v-if="store.isIncomingRinging || store.isOutgoingRinging"
    data-testid="call-ringing-overlay"
    class="fixed inset-0 z-40 flex flex-col items-center justify-between px-6 py-12 safe-top safe-bottom backdrop-blur-xl"
    style="background: rgba(18, 17, 16, 0.94); color: #fff"
  >
    <div class="text-center mt-10">
      <div class="relative mx-auto mb-7 w-24 h-24 flex items-center justify-center">
        <span
          class="pf-ring-wave absolute inset-0 rounded-full"
          style="background: var(--pf-accent)"
        />
        <div
          class="relative w-24 h-24 rounded-full flex items-center justify-center text-3xl font-semibold shadow-2xl"
          style="background: var(--pf-accent)"
        >
          {{ peerName.slice(0, 1) }}
        </div>
      </div>

      <span class="inline-block px-3 py-1 rounded-full text-xs font-medium bg-white/10 text-neutral-200 mb-3">
        {{ modeTitle }}
      </span>
      <h2 class="text-2xl font-semibold tracking-tight">{{ peerName }}</h2>
      <p class="text-sm text-neutral-300 mt-2">
        {{ store.isIncomingRinging ? `正在发来${modeTitle}...` : `正在呼叫 · ${modeTitle}...` }}
      </p>
    </div>

    <div class="w-full max-w-xs flex items-center justify-around mb-8">
      <template v-if="store.isIncomingRinging">
        <button
          type="button"
          data-testid="reject-call-btn"
          :disabled="actionBusy"
          class="flex flex-col items-center gap-2.5 active:scale-95 transition disabled:opacity-60"
          @click="runAction(() => store.rejectCall())"
        >
          <span class="w-16 h-16 rounded-full bg-red-600 flex items-center justify-center text-white shadow-xl">
            <svg class="w-7 h-7 rotate-[135deg]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z" />
            </svg>
          </span>
          <span class="text-xs font-medium text-neutral-300">稍后</span>
        </button>

        <button
          type="button"
          data-testid="accept-call-btn"
          :disabled="actionBusy"
          class="flex flex-col items-center gap-2.5 active:scale-95 transition disabled:opacity-60"
          @click="runAction(() => store.acceptCall())"
        >
          <span class="w-16 h-16 rounded-full bg-emerald-500 flex items-center justify-center text-white shadow-xl">
            <svg class="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z" />
            </svg>
          </span>
          <span class="text-xs font-medium text-neutral-300">接听</span>
        </button>
      </template>

      <template v-else>
        <button
          type="button"
          data-testid="cancel-call-btn"
          :disabled="actionBusy"
          class="flex flex-col items-center gap-2.5 active:scale-95 transition disabled:opacity-60"
          @click="runAction(() => store.cancelCall())"
        >
          <span class="w-16 h-16 rounded-full bg-red-600 flex items-center justify-center text-white shadow-xl">
            <svg class="w-7 h-7 rotate-[135deg]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z" />
            </svg>
          </span>
          <span class="text-xs font-medium text-neutral-300">取消呼叫</span>
        </button>
      </template>
    </div>
  </div>
</template>
