import { invoke } from "@tauri-apps/api/core";
import {
  matchImportUser,
  mergeImportedRecords,
  parseRecordFile,
  type ImportContext,
} from "~/utils/recordImport";

type MergeResult = ReturnType<typeof mergeImportedRecords>;
export type ImportPreview = MergeResult["counts"] & {
  accountKey: string;
  accountLabel: string;
  serverLabel: string;
  roleId: string;
};

async function invokeImport<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw new Error(String(error));
  }
}

export const useRecordImport = () => {
  const { userList, getUserKey } = useUserStore();
  const { isSyncing } = useGachaSync();
  const { isBatchSyncing, isAccountSyncing, isRestoringWebDav } = useWebDav();
  const importing = useState("gacha-importing", () => false);
  const plans = new WeakMap<ImportPreview, {
    file: ReturnType<typeof parseRecordFile>;
    revision: string;
    result: MergeResult;
  }>();

  function checkAvailable(key: string) {
    if (importing.value || isSyncing.value || isRestoringWebDav.value ||
        isBatchSyncing.value || isAccountSyncing(key)) {
      throw new Error("正在同步或写入记录，请稍后重新导入。");
    }
  }

  async function previewImport(input: File): Promise<ImportPreview> {
    if (!/\.(json|txt)$/i.test(input.name) || !input.size || input.size > 32 * 1024 * 1024) {
      throw new Error("请选择非空且不超过 32 MB 的 TXT 或 JSON 文件。");
    }
    const file = parseRecordFile(await input.text());
    const user = matchImportUser(file, userList.value);
    const accountKey = getUserKey(user);
    checkAvailable(accountKey);
    const context = await invokeImport<ImportContext & { revision: string }>(
      "read_import_context", { uid: accountKey },
    );
    const result = mergeImportedRecords(file, context);
    const region = file.provider === "gryphline" ? "国际服" : "国服";
    const preview = {
      accountKey,
      accountLabel: user.roleId?.nickName || file.roleId,
      serverLabel: `${region} · ${user.roleId?.serverName || file.serverId}`,
      roleId: file.roleId,
      ...result.counts,
    };
    plans.set(preview, { file, revision: context.revision, result });
    return preview;
  }

  async function applyImport(preview: ImportPreview) {
    const plan = plans.get(preview);
    if (!plan) throw new Error("预览已失效，请重新选择文件。");
    plans.delete(preview);
    const uid = getUserKey(matchImportUser(plan.file, userList.value));
    if (uid !== preview.accountKey) throw new Error("目标账号已变化，请重新选择文件。");
    checkAvailable(uid);
    const { character, weapon, counts } = plan.result;
    if (!counts.character.added && !counts.weapon.added) return;
    importing.value = true;
    try {
      await invokeImport("apply_record_import", { uid, revision: plan.revision, character, weapon });
    } finally {
      importing.value = false;
    }
  }
  return { previewImport, applyImport };
};
