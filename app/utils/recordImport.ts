import type { EndFieldCharInfo, EndFieldWeaponInfo, User } from "~/types/gacha";
import {
  BEGINNER_POOL_KEY, JOINT_POOL_KEY, RERUN_POOL_KEY, SPECIAL_POOL_KEY, STANDARD_POOL_KEY,
} from "./gachaCalc.ts";
import { compareSeqId } from "./seqId.ts";

type Row = Record<string, unknown>;
type Draw = EndFieldCharInfo | EndFieldWeaponInfo;
type Groups<T> = Record<string, T[]>;

interface Item {
  id: string;
  rarity: number;
  name: Record<string, string>;
}
interface Pool {
  id: string;
  poolType: string;
  poolName: Record<string, string>;
}
export interface ImportContext {
  character: Groups<EndFieldCharInfo>;
  weapon: Groups<EndFieldWeaponInfo>;
  metadata: {
    characters: Item[];
    weapons: Item[];
    character_pools: Pool[];
    weapon_pools: Pool[];
  };
}

const characterKeys = new Map([
  ["newbie", BEGINNER_POOL_KEY], ["normal", STANDARD_POOL_KEY],
  ["special", SPECIAL_POOL_KEY], ["extra", JOINT_POOL_KEY], ["rerun", RERUN_POOL_KEY],
]);
const weaponTypes = new Map([
  ["claym", "Claymores"], ["pistol", "Pistol"], ["sword", "Sword"],
  ["lance", "Lance"], ["funnel", "Wand"],
]);

function isRow(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function digits(value: unknown, label: string): string {
  const id = typeof value === "string" ? value.trim() : Number.isSafeInteger(value) ? String(value) : "";
  if (!/^\d+$/.test(id)) throw new Error(`${label} 缺失或无效`);
  return id;
}

function sequence(value: unknown) {
  const id = digits(value, "seqId").replace(/^0+/, "");
  if (!id) throw new Error("seqId 必须为正整数");
  return id;
}

function timestamp(value: unknown) {
  const ts = digits(value, "gachaTs");
  if (ts.length === 10) return ts + "000";
  if (ts.length !== 13) throw new Error("gachaTs 必须为秒或毫秒时间戳");
  return ts;
}

export function parseRecordFile(text: string) {
  let root: unknown;
  try {
    root = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("无法解析文件，请选择 UTF-8 编码的 JSON 或 TXT 抽卡记录。");
  }
  if (!isRow(root) || root.code !== 0 || !isRow(root.data)) {
    throw new Error("文件不是有效的抽卡记录导出结果。");
  }
  const { uid, server, serverId, list, total, hasMore } = root.data;
  if (!Array.isArray(list) || !list.length || !list.every(isRow)) {
    throw new Error("data.list 为空或记录格式错误。");
  }
  if (hasMore === true || (total !== undefined && Number(total) !== list.length)) {
    throw new Error("文件记录不完整，请重新导出完整记录。");
  }
  const provider = server === "international" || server === "gryphline" ? "gryphline"
    : server === "cn" || server === "china" || server === "hypergryph" ? "hypergryph" : null;
  if (!provider) throw new Error("无法识别 data.server，请核对导出的服务器。");
  return {
    roleId: digits(uid, "角色 UID"),
    serverId: digits(serverId, "服务器 ID"),
    provider,
    list,
  };
}

type RecordFile = ReturnType<typeof parseRecordFile>;

export function matchImportUser(file: RecordFile, users: User[]) {
  // 此格式的 uid 是游戏角色 ID，登录账号的 uid 可能完全不同。
  const matches = users.filter((user) =>
    user.source !== "log" && user.roleId?.roleId === file.roleId &&
    user.roleId.serverId === file.serverId && (user.provider || "hypergryph") === file.provider,
  );
  if (!matches.length) throw new Error("找不到角色 UID 和区服均相符的账号，请先添加对应账号。");
  if (matches.length > 1) throw new Error("有多个账号匹配此文件，请先核对本地账号。");
  return matches[0]!;
}

// 第三方导出的物品 ID 可能是自编号或空串，名称要通过本地多语言元数据还原。
function byName<T extends { id: string }>(items: T[], labels: (item: T) => Record<string, string>) {
  const index = new Map<string, T | null>();
  for (const item of items) {
    for (const name of Object.values(labels(item) || {})) {
      if (!name) continue;
      const key = name.trim();
      index.set(key, index.has(key) && index.get(key)?.id !== item.id ? null : item);
    }
  }
  return (value: unknown, label: string) => {
    const name = typeof value === "string" ? value.trim() : "";
    const item = index.get(name);
    if (!item?.id) {
      throw new Error(`无法唯一识别${label}「${name.slice(0, 60)}」，请核对文件或更新元数据。`);
    }
    return item;
  };
}

function indexGroups<T extends Draw>(groups: Groups<T>) {
  const index = new Map<string, T>();
  for (const rows of Object.values(groups)) {
    for (const row of rows) {
      const id = sequence(row.seqId);
      if (index.has(id)) throw new Error(`本地已有重复序号 ${id}，请先检查记录。`);
      index.set(id, row);
    }
  }
  return index;
}

function itemId(row: Draw) {
  return "charId" in row ? row.charId : row.weaponId;
}

function mergeGroup<T extends Draw>(original: Groups<T>) {
  const index = indexGroups(original);
  const groups = { ...original };
  const counts = { added: 0, duplicates: 0 };
  const touched = new Set<string>();

  function add(key: string, row: T) {
    const old = index.get(row.seqId);
    if (old) {
      // 导出文件可能舍去毫秒。不用时间或物品名去重，同一十连里可以多次抽到同一物品。
      if (old.poolId !== row.poolId || itemId(old) !== itemId(row) || old.rarity !== row.rarity ||
          timestamp(old.gachaTs).slice(0, 10) !== row.gachaTs.slice(0, 10) ||
          ("isFree" in old && "isFree" in row && old.isFree !== row.isFree) ||
          (old.poolVersion != null && row.poolVersion != null && old.poolVersion !== row.poolVersion)) {
        throw new Error(`序号 ${row.seqId} 与已有记录冲突，请核对区服、卡池和抽取结果。`);
      }
      counts.duplicates++;
      return;
    }
    if (!touched.has(key)) {
      groups[key] = [...(original[key] ?? [])];
      touched.add(key);
    }
    groups[key]!.push(row);
    index.set(row.seqId, row);
    counts.added++;
  }

  function finish() {
    for (const key of touched) {
      groups[key]!.sort((a, b) => compareSeqId(sequence(b.seqId), sequence(a.seqId)));
    }
    return groups;
  }
  return { add, finish, counts };
}

export function mergeImportedRecords(file: RecordFile, context: ImportContext) {
  const { metadata } = context;
  const character = mergeGroup(context.character);
  const weapon = mergeGroup(context.weapon);
  const findChar = byName(metadata.characters, (i) => i.name);
  const findWeapon = byName(metadata.weapons, (i) => i.name);
  const charPool = byName(metadata.character_pools, (i) => i.poolName);
  const weaponPool = byName(metadata.weapon_pools, (i) => i.poolName);

  file.list.forEach((row, i) => {
    try {
      const isChar = "charName" in row;
      if (isChar === ("weaponName" in row) || (row.kind != null && row.kind !== "draw")) {
        throw new Error("每条记录必须是一次干员寻访或武器申领。");
      }
      const name = isChar ? row.charName : row.weaponName;
      const item = isChar ? findChar(name, "干员") : findWeapon(name, "武器");
      const pool = (isChar ? charPool : weaponPool)(row.poolName, "卡池");
      if (row.rarity !== item.rarity || ![4, 5, 6].includes(item.rarity)) {
        throw new Error("记录星级与元数据不符。");
      }
      const id = isChar ? row.charId : row.weaponId;
      if ((typeof id === "string" && /^(chr|wpn)_/.test(id) && id !== item.id) ||
          (row.poolId != null && row.poolId !== pool.id)) {
        throw new Error("记录中的官方 ID 与名称不符。");
      }
      if (row.poolVersion != null &&
          (typeof row.poolVersion !== "number" || !Number.isSafeInteger(row.poolVersion) || row.poolVersion < 1)) {
        throw new Error("卡池版本无效。");
      }
      const nameText = item.name["zh-cn"] || String(name).trim();
      const common = {
        seqId: sequence(row.seqId), gachaTs: timestamp(row.gachaTs), rarity: item.rarity,
        kind: "draw", nameText, isNew: row.isNew === true, poolId: pool.id,
        poolName: pool.poolName["zh-cn"] || String(row.poolName).trim(),
        poolVersion: row.poolVersion ?? null,
      };
      if (isChar) {
        const key = characterKeys.get(pool.poolType);
        if (!key) throw new Error("未知的干员卡池类型。");
        if (typeof row.isFree !== "boolean") throw new Error("缺少有效的免费寻访标记。");
        character.add(key, { ...common, charId: item.id, charName: nameText, isFree: row.isFree });
      } else {
        const type = weaponTypes.get(item.id.split("_")[1] || "");
        if (!type || !/^[a-zA-Z0-9]+_[a-zA-Z0-9_]+$/.test(pool.id)) {
          throw new Error("无法识别武器类型或卡池 ID。");
        }
        weapon.add(pool.id, {
          ...common, weaponId: item.id, weaponName: nameText, weaponType: `E_WeaponType_${type}`,
          poolType: pool.id.startsWith("rerun_") ? "rerun" : "normal",
        });
      }
    } catch (error) {
      throw new Error(`第 ${i + 1} 条记录：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return {
    character: character.finish(),
    weapon: weapon.finish(),
    counts: { character: character.counts, weapon: weapon.counts },
  };
}
