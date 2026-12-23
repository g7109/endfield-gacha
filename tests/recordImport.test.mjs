import assert from 'node:assert/strict'
import test from 'node:test'
import { matchImportUser, mergeImportedRecords, parseRecordFile } from '../app/utils/recordImport.ts'

const special = 'E_CharacterGachaPoolType_Special'
const standard = 'E_CharacterGachaPoolType_Standard'
const metadata = {
  characters: [
    { id: 'chr_9001_test', type: 'character', name: { 'zh-cn': '测试甲' }, rarity: 5 },
    { id: 'chr_9002_test', type: 'character', name: { 'zh-cn': '测试乙' }, rarity: 5 },
  ],
  weapons: [{ id: 'wpn_sword_9001', type: 'weapon', name: { 'zh-cn': '测试剑' }, rarity: 4 }],
  character_pools: [
    { id: 'special_9_0_1', type: 'character', poolType: 'special', poolName: { 'zh-cn': '限定池' } },
    { id: 'standard', type: 'character', poolType: 'normal', poolName: { 'zh-cn': '常驻池' } },
  ],
  weapon_pools: [
    { id: 'weponbox_9_0_1', type: 'weapon', poolType: 'special', poolName: { 'zh-cn': '武器池' } },
  ],
}
const user = {
  key: '1001_101', uid: '1001', token: '', provider: 'gryphline',
  roleId: { roleId: '101', serverId: '2', serverName: 'Asia', nickName: '测试' },
}
const character = {
  seqId: '1', gachaTs: '1700000000000', rarity: 5, poolName: '限定池',
  isFree: false, charId: '23', charName: '测试甲',
}
const weapon = {
  seqId: '1', gachaTs: '1700000000000', rarity: 4, poolName: '武器池',
  isFree: false, weaponId: '', weaponName: '测试剑',
}
const networkDraw = {
  ...character, charId: 'chr_9001_test', poolId: 'special_9_0_1',
  gachaTs: '1700000000625', isNew: true, nameText: '测试甲', kind: 'draw',
}

function parse(list, overrides = {}) {
  const data = { uid: '101', server: 'international', serverId: '2', list, ...overrides }
  return parseRecordFile(JSON.stringify({ code: 0, data }))
}

function merge(list, existing = {}) {
  return mergeImportedRecords(parse(list), { character: {}, weapon: {}, metadata, ...existing })
}

test('按角色 ID、服务商和区服唯一匹配，登录账号 ID 相同不足以匹配', () => {
  const file = parse([character])
  const otherRole = { ...user, uid: '101', key: '101_202', roleId: { ...user.roleId, roleId: '202' } }
  const otherServer = { ...user, roleId: { ...user.roleId, serverId: '3' } }
  const otherProvider = { ...user, provider: 'hypergryph' }
  const ambiguous = { ...user, uid: '1002', key: '1002_101' }
  assert.deepEqual(matchImportUser(file, [otherRole, otherServer, otherProvider, user]), user)
  for (const users of [[], [otherRole], [otherServer], [otherProvider], [user, ambiguous]]) {
    assert.throws(() => matchImportUser(file, users))
  }
})

test('同秒同名十连按数值序号倒序保留，跨类别同序号不冲突', () => {
  const draws = ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9'].map(seqId => ({ ...character, seqId }))
  const result = merge([...draws, weapon, { ...character, seqId: '11', poolName: '常驻池', isFree: true }])
  assert.deepEqual(result.character[special].map(r => r.seqId), ['10', '9', '8', '7', '6', '5', '4', '3', '2', '1'])
  assert.equal(result.character[special][0].charId, 'chr_9001_test')
  assert.equal(result.character[standard][0].poolId, 'standard')
  assert.equal(result.character[standard][0].isFree, true)
  assert.equal(result.weapon.weponbox_9_0_1[0].weaponId, 'wpn_sword_9001')
  assert.equal(result.counts.character.added, 11)
  assert.equal(result.counts.weapon.added, 1)
})

test('跳过文件内重复及毫秒精度不同的网络记录，二次导入不再增加记录', () => {
  const list = [character, weapon, { ...weapon }]
  const first = merge(list, { character: { [special]: [{ ...networkDraw }] } })
  assert.deepEqual(first.character[special], [networkDraw])
  assert.deepEqual(first.counts.character, { added: 0, duplicates: 1 })
  assert.deepEqual(first.counts.weapon, { added: 1, duplicates: 1 })
  const again = merge(list, { character: first.character, weapon: first.weapon })
  assert.deepEqual(again.counts.character, { added: 0, duplicates: 1 })
  assert.deepEqual(again.counts.weapon, { added: 0, duplicates: 2 })
  assert.deepEqual(again.character, first.character)
  assert.deepEqual(again.weapon, first.weapon)
})

test('同类同序号不同物品产生冲突时不修改已有记录', () => {
  const conflict = { ...character, charName: '测试乙', charId: '24' }
  const existing = { character: { [special]: [{ ...networkDraw }] }, weapon: {} }
  assert.throws(() => merge([weapon, conflict], existing))
  assert.deepEqual(existing, { character: { [special]: [networkDraw] }, weapon: {} })
  assert.throws(() => merge([character, conflict]))
})

test('无法确定物品或卡池时拒绝合并', () => {
  assert.throws(() => merge([{ ...character, charName: '未知干员' }]))
  assert.throws(() => merge([{ ...weapon, poolName: '未知卡池' }]))
})

test('拒绝损坏的 JSON、缺失角色信息及异常记录', () => {
  assert.throws(() => parseRecordFile('{'))
  assert.throws(() => parse([character], { uid: '' }))
  assert.throws(() => parse(null))
  assert.throws(() => merge([{ ...character, seqId: '1.5' }]))
  assert.throws(() => merge([{ ...weapon, gachaTs: 'NaN' }]))
})
