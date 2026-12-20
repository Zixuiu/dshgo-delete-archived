// 本地测试：验证 dshgo-delete-archived 的入口、列表来源与删除流程。
// 运行：node /root/.dsh/dsh-go/plugins/dshgo-delete-archived/lib/test-delete-archived.mjs
//
// 这里只用假的引擎服务：不会碰本机真实的会话、归档列表或文件。
import { createTestHost } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/testing.js'

const DIR = '/root/.dsh/dsh-go/plugins/dshgo-delete-archived'
const PANEL = 'delete-archived-panel'

let failures = 0
const fail = (msg) => { failures += 1; console.error(`FAIL: ${msg}`) }
const ok = (msg) => console.log(`  ✓ ${msg}`)

const deleted = []
const forgotten = []
const ids = ['session-a', 'session-b', 'session-c', 'session-d']
// session-b 已经被删过（有墓碑），只剩一个归档条目；
// session-d 找不到记录又没有墓碑：不能当成已删；
// session-c 第一轮会因「正在运行」被拒绝。
const tombstones = new Set(['session-b'])
let refuseActive = true

const services = {
  workspaceRegistry: {
    archivedSessionIds: [...ids],
    dshGoDeletionVersion: 1,
    async dshGoForget(id) {
      forgotten.push(id)
      this.archivedSessionIds = this.archivedSessionIds.filter((x) => x !== id)
    },
  },
  sessionPersistence: {
    dshGoDeletion: {
      version: 2,
      deleted(id) { return tombstones.has(id) },
      async delete(id, hooks) {
        if (id === 'session-b' || id === 'session-d') throw Object.assign(new Error('not found'), { code: 'not-found' })
        if (id === 'session-c' && refuseActive) throw Object.assign(new Error('active'), { code: 'session-active' })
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
    async dshGoForget(id) { forgotten.push(`query:${id}`) },
  },
  schedule: {
    dshGoDeletionVersion: 1,
    async dshGoCanDelete() { return true },
    dshGoInspectDeletion() { return false },
  },
}

const host = createTestHost({ dir: DIR, services })
const mod = await import(`${DIR}/lib/index.js`)
await mod.apply(host.ctx)

const invokePanel = (action) => host.invoke(PANEL, { action, locale: 'zh-CN' })
const toastOf = (res) => res.effects?.find((e) => e.type === 'toast')?.text ?? ''
const patchOf = (res) => res.effects?.find((e) => e.type === 'patch')?.data
const archivedNow = () => [...services.workspaceRegistry.archivedSessionIds]

/**
 * 调用面板动作并等到结果落定。
 * 删除是慢活（走 pending 延后结果），所以要等 settled，而不是只看即时 effects。
 * 只调用一次：再调一次会再删一遍。
 */
async function invokeAndSettle(action) {
  const res = await invokePanel(action)
  if (res.pending === undefined) return res
  const settled = await res.settled
  if (settled?.t !== 'done') return { effects: [], issues: [], settled }
  return { effects: settled.effects ?? [], issues: settled.issues ?? [], pending: res.pending }
}

// 1) 胶囊只打开面板，不直接删除
{
  const res = await host.invoke('delete-archived', { locale: 'zh-CN' })
  const open = res.effects?.find((e) => e.type === 'open')
  if (open?.page !== `panel:${PANEL}`) fail(`胶囊应打开面板，实际 ${JSON.stringify(open)}`)
  else ok('胶囊打开归档清理面板')
  if (deleted.length !== 0) fail('胶囊点击不该删除会话')
}

// 1b) 面板应立即推占位列表，标题到了再推一遍（不能等标题读完才让用户看到列表）
{
  const slowIds = ['session-slow-1']
  const slowServices = {
    workspaceRegistry: {
      archivedSessionIds: [...slowIds],
      dshGoDeletionVersion: 1,
      async dshGoForget() { this.archivedSessionIds = this.archivedSessionIds.filter((x) => x !== 'session-slow-1') },
    },
    sessionQuery: {
      dshGoDeletionVersion: 1,
      async readTitle(id) { return await new Promise((r) => setTimeout(() => r(`标题-${id}`), 2500)) },
    },
  }
  const slowHost = createTestHost({ dir: DIR, services: slowServices })
  await mod.apply(slowHost.ctx)
  const feed = slowHost.subscribe(PANEL, {})
  await new Promise((r) => setTimeout(r, 50))
  if (feed.data?.items?.length !== 1) fail(`面板应立即推出 1 条占位列表，实际 ${JSON.stringify(feed.data?.items?.length)}`)
  else if (feed.data.items[0]?.title !== '未命名对话') fail(`占位列表标题应为未命名对话，实际 ${JSON.stringify(feed.data.items[0]?.title)}`)
  else ok('面板立即推占位列表，等不到标题')
  await feed.settled
  await new Promise((r) => setTimeout(r, 2600))
  if (feed.data?.items?.[0]?.title !== '标题-session-slow-1') fail(`标题到了应更新为真实标题，实际 ${JSON.stringify(feed.data?.items?.[0]?.title)}`)
  else ok('标题到了再推一遍真实标题')
  feed.stop()
}

// 2) 面板列表来自引擎的归档集合（不是磁盘文件）
{
  const feed = host.subscribe(PANEL, {})
  await new Promise((r) => setTimeout(r, 50))
  const data = feed.data
  if (data?.items?.length !== 4) fail(`应显示 4 条归档，实际 ${JSON.stringify(data?.items?.length)}`)
  else ok('面板列出 4 条归档会话')
  if (data?.items?.[0]?.title !== '第一个对话') fail(`标题没取到：${JSON.stringify(data?.items?.[0]?.title)}`)
  else ok('显示会话标题')
}

// 3) 一键删除：点一次就真的删（本版本去掉了二次确认）
{
  // 删除必须走延后结果：同步做会超过桥接的 handlerTimeoutMs（3000ms），
  // 超时后 App 收到 504，表现就是「点了没反应」。
  const res = await invokeAndSettle('confirm-delete')
  if (res.pending === undefined) fail('删除应走 pending 延后结果，不能同步跑完')
  else ok('删除走 pending 延后结果，不会超时')

  const t = toastOf(res)
  if (deleted.length !== 1 || deleted[0] !== 'session-a') fail(`应只删除 session-a，实际 ${JSON.stringify(deleted)}`)
  else ok('点一次就删除真实存在的会话')
  if (!forgotten.includes('session-b')) fail('已删除（有墓碑）的归档条目要清理掉')
  else ok('已删除的残留归档条目被清理')
  if (forgotten.includes('session-d')) fail('找不到记录又没有墓碑的条目不能被移出归档列表')
  else ok('找不到记录的条目仍留在归档列表')
  if (!t.includes('已删除')) fail(`toast 应说明已删除数量：${t}`)
  else ok('toast 报告删除结果')
  if (patchOf(res) === undefined) fail('删除后应更新面板列表')
}

// 4) 没真删掉的会话必须留在归档列表里（不能悄悄变回「未归档」）
{
  if (!archivedNow().includes('session-c')) fail(`被拒绝的会话必须留在归档列表，实际 ${JSON.stringify(archivedNow())}`)
  else ok('被拒绝的会话仍留在归档列表')
  if (!archivedNow().includes('session-d')) fail(`找不到记录的会话必须留在归档列表，实际 ${JSON.stringify(archivedNow())}`)
  else ok('找不到记录的会话仍留在归档列表')
  const feed = host.subscribe(PANEL, {})
  await new Promise((r) => setTimeout(r, 50))
  if (feed.data?.items?.length !== 2) fail(`面板应显示剩下的 2 条，实际 ${JSON.stringify(feed.data?.items?.length)}`)
  else ok('面板显示剩余的归档会话')
  const res = await invokeAndSettle('confirm-delete')
  if (!toastOf(res).includes('失败')) fail(`应报告失败数量：${toastOf(res)}`)
  else ok('toast 报告失败数量')
}

// 5) 第二轮：会话不再运行，可以删掉；归档列表随之清空
{
  refuseActive = false
  tombstones.add('session-d')
  const res = await invokeAndSettle('confirm-delete')
  if (archivedNow().length !== 0) fail(`归档列表应清空，实际 ${JSON.stringify(archivedNow())}`)
  else ok('删掉后归档列表清空')
  if (!toastOf(res).includes('已删除')) fail(`toast 应说明已删除数量：${toastOf(res)}`)
}

// 6) 没有归档时给出提示，不动任何东西
{
  const res = await invokeAndSettle('confirm-delete')
  const t = toastOf(res)
  if (!t.includes('没有已归档')) fail(`应提示没有归档：${t}`)
  else ok('没有归档时给出提示')
}

console.log(failures === 0 ? '\n全部通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
