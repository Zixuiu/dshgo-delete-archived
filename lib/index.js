// Local dsh-go plugin: 删除全部归档（Delete All Archived）
//
// 输入框上方的「删除全部归档」胶囊打开面板，列出引擎里所有已归档对话；
// 第一次点「永久删除全部」只进入确认态，8 秒内再点一次才真的删除。
// 删除走引擎自带的生命周期缝（sessionPersistence.dshGoDeletion），
// 与 App 里「永久删除」同一条安全路径：运行中的对话、有关联定时任务的对话会被拒绝。
//
// 归档列表以引擎的 workspaceRegistry 为准（内存里的权威状态），
// 读不到服务时才退回磁盘上的 storages/workspace.json。

export const name = 'dshgo-delete-archived'

const CONFIRM_WINDOW_MS = 8000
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

    /** 等待再次点击确认的状态。 */
    let pending = null

    /** 归档中的会话 id：先用引擎的权威集合，再用磁盘兜底。 */
    async function archivedIds() {
      const registry = svc('workspaceRegistry')
      if (registry && Array.isArray(registry.archivedSessionIds)) {
        return registry.archivedSessionIds.map(String).filter((id) => id !== '')
      }
      try {
        const fs = await import('node:fs/promises')
        const content = await fs.readFile(WORKSPACE_FILE, 'utf8')
        const workspace = JSON.parse(content)
        const ids = workspace?.global?.archivedSessionIds ?? []
        return Array.isArray(ids) ? ids.map(String).filter((id) => id !== '') : []
      } catch {
        return []
      }
    }

    /** 会话标题；取不到就退回 undefined。 */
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

    /** 面板里要显示的归档列表。 */
    async function archivedItems(zh) {
      const ids = await archivedIds()
      const items = []
      for (const id of ids) {
        const title = await titleOf(id)
        items.push({
          title: title ?? (zh ? '未命名对话' : 'Untitled'),
          subtitle: id,
          icon: 'archive',
        })
      }
      return items
    }

    /** 引擎的安全删除缝是否齐备。 */
    function deletionServices() {
      const services = {
        persistence: svc('sessionPersistence'),
        lifecycle: svc('agentLoop'),
        cache: svc('sessionProjectionCache'),
        query: svc('sessionQuery'),
        schedule: svc('schedule'),
        workspace: svc('workspaceRegistry'),
      }
      const ready = services.persistence?.dshGoDeletion?.version === 2
        && services.lifecycle?.dshGoDeletionVersion === 2
        && services.cache?.dshGoDeletionVersion === 1
        && services.query?.dshGoDeletionVersion === 1
        && services.schedule?.dshGoDeletionVersion === 1
        && services.workspace?.dshGoDeletionVersion === 1
      return ready ? services : undefined
    }

    /** 和 App「永久删除」一样的钩子：先校验，再停掉，最后清理各处记录。 */
    const deletionHooks = (services) => ({
      validate: async (id) => {
        if (typeof ctx.waterfall !== 'function') return
        const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
        if (Array.isArray(activity) && activity.length > 0) {
          throw Object.assign(new Error('Session has active work.'), { code: 'session-active' })
        }
      },
      dispose: async (id, opts = {}) => {
        await services.lifecycle.dshGoDisposeForDeletion(id, { cascade: opts.cascade !== false })
      },
      inspectTasks: (id) => services.schedule.dshGoInspectDeletion(id),
      cleanup: async (id) => {
        // 每处清理各自兜底：缓存清理失败不该把已经删掉的对话算成失败，
        // 也不能挡住 workspace 的归档条目清理。
        for (const service of [services.cache, services.query, services.workspace]) {
          if (typeof service?.dshGoForget !== 'function') continue
          try { await service.dshGoForget(id) } catch {}
        }
      },
    })

    // 胶囊点击：打开面板
    go.on('delete-archived', (scope, event) => ({ open: `panel:${'delete-archived-panel'}` }))

    go.panel('delete-archived-panel', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          v: 2,
          type: 'stack',
          title: zh ? '删除全部归档' : 'Delete All Archived',
          children: [
            { type: 'text', text: zh ? '下面的归档对话会被永久删除，无法恢复。' : 'These archived conversations will be deleted permanently. This cannot be undone.', tone: 'muted' },
            { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
            { type: 'list', items: { $: 'data.items' } },
            { type: 'actions', items: [
              { label: { $: 'data.confirmLabel' }, action: 'confirm-delete', icon: 'delete' },
              { label: zh ? '取消' : 'Cancel', action: 'cancel', icon: 'clear' },
            ] },
          ],
        }
      },

      data: async (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        const confirmLabel = zh ? '永久删除全部' : 'Delete All'
        try {
          const items = await archivedItems(zh)
          emit({
            items,
            hint: items.length === 0
              ? (zh ? '没有已归档的对话' : 'No archived conversations')
              : (zh ? `共 ${items.length} 个已归档对话` : `${items.length} archived conversations`),
            confirmLabel,
          })
        } catch (error) {
          emit({
            items: [],
            hint: zh ? `读取失败：${String(error?.message ?? error)}` : `Failed: ${String(error?.message ?? error)}`,
            confirmLabel,
          })
        }
        return () => {}
      },

      actions: {
        'confirm-delete': async (scope, event) => {
          const zh = isZh(event?.locale)
          const ids = await archivedIds()

          if (ids.length === 0) {
            pending = null
            return { toast: zh ? '没有已归档的对话可删除' : 'No archived sessions to delete' }
          }

          // 第一次点：只进入确认态，8 秒内再点一次才执行。
          const now = Date.now()
          if (pending === null || now - pending.at > CONFIRM_WINDOW_MS || pending.count !== ids.length) {
            pending = { at: now, count: ids.length }
            const label = zh ? '永久删除全部' : 'Delete All'
            return {
              toast: zh ? `再点一次「${label}」才会永久删除 ${ids.length} 个对话` : `Tap "${label}" again to delete ${ids.length} conversations`,
              patch: { confirmLabel: zh ? '再点一次确认删除' : 'Tap again to delete' },
            }
          }
          pending = null

          const services = deletionServices()
          if (services === undefined) {
            return { toast: zh ? '本机引擎不支持安全删除，未做改动' : 'Safe deletion is unavailable; nothing changed' }
          }
          let allowed = true
          try { allowed = await services.schedule.dshGoCanDelete() } catch { allowed = false }
          if (!allowed) {
            return { toast: zh ? '当前有定时任务占用，未做改动' : 'Scheduled tasks are using the host; nothing changed' }
          }

          const hooks = deletionHooks(services)
          let removed = 0
          let gone = 0
          let failed = 0
          const codes = []
          for (const id of ids) {
            try {
              await services.persistence.dshGoDeletion.delete(id, hooks)
              removed += 1
            } catch (error) {
              const code = String(error?.code ?? 'failed')
              if (code === 'not-found') {
                // 只有引擎确认这个会话已经被删过（有墓碑），才把归档条目一并清掉。
                // 找不到记录却还留在归档里的条目不能移走：移走就等于「取消归档」，
                // 对话还在，用户看到的却是归档状态自己没了。
                let tombstoned = false
                try { tombstoned = services.persistence.dshGoDeletion.deleted?.(id) === true } catch {}
                if (tombstoned) {
                  gone += 1
                  try { await services.workspace.dshGoForget(id) } catch {}
                  continue
                }
              }
              failed += 1
              if (!codes.includes(code)) codes.push(code)
            }
          }

          const parts = []
          parts.push(zh ? `已删除 ${removed} 个` : `Deleted ${removed}`)
          if (gone > 0) parts.push(zh ? `${gone} 个已不存在（已清理归档条目）` : `${gone} already gone (archive entry cleaned)`)
          if (failed > 0) parts.push(zh ? `失败 ${failed} 个（${codes.join('、')}，仍留在归档列表）` : `${failed} failed (${codes.join(', ')}, still archived)`)
          const summary = parts.join(zh ? '，' : ', ')
          const toast = failed > 0
            ? (zh ? `删除完成：${summary}` : `Done: ${summary}`)
            : (zh ? `删除完成，已删除 ${removed} 个` : `Done, deleted ${removed}`)

          // 面板里留下真正还在归档列表里的条目，不假装都删干净了。
          const remaining = await archivedItems(zh)

          return {
            toast,
            patch: {
              items: remaining,
              hint: summary,
              confirmLabel: zh ? '永久删除全部' : 'Delete All',
            },
          }
        },

        'cancel': (scope, event) => {
          pending = null
          return { toast: isZh(event?.locale) ? '已取消' : 'Cancelled' }
        },
      },
    })
  })
}
