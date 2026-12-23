import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// 此测试使用独立的 node:test 进程。模拟 Tauri IPC，保留实际的导入和 WebDAV 控制流程。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') {
      return { url: 'data:text/javascript,export const invoke=(...args)=>globalThis.invoke(...args)', shortCircuit: true }
    }
    if (specifier === '~/utils/recordImport') {
      return { url: new URL('../app/utils/recordImport.ts', import.meta.url).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const { useWebDav } = await import('../app/composables/useWebDav.ts')
const { useRecordImport } = await import('../app/composables/useRecordImport.ts')

test('离开设置页再返回时，WebDAV 恢复与手动导入仍互斥，确认按钮不能重复写入', async () => {
  const states = new Map()
  const user = { key: '100_123', uid: '100', roleId: { roleId: '123', serverId: '2' }, provider: 'gryphline' }
  globalThis.useState = (name, init) => {
    if (!states.has(name)) states.set(name, { value: init() })
    return states.get(name)
  }
  globalThis.useUserStore = () => ({
    userList: { value: [user] }, getUserKey: u => u.key, webdavConfig: { value: {} },
    saveConfig: async () => true, loadConfig: async () => {},
  })
  globalThis.useGachaSync = () => ({ isSyncing: { value: false } })
  globalThis.useWebDav = useWebDav
  globalThis.computed = fn => ({ get value() { return fn() } })
  globalThis.useToast = () => ({ add() {} })

  const metadata = {
    characters: [{ id: 'chr_100', rarity: 5, name: { 'zh-cn': '测试' } }],
    character_pools: [{ id: 'standard', poolType: 'normal', poolName: { 'zh-cn': '测试池' } }],
    weapons: [], weapon_pools: [],
  }
  const draw = { charName: '测试', poolName: '测试池', seqId: '1', gachaTs: '1700000000', rarity: 5, isFree: false }
  const data = { uid: '123', serverId: '2', server: 'international', list: [draw] }
  const file = new File([JSON.stringify({ code: 0, data })], 'test.txt')
  const restore = Promise.withResolvers()
  const save = Promise.withResolvers()
  let writes = 0
  globalThis.invoke = async (command, args) => {
    if (command === 'webdav_restore_accounts') return restore.promise
    if (command === 'read_import_context') return { character: {}, weapon: {}, metadata, revision: 'original' }
    if (command === 'apply_record_import') {
      assert.equal(args.uid, user.key)
      assert.equal(args.revision, 'original')
      writes++
      return save.promise
    }
    throw Error(command)
  }

  const first = useRecordImport()
  const preview = await first.previewImport(file)
  const restoring = useWebDav().restoreAccounts([user.key])
  const afterNavigation = useRecordImport()
  assert.equal(useWebDav().isRestoringWebDav.value, true)
  await assert.rejects(first.applyImport(preview), /正在同步/)
  await assert.rejects(afterNavigation.previewImport(file), /正在同步/)
  assert.equal(writes, 0)
  restore.resolve({ restored: [user.key] })
  await restoring
  assert.equal(useWebDav().isRestoringWebDav.value, false)

  const nextPreview = await afterNavigation.previewImport(file)
  const saving = afterNavigation.applyImport(nextPreview)
  await assert.rejects(useWebDav().restoreAccounts([user.key]), /正在导入/)
  await assert.rejects(afterNavigation.applyImport(nextPreview), /预览已失效/)
  assert.equal(writes, 1)
  save.resolve()
  await saving
  assert.equal(states.get('gacha-importing').value, false)
})
