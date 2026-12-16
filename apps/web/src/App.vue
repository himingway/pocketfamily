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
    <CallScreen v-if="store.isInActiveCall" />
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
