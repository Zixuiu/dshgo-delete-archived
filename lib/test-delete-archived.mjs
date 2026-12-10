// 本地测试：验证 dshgo-delete-archived 的面板与删除逻辑。
// 运行：node <插件目录>/lib/test-delete-archived.mjs
//
// 实现从 `$DSH_HOME/storages/workspace.json` 读取归档列表，因此测试用临时 DSH_HOME
// 隔离真实工作区，不触碰用户数据。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestHost } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/testing.js'

const DIR = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const fail = (msg) => { console.error(`FAIL: ${msg}`); process.exitCode = 1 }

const deleted = []
const forgotten = []
const ids = ['session-a', 'session-b', 'session-c']

// 临时 DSH_HOME：实现按 $DSH_HOME/storages/workspace.json 读归档列表
const tmpHome = mkdtempSync(join(tmpdir(), 'dshgo-delete-archived-test-'))
mkdirSync(join(tmpHome, 'storages'), { recursive: true })
writeFileSync(
  join(tmpHome, 'storages', 'workspace.json'),
  JSON.stringify({ global: { archivedSessionIds: ids } }),
)
process.env.DSH_HOME = tmpHome

const services = {
  workspaceRegistry: {
    archivedSessionIds: ids,
    dshGoDeletionVersion: 1,
    async dshGoForget(id) {
      forgotten.push(id)
      this.archivedSessionIds = this.archivedSessionIds.filter((x) => x !== id)
    },
  },
  sessionPersistence: {
    dshGoDeletion: {
      version: 2,
      async delete(id, hooks) {
        // session-b 没有本地日志：模拟 not-found
        if (id === 'session-b') throw Object.assign(new Error('not found'), { code: 'not-found' })
        await hooks.validate(id)
        await hooks.dispose(id)
        await hooks.cleanup(id)
        deleted.push(id)
      },
    },
  },
  agentLoop: { dshGoDeletionVersion: 2, async dshGoDisposeForDeletion() {} },
  sessionProjectionCache: { dshGoDeletionVersion: 1, async dshGoForget(id) { forgotten.push(`cache:${id}`) } },
  sessionQuery: {
    dshGoDeletionVersion: 1,
    async readTitle(id) { return id === 'session-a' ? '第一个对话' : undefined },
    dshGoForget(id) { forgotten.push(`query:${id}`) },
  },
  schedule: {
    dshGoDeletionVersion: 1,
    async dshGoCanDelete() { return true },
    dshGoInspectDeletion() { return false },
  },
}

try {
  const host = createTestHost({ dir: DIR, services })
  const mod = await import(`${DIR}/lib/index.js`)
  await mod.apply(host.ctx)

  // 1. 胶囊只打开面板，不直接删除
  const tap = await host.invoke('delete-archived', { locale: 'zh-CN' })
  // 协议里 open 效果是 { type: 'open', page: 'panel:<id>' }
  const open = tap.effects?.find((e) => e.type === 'open')
  if (!open) fail('胶囊点击没有返回 open 效果')
  else if (open.page !== 'panel:delete-archived-panel') fail(`open 目标不对：${open.page}`)
  if (deleted.length !== 0) fail('胶囊点击不该删除任何会话')

  // 2. 面板展示列表
  const { view } = await host.view('delete-archived-panel', {}, { locale: 'zh-CN' })
  const listNode = view.children.find((c) => c.type === 'list')
  if (!listNode) fail('面板没有列表')
  else if (listNode.items?.$ !== 'data.items') fail(`列表没有绑定 data.items：${JSON.stringify(listNode.items)}`)

  // 3. 面板数据
  const feed = host.subscribe('delete-archived-panel', {})
  await new Promise((r) => setTimeout(r, 50))
  const data = feed.data
  if (!data?.items?.length) fail(`面板没有渲染条目：${JSON.stringify(data)}`)
  else {
    if (data.items.length !== 3) fail(`应显示 3 条，实际 ${data.items.length}`)
    if (data.items[0].title !== '第一个对话') fail(`标题没取到：${data.items[0].title}`)
    if (data.items[0].subtitle !== 'session-a') fail(`副标题应是 id：${data.items[0].subtitle}`)
  }

  // 4. 确认删除
  const result = await host.invoke('delete-archived-panel', { action: 'confirm-delete', locale: 'zh-CN' })
  // 协议里 toast 效果是 { type: 'toast', text: '...' }
  const toast = result.effects?.find((e) => e.type === 'toast')?.text
  if (!toast) fail('确认删除没有返回 toast')
  else if (!toast.includes('3')) fail(`toast 应含删除数量 3，实际：${toast}`)
  else if (!toast.includes('删除完成')) fail(`toast 文案不对：${toast}`)

  if (deleted.length !== 2) fail(`应删除 2 个有日志的会话，实际 ${deleted.length}`)
  if (!forgotten.includes('session-b')) fail('无日志的 session-b 应走 forget 路径')
  if (!forgotten.includes('session-b')) fail('session-b 应从归档列表移除')

  if (process.exitCode) console.log('\n有断言未通过')
  else {
    console.log('OK: 全部断言通过')
    console.log('  toast:', toast)
    console.log('  deleted:', deleted.join(', '))
    console.log('  forgot session-b:', forgotten.filter((x) => x.includes('session-b')).join(', '))
  }
} finally {
  rmSync(tmpHome, { recursive: true, force: true })
}
