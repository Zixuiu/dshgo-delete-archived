// 删除全部归档：列出引擎里所有已归档对话，一键永久删除。
// 删除走引擎的 sessionPersistence.dshGoDeletion，与 App「永久删除」同一条安全路径；
// 引擎不支持时如实拒绝，绝不退化成「取消归档」。

export const name = 'dshgo-delete-archived'

const DSH_HOME = process.env.DSH_HOME || '/root/.dsh'
const WORKSPACE_FILE = `${DSH_HOME}/storages/workspace.json`

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const go = ctx.dshGo
    const isZh = (locale) => !String(locale ?? '').startsWith('en')
    const svc = (name) => { try { return ctx.get(name) } catch { return undefined } }

    /** 归档中的会话 id：先内存注册表，磁盘兜底。 */
    async function archivedIds() {
      const registry = svc('workspaceRegistry')
      if (registry && Array.isArray(registry.archivedSessionIds)) {
        return registry.archivedSessionIds.map(String).filter((id) => id !== '')
      }
      try {
        const fs = await import('node:fs/promises')
        const workspace = JSON.parse(await fs.readFile(WORKSPACE_FILE, 'utf8'))
        const ids = workspace?.global?.archivedSessionIds ?? []
        return Array.isArray(ids) ? ids.map(String).filter((id) => id !== '') : []
      } catch {
        return []
      }
    }

    const titleOf = async (id) => {
      try {
        const title = await svc('sessionQuery')?.readTitle?.(id)
        return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined
      } catch {
        return undefined
      }
    }

    /** 面板列表项；标题并行取，逐个 await 会超时导致面板空白。 */
    async function archivedItems(zh) {
      const ids = await archivedIds()
      const titles = await Promise.all(ids.map((id) => titleOf(id)))
      return ids.map((id, i) => ({
        title: titles[i] ?? (zh ? '未命名对话' : 'Untitled'),
        subtitle: id,
        icon: 'archive',
      }))
    }

    /** 引擎安全删除所需服务；undefined 表示本机不支持。 */
    function deletionServices() {
      const services = {
        persistence: svc('sessionPersistence'),
        lifecycle: svc('agentLoop'),
        cache: svc('sessionProjectionCache'),
        query: svc('sessionQuery'),
        schedule: svc('schedule'),
        workspace: svc('workspaceRegistry'),
      }
      // agentLoop 没有版本标记，按函数探测。
      const ready = services.persistence?.dshGoDeletion?.version === 2
        && typeof services.lifecycle?.dshGoDisposeForDeletion === 'function'
        && services.cache?.dshGoDeletionVersion === 1
        && services.query?.dshGoDeletionVersion === 1
        && services.schedule?.dshGoDeletionVersion === 1
        && services.workspace?.dshGoDeletionVersion === 1
      return ready ? services : undefined
    }

    /** 与 App「永久删除」相同的钩子：先校验，再停运行中的，最后清理。 */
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
        // 各处清理互不阻塞。
        for (const service of [services.cache, services.query, services.workspace]) {
          if (typeof service?.dshGoForget !== 'function') continue
          try { await service.dshGoForget(id) } catch {}
        }
      },
    })

    const hintOf = (count, zh) => count === 0
      ? (zh ? '没有已归档的对话' : 'No archived conversations')
      : (zh ? `共 ${count} 个已归档对话` : `${count} archived conversations`)

    go.on('delete-archived', () => ({ open: 'panel:delete-archived-panel' }))

    go.panel('delete-archived-panel', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          v: 2,
          type: 'stack',
          title: zh ? '删除全部归档' : 'Delete All Archived',
          children: [
            { type: 'actions', items: [
              { label: zh ? '删除' : 'Delete', action: 'confirm-delete', icon: 'delete' },
              { label: zh ? '取消' : 'Cancel', action: 'cancel', icon: 'clear' },
            ] },
            { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
            { type: 'list', items: { $: 'data.items' } },
          ],
        }
      },

      data: async (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        let ids = []
        try {
          ids = await archivedIds()
        } catch (error) {
          emit({ items: [], hint: zh ? `读取失败：${String(error?.message ?? error)}` : `Failed: ${String(error?.message ?? error)}` })
          return () => {}
        }
        // 先推占位列表立即显示，标题到了再推一遍；不能等标题读完才让用户看到列表。
        const buildItems = (titles) => ids.map((id, i) => ({
          title: titles?.[i] ?? (zh ? '未命名对话' : 'Untitled'),
          subtitle: id,
          icon: 'archive',
        }))
        emit({ items: buildItems(), hint: hintOf(ids.length, zh) })
        try {
          const titles = await Promise.all(ids.map((id) => titleOf(id)))
          emit({ items: buildItems(titles), hint: hintOf(ids.length, zh) })
        } catch {
          // 标题取不到也保留占位列表，不静默清空。
        }
        return () => {}
      },

      actions: {
        'confirm-delete': async (scope, event) => {
          const zh = isZh(event?.locale)
          const ids = await archivedIds()

          if (ids.length === 0) {
            return { toast: zh ? '没有已归档的对话' : 'No archived conversations' }
          }

          const services = deletionServices()
          if (services === undefined) {
            return { toast: zh ? '本机引擎不支持安全删除' : 'Safe deletion is unavailable' }
          }

          let allowed = true
          try { allowed = await services.schedule.dshGoCanDelete() } catch { allowed = false }
          if (!allowed) {
            return { toast: zh ? '有定时任务占用，未删除' : 'Scheduled tasks are active' }
          }

          // 删除是慢活，立即返回 pending，避免桥接超时。
          return {
            pending: { label: zh ? '正在删除' : 'Deleting', timeoutMs: 60_000 },
            result: async (signal) => {
              const hooks = deletionHooks(services)
              let removed = 0
              let failed = 0
              for (const id of ids) {
                if (signal?.aborted) { failed += 1; break }
                try {
                  await services.persistence.dshGoDeletion.delete(id, hooks)
                  removed += 1
                } catch (error) {
                  const code = String(error?.code ?? 'failed')
                  // 有墓碑才清理残留归档条目，否则等于「取消归档」。
                  if (code === 'not-found') {
                    let tombstoned = false
                    try { tombstoned = services.persistence.dshGoDeletion.deleted?.(id) === true } catch {}
                    if (tombstoned) {
                      try { await services.workspace.dshGoForget(id) } catch {}
                      continue
                    }
                  }
                  failed += 1
                }
              }

              const toast = failed > 0
                ? (zh ? `已删除 ${removed} 个，失败 ${failed} 个` : `Deleted ${removed}, failed ${failed}`)
                : (zh ? `已删除 ${removed} 个` : `Deleted ${removed}`)

              const remaining = await archivedItems(zh)
              return { toast, patch: { items: remaining, hint: hintOf(remaining.length, zh) } }
            },
          }
        },

        cancel: (scope, event) => ({ toast: isZh(event?.locale) ? '已取消' : 'Cancelled' }),
      },
    })
  })
}
