<template>
  <UCard>
    <template #header>
      <div class="flex items-center gap-2">
        <UIcon name="i-lucide-file-up" class="text-gray-500" />
        <span class="font-semibold">数据导入</span>
      </div>
    </template>

    <div class="flex flex-wrap items-center justify-between gap-4">
      <div class="min-w-0 flex-1 basis-64 space-y-1">
        <p class="text-sm text-gray-600 dark:text-gray-300">
          从 TXT 或 JSON 文件补齐抽卡记录。按文件中的游戏 UID 和服务器匹配已添加的账号。
        </p>
        <p class="text-xs text-muted">
          {{ blocked ? '请等待同步、恢复或导出完成后再导入。' : '先预览再确认，已有记录会保留。' }}
        </p>
      </div>
      <input ref="picker" class="hidden" type="file" accept=".txt,.json" @change="onFileSelected" />
      <UButton icon="i-lucide-folder-open" :disabled="blocked || isOpen" @click="picker?.click()">
        选择文件
      </UButton>
    </div>

    <UModal
      v-model:open="isOpen"
      title="导入抽卡记录"
      :description="fileName"
      :ui="{ description: 'break-all' }"
      :dismissible="!busy"
      :close="!busy"
      @after:leave="clearPreview"
    >
      <template #body>
        <p v-if="reading" class="flex items-center gap-2 text-sm text-muted" role="status">
          <UIcon name="i-lucide-loader-circle" class="animate-spin" />
          正在匹配账号并核对记录…
        </p>
        <UAlert v-else-if="error" color="error" icon="i-lucide-circle-alert" title="无法导入" :description="error" />
        <div v-else-if="preview" class="space-y-4 text-sm">
          <div class="space-y-1">
            <p class="text-xs text-muted">导入到</p>
            <p class="break-all font-semibold">{{ preview.accountLabel }}</p>
            <p class="text-muted">{{ preview.serverLabel }} · 游戏 UID {{ preview.roleId }}</p>
          </div>
          <table class="w-full text-right tabular-nums" aria-label="导入记录预览">
            <thead class="text-muted">
              <tr>
                <th scope="col" class="py-2 text-left font-normal">类型</th>
                <th scope="col" class="font-normal">将新增</th>
                <th scope="col" class="font-normal">跳过重复</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.label" class="border-t border-default">
                <th scope="row" class="py-2 text-left font-medium">{{ row.label }}</th>
                <td>{{ row.added }}</td>
                <td class="text-muted">{{ row.duplicates }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="!added" class="text-muted">所有记录均已存在，无需导入。</p>
          <p v-else-if="blocked" class="text-muted">正在同步数据，请稍后再确认。</p>
          <template v-else>
            <p v-if="currentUser !== preview.accountKey" class="text-warning">
              匹配到的账号与当前账号不同。请核对游戏 UID，确认后只会更新上方账号。
            </p>
            <p class="text-xs text-muted">写入前会将已有的记录文件备份为同目录下的 .json.bak 文件。</p>
          </template>
        </div>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton color="neutral" variant="ghost" :disabled="busy" @click="isOpen = false">
            {{ added ? '取消' : '关闭' }}
          </UButton>
          <UButton v-if="added" :disabled="busy || blocked" :loading="writing" @click="confirmImport">
            确认导入 {{ added }} 条
          </UButton>
        </div>
      </template>
    </UModal>
  </UCard>
</template>

<script setup lang="ts">
import { useRecordImport, type ImportPreview } from "~/composables/useRecordImport";

const props = defineProps<{ disabled?: boolean }>();
const toast = useToast();
const { currentUser } = useUserStore();
const { isSyncing, loadCharData, loadWeaponData } = useGachaSync();
const { isSyncing: metadataSyncing } = useMetadata();
const { previewImport, applyImport } = useRecordImport();
const picker = ref<HTMLInputElement | null>(null);
const isOpen = ref(false);
const fileName = ref("");
const error = ref("");
const preview = shallowRef<ImportPreview | null>(null);
const reading = ref(false);
const writing = ref(false);
const busy = computed(() => reading.value || writing.value);
const blocked = computed(() => props.disabled || isSyncing.value || metadataSyncing.value);
const rows = computed(() => preview.value ? [
  { label: "干员", ...preview.value.character },
  { label: "武器", ...preview.value.weapon },
] : []);
const added = computed(() => rows.value.reduce((sum, row) => sum + row.added, 0));

const clearPreview = () => {
  if (!isOpen.value) preview.value = null;
};

const onFileSelected = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || blocked.value || isOpen.value) return;

  fileName.value = file.name;
  error.value = "";
  preview.value = null;
  reading.value = true;
  isOpen.value = true;
  try {
    preview.value = await previewImport(file);
  } catch (err) {
    error.value = err instanceof Error ? err.message : "请检查文件格式后重试。";
  } finally {
    reading.value = false;
  }
};

const confirmImport = async () => {
  const target = preview.value;
  if (!target || !added.value || busy.value || blocked.value) return;

  writing.value = true;
  try {
    await applyImport(target);
    const isCurrent = currentUser.value === target.accountKey;
    if (isCurrent) {
      await Promise.all([loadCharData(target.accountKey), loadWeaponData(target.accountKey)]);
    }
    isOpen.value = false;
    toast.add({
      title: `已为 ${target.accountLabel} 新增 ${added.value} 条记录`,
      description: `跳过 ${target.character.duplicates + target.weapon.duplicates} 条重复记录。${isCurrent ? "" : "切换到该账号即可查看统计。"}`,
      color: "success",
    });
  } catch (err) {
    preview.value = null;
    error.value = err instanceof Error ? err.message : "请重新选择文件并核对记录。";
  } finally {
    writing.value = false;
  }
};
</script>
