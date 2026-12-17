<script setup lang="ts">
import { ref } from "vue";
import { useAppStore } from "../stores/app";

const store = useAppStore();

const inviteCode = ref("");
const displayName = ref("");
const localError = ref<string | null>(null);

async function submitPair() {
  localError.value = null;
  const code = inviteCode.value.trim().toUpperCase();
  const name = displayName.value.trim() || "我的手机";
  if (!code) {
    localError.value = "请输入管理员生成的一次性邀请码";
    return;
  }
  try {
    await store.pairDevice(code, name);
  } catch (err) {
    localError.value = err instanceof Error ? err.message : "配对失败，请确认邀请码是否有效";
  }
}
</script>

<template>
  <div class="min-h-full flex flex-col justify-between px-6 py-8 safe-top safe-bottom max-w-md mx-auto">
    <div class="flex justify-end">
      <button
        type="button"
        aria-label="切换深浅色主题"
        class="px-3.5 py-1.5 rounded-full text-xs font-medium pf-muted-surface transition active:scale-95"
        style="color: var(--pf-muted)"
        @click="store.toggleTheme()"
      >
        {{ store.theme === "dark" ? "☀ 浅色模式" : "☾ 深色模式" }}
      </button>
    </div>

    <div class="my-auto py-6">
      <div class="w-14 h-14 rounded-2xl flex items-center justify-center mb-6 shadow-md" style="background: var(--pf-accent); color: #fff">
        <svg class="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1v-9.5Z" />
        </svg>
      </div>

      <h1 class="text-2xl font-semibold tracking-tight mb-2">PocketFamily</h1>
      <p class="text-sm leading-relaxed mb-7" style="color: var(--pf-muted)">
        家庭专属实时音视频与外置高清镜头空间。输入一次性配对码，即可安全连接当前设备。
      </p>

      <form class="pf-card rounded-3xl p-5 space-y-4 shadow-sm" @submit.prevent="submitPair">
        <div>
          <label for="pf-invite-code" class="block text-xs font-medium mb-1.5" style="color: var(--pf-muted)">
            家庭邀请码
          </label>
          <input
            id="pf-invite-code"
            v-model="inviteCode"
            type="text"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            placeholder="例如 A3B9-K2M7"
            class="w-full h-12 px-4 rounded-2xl text-base font-mono tracking-widest uppercase pf-muted-surface transition"
            style="color: var(--pf-text)"
          />
        </div>

        <div>
          <label for="pf-device-name" class="block text-xs font-medium mb-1.5" style="color: var(--pf-muted)">
            设备名称（可选）
          </label>
          <input
            id="pf-device-name"
            v-model="displayName"
            type="text"
            autocomplete="off"
            placeholder="例如 客厅平板 / 随身手机"
            class="w-full h-12 px-4 rounded-2xl text-base pf-muted-surface transition"
            style="color: var(--pf-text)"
          />
        </div>

        <p
          v-if="localError || store.authError"
          role="alert"
          class="text-xs px-3.5 py-2.5 rounded-xl leading-relaxed"
          style="background: rgba(220, 38, 38, 0.1); color: var(--pf-danger)"
        >
          {{ localError || store.authError }}
        </p>

        <button
          type="submit"
          :disabled="store.pairingBusy"
          class="w-full h-12 rounded-2xl font-medium text-base transition active:scale-[0.98] disabled:opacity-60 pf-btn-accent shadow-sm"
        >
          {{ store.pairingBusy ? "正在验证..." : "配对并进入家庭空间" }}
        </button>
      </form>
    </div>

    <p class="text-center text-xs" style="color: var(--pf-muted)">
      仅限家庭受邀设备访问 · 无需安装第三方通信服务
    </p>
  </div>
</template>
