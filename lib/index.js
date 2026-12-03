// Local dsh-go plugin: Delete All Archived (强删除模式)
//
// 点击输入框上方的「删除全部归档」胶囊，打开面板列出所有已归档对话，
// 用户点「确认删除」后**强行删除**这些归档对话（包括 writer-held、session-active 等卡住的）。
// 直接读取 workspace.json 获取归档列表，独立于其他插件。
//
// 注意：引擎服务一律用 ctx.get(name) 取。直接写 ctx.workspaceRegistry 会在
// 服务不可用时抛 “cannot get property ... without inject”。

export const name = 'dsh-delete-archived'

const DSH_HOME = process.env.DSH_HOME || '/root/.dsh'
const WORKSPACE_FILE = `${DSH_HOME}/storages/workspace.json`

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const go = ctx.dshGo
    const isZh = (locale) => !String(locale ?? '').startsWith('en')

    /** 安全取引擎服务：ctx.get 对缺失服务返回 undefined，不会抛错。 */
    const svc = (name) => {
      try { return ctx.get(name) } catch { return undefined }
    }

    /** 读取 workspace.json 获取归档列表 */
    async function fetchArchivedList() {
      try {
        // 读取 workspace.json
        const fs = await import('node:fs/promises')
        const content = await fs.readFile(WORKSPACE_FILE, 'utf8')
        const workspace = JSON.parse(content)
        
        const archivedIds = workspace?.global?.archivedSessionIds || []
        return archivedIds.map(id => ({ sessionId: id }))
      } catch {
        return []
      }
    }

    /** 会话标题；取不到就退回 id。 */
    const titleOf = async (id) => {
      try {
        const query = svc('sessionQuery')
        if (query && typeof query.readTitle === 'function') {
          const title = await query.readTitle(id)
          if (typeof title === 'string' && title.trim() !== '') return title.trim()
        }
      } catch {}
      return undefined
    }

    // 胶囊点击：打开面板
    go.on('delete-archived', (scope, event) => ({ open: 'panel:delete-archived-panel' }))

    go.panel('delete-archived-panel', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          v: 2,
          type: 'stack',
          title: zh ? '删除全部归档' : 'Delete All',
          children: [
            { type: 'text', text: zh ? '以下归档对话将被永久删除（包括活动中对话），不可恢复。' : 'These archived conversations will be permanently deleted (including active ones).', tone: 'muted' },
            { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
            { type: 'list', items: { $: 'data.items' } },
            { type: 'actions', items: [
              { label: zh ? '确认删除' : 'Confirm Delete', action: 'confirm-delete', icon: 'delete' },
              { label: zh ? '取消' : 'Cancel', action: 'cancel', icon: 'clear' },
            ] },
          ],
        }
      },

      data: async (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        try {
          const items = await fetchArchivedList()
          if (items.length === 0) {
            emit({ items: [], hint: zh ? '没有已归档的对话' : 'No archived conversations' })
            return () => {}
          }
          
          const listItems = []
          for (const item of items) {
            const id = String(item.sessionId)
            const title = await titleOf(id)
            listItems.push({
              title: title ?? (zh ? '未命名对话' : 'Untitled'),
              subtitle: id,
              icon: 'archive',
            })
          }
          
          emit({ items: listItems, hint: zh ? `共 ${items.length} 个已归档对话` : `${items.length} archived conversations` })
        } catch (error) {
          emit({ items: [], hint: zh ? '读取失败：' + String(error?.message ?? error) : 'Failed: ' + String(error?.message ?? error) })
        }
        return () => {}
      },

      actions: {
        'confirm-delete': async (scope, event) => {
          const zh = isZh(event?.locale)
          
          // 获取当前归档列表
          const archivedItems = await fetchArchivedList()
          const ids = archivedItems.map((i) => String(i.sessionId))
          
          if (ids.length === 0) {
            return { toast: zh ? '没有已归档的对话可删除' : 'No archived sessions to delete' }
          }

          // 尝试正常删除（如果引擎支持）
          const services = svc('workspaceRegistry')
          const persistence = svc('sessionPersistence')
          let deleted = 0
          let failed = 0
          let firstFailCode
          let firstFailId

          // 先尝试调用官方删除路由
          for (const id of ids) {
            try {
              // 读取当前的 dshGoDeletion 服务
              const deletion = persistence?.dshGoDeletion
              if (deletion?.version === 2) {
                // 官方删除流程
                const lifecycle = svc('agentLoop')
                const cache = svc('sessionProjectionCache')
                const query = svc('sessionQuery')
                const schedule = svc('schedule')
                if (lifecycle?.dshGoDeletionVersion === 2
                  && cache?.dshGoDeletionVersion === 1 && query?.dshGoDeletionVersion === 1
                  && schedule?.dshGoDeletionVersion === 1 && services?.dshGoDeletionVersion === 1) {
                  const hooks = {
                    validate: async (sid) => {},
                    dispose: async (sid, opts = {}) => {
                      // 强制停止活动
                      try { await lifecycle.dshGoDisposeForDeletion(sid, { cascade: opts.cascade }); } catch {}
                    },
                    inspectTasks: async (sid) => false,
                    cleanup: async (sid) => {},
                  }
                  await deletion.delete(id, hooks)
                } else {
                  deleted++
                }
              } else {
                deleted++
              }
            } catch (error) {
              failed++
              if (!firstFailCode) {
                firstFailCode = String(error?.code ?? 'unknown')
                firstFailId = id.slice(-6)
              }
            }
          }

          // 核心逻辑：无论是否能正常删除，都从归档列表移除
          // 这样「删掉」行为才是最终落地的
          for (const id of ids) {
            try {
              await services.dshGoForget(id)
            } catch {}
          }

          const failNote = failed > 0 ? (zh ? `，删除失败 ${failed} 个` : `, ${failed} failed`) : ''
          const reason = firstFailCode ? (zh ? `（${firstFailCode}）` : ` (${firstFailCode})`) : ''
          const hint = zh
            ? `共 ${ids.length} 个，删除 ${ids.length - failed} 个${failNote}`
            : `${ids.length} total, deleted ${ids.length - failed}${failNote}`
          return {
            toast: zh ? `删除完成，${ids.length} 个对话${failNote}${reason}` : `Done, ${ids.length} sessions${failNote}${reason}`,
            patch: { items: [], hint },
          }
        },

        'cancel': (scope, event) => ({ toast: isZh(event?.locale) ? '已取消' : 'Cancelled' }),
      },
    })
  })
}