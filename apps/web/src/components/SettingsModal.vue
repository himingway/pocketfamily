<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch } from "vue";
import { useAppStore } from "../stores/app";

const store = useAppStore();

function handleKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && store.settingsOpen) {
    store.settingsOpen = false;
  }
}

onMounted(() => {
  window.addEventListener("keydown", handleKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleKeydown);
});

watch(
  () => store.settingsOpen,
  (open) => {
    if (open) {
      void store.refreshDevices();
      void store.refreshPushStatus();
    }
  },
);

function openDiagnostics() {
  store.settingsOpen = false;
  store.diagnosticsOpen = true;
}
</script>

<template>
  <div
    v-if="store.settingsOpen"
    class="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
    @click.self="store.settingsOpen = false"
  >
    <div
      data-testid="settings-modal"
      class="w-full max-w-md rounded-t-3xl sm:rounded-3xl p-5 safe-bottom max-h-[85vh] overflow-y-auto pf-card shadow-2xl"
    >
      <div class="flex items-center justify-between mb-5">
        <h2 class="text-lg font-semibold">家庭设置</h2>
        <button
          type="button"
          aria-label="关闭设置"
          class="w-9 h-9 rounded-full pf-muted-surface flex items-center justify-center text-sm transition active:scale-95"
          @click="store.settingsOpen = false"
        >
          ✕
        </button>
      </div>

      <!-- Push Notifications (Honest PWA Capability Disclosure) -->
      <section class="pf-muted-surface rounded-2xl p-4 mb-4">
        <div class="flex items-center justify-between gap-3">
          <div>
            <p class="text-sm font-semibold">来电与开播提醒 (Web Push)</p>
            <p class="text-xs mt-1 leading-relaxed" style="color: var(--pf-muted)">
              Pocket 4 开播或家人呼叫时推送系统通知。
            </p>
          </div>
          <button
            v-if="store.pushSupport.supported && store.pushServerEnabled && !store.pushSubscribed"
            type="button"
            :disabled="store.pushBusy"
            class="shrink-0 px-3.5 py-2 rounded-xl text-xs font-medium pf-btn-accent disabled:opacity-60"
            @click="store.enableWebPush()"
          >
            {{ store.pushBusy ? "开启中..." : "开启提醒" }}
          </button>
          <span
            v-else-if="store.pushSubscribed"
            class="shrink-0 px-3 py-1 rounded-full text-xs font-medium"
            style="background: rgba(16, 185, 129, 0.15); color: var(--pf-ok)"
          >
            已开启
          </span>
        </div>

        <p
          v-if="store.pushSupport.reason"
          class="text-xs mt-2.5 leading-relaxed"
          style="color: var(--pf-warn)"
        >
          {{ store.pushSupport.reason }}
        </p>
        <p
          v-else-if="!store.pushServerEnabled"
          class="text-xs mt-2.5 leading-relaxed"
          style="color: var(--pf-muted)"
        >
          服务端尚未配置 VAPID 密钥，目前使用应用内实时提醒。
        </p>
        <p class="text-[11px] mt-2 leading-relaxed" style="color: var(--pf-muted)">
          说明：受 iOS / 浏览器限制，Web 应用不支持系统原生锁屏全屏响铃（无 CallKit），需点击通知进入页面接听。
        </p>
      </section>

      <!-- Paired Devices & Revocation -->
      <section class="pf-muted-surface rounded-2xl p-4 mb-4">
        <div class="flex items-center justify-between mb-3">
          <p class="text-sm font-semibold">已配对家庭设备</p>
          <span class="text-xs" style="color: var(--pf-muted)">{{ store.devices.length }} 台</span>
        </div>

        <ul class="space-y-2.5">
          <li
            v-for="item in store.devices"
            :key="item.id"
            class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl pf-card"
          >
            <div class="min-w-0">
              <p class="text-sm font-medium truncate">
                {{ item.displayName }}
                <span
                  v-if="item.id === store.currentDeviceId"
                  class="text-[10px] px-1.5 py-0.5 rounded-full ml-1"
                  style="background: rgba(217, 107, 67, 0.14); color: var(--pf-accent)"
                >
                  当前设备
                </span>
              </p>
              <p class="text-xs" style="color: var(--pf-muted)">
                {{ item.role === "dad" ? "父亲端" : "家人端" }}
                <template v-if="item.revokedAt"> · 已撤销</template>
              </p>
            </div>
            <button
              v-if="!item.revokedAt"
              type="button"
              :data-testid="`revoke-device-${item.id}`"
              class="shrink-0 px-3 py-1.5 rounded-xl text-xs font-medium"
              style="background: rgba(220, 38, 38, 0.12); color: var(--pf-danger)"
              @click="store.revokeDevice(item.id)"
            >
              撤销
            </button>
          </li>
        </ul>
      </section>

      <!-- Hidden Technical Diagnostics Entry -->
      <div class="space-y-2.5">
        <button
          type="button"
          data-testid="open-diagnostics-btn"
          class="w-full h-11 rounded-2xl text-sm font-medium pf-muted-surface flex items-center justify-between px-4"
          @click="openDiagnostics"
        >
          <span>连接诊断与健康报告</span>
          <span class="text-xs" style="color: var(--pf-muted)">查看 →</span>
        </button>

        <button
          type="button"
          data-testid="logout-btn"
          class="w-full h-11 rounded-2xl text-sm font-medium"
          style="background: rgba(220, 38, 38, 0.1); color: var(--pf-danger)"
          @click="store.logout()"
        >
          退出当前设备
        </button>
      </div>
    </div>
  </div>
</template>
