/**
 * Client entry for `@dsmatrix/plugin-knowledge`.
 * Explicitly mounts the Typert Remote contribution before registering UI
 * extension points aligned with the host layout: `+`/`/` command action,
 * conditional active-state chip on the input bar, session-panel context
 * section, `@` mention source, file share context menu, and right sidebar tab.
 */

import {
  createKnowledgeRemoteContribution, KNOWLEDGE_TAB_ID, KNOWLEDGE_TAB_KIND,
} from '../shared/types.ts'
import { registerKnowledgeAtSource } from './at-source.ts'
import { AttachModal } from './components/AttachModal.tsx'
import { AttachPicker } from './components/AttachPicker.tsx'
import { KnowledgePanel, KnowledgeTabTitle } from './components/KnowledgePanel.tsx'
import {
  SessionKnowledgeSection,
  SessionKnowledgeSectionActions,
} from './components/SessionKnowledgeSection.tsx'
import { registerShareContextMenu } from './context-menu.ts'
import { BookIcon } from './icons.tsx'
import { en, NS, zh } from './locales.ts'
import { KnowledgeClientStore } from './store.ts'
import { ensureStyles } from './styles.ts'
import type { FiberLike, KnowledgeClientContext } from './types.ts'

export const inject = ['remote', 'slots', 'locale']

async function disposeFiber(handle: FiberLike): Promise<void> {
  if (typeof handle === 'function') {
    await handle()
    return
  }
  await handle.dispose()
}

export async function apply(ctx: KnowledgeClientContext): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(createKnowledgeRemoteContribution())
  const childFibers: FiberLike[] = []

  const mountUi = (childCtx: KnowledgeClientContext) => {
    const disposers: Array<() => void> = []
    const fibers: FiberLike[] = []
    disposers.push(ensureStyles())
    disposers.push(childCtx.locale.register(NS, { zh, en }))
    const t = childCtx.locale.bind(NS)
    const store = new KnowledgeClientStore(childCtx)
    const providerKey = Symbol.for('dsmatrix.knowledgeSnapshotProvider')
    const sharedProvider = {
      getSnapshot: () => store.getSnapshot(),
      subscribe: (listener: () => void) => store.subscribe(listener),
    }
    const registry = globalThis as Record<PropertyKey, unknown>
    registry[providerKey] = sharedProvider
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
      window.dispatchEvent(new Event('dsmatrix:knowledge-snapshot-ready'))
    }
    disposers.push(() => {
      if (registry[providerKey] === sharedProvider) registry[providerKey] = undefined
    })
    void store.start()
    disposers.push(() => { void store.dispose() })

    // Conditional active-state chip (hidden when zero references are attached).
    disposers.push(childCtx.slots.inject('conversation.input.left', () => childCtx.slots.register({
      name: 'conversation.input.left',
      id: 'dsmatrix-knowledge.attach',
      order: 60,
      locale: NS,
      inject: (sessionId: string) => ({ sessionId, ctx: childCtx, store }),
    }, AttachPicker)))

    // Singleton modal portal hosted at root shell overlay so any entry point can open it.
    disposers.push(childCtx.slots.inject('shell.overlay', () => childCtx.slots.register({
      name: 'shell.overlay',
      id: 'dsmatrix-knowledge.attach-modal',
      locale: NS,
      inject: () => ({ ctx: childCtx, store }),
    }, AttachModal)))

    // Persistent knowledge references live in the host Session panel beside Environment.
    disposers.push(childCtx.slots.inject('conversation.session.panel.section', () => childCtx.slots.register({
      name: 'conversation.session.panel.section',
      id: 'dsmatrix-knowledge',
      order: 20,
      locale: NS,
      label: () => t('section.title'),
      inject: (sessionId: string) => ({ sessionId, ctx: childCtx, store }),
    }, SessionKnowledgeSection)))

    disposers.push(childCtx.slots.inject('conversation.session.panel.section.actions', () => childCtx.slots.register({
      name: 'conversation.session.panel.section.actions',
      key: 'dsmatrix-knowledge',
      locale: NS,
      inject: (sessionId: string) => ({ sessionId, ctx: childCtx, store }),
    }, SessionKnowledgeSectionActions)))

    // Primary on-demand entry inside the composer `+` / `/` command menu.
    fibers.push(childCtx.inject(['commandUi'], (cmdCtx) => {
      const commandUi = cmdCtx.commandUi
      if (commandUi === undefined) return
      return commandUi.register({
        name: 'knowledge',
        label: () => t('command.attachLabel'),
        description: () => t('command.attachDesc'),
        icon: BookIcon,
        available: () => store.getSnapshot().spaces.some(s => s.syncPolicy === 'auto' || s.subscribed),
        ui: {
          kind: 'action',
          run: ({ sessionId }) => {
            store.openAttachModal(sessionId)
          },
        },
      })
    }))

    fibers.push(childCtx.inject(['inputTriggers'], (triggerCtx) => registerKnowledgeAtSource(triggerCtx, t)))
    fibers.push(childCtx.inject(['contextMenus'], (menuCtx) => registerShareContextMenu(menuCtx, store, t)))
    fibers.push(childCtx.inject(['sidebarRightTabs'], (tabCtx) => {
      const tabDisposers: Array<() => void> = []
      const rightTabs = tabCtx.sidebarRightTabs
      if (rightTabs === undefined) return
      tabDisposers.push(rightTabs.register({
        id: KNOWLEDGE_TAB_ID,
        kind: KNOWLEDGE_TAB_KIND,
        title: () => t('panel.title'),
        guide: [{
          id: 'knowledge',
          order: 50,
          title: () => t('panel.title'),
          description: () => t('panel.guideDesc'),
          icon: BookIcon,
        }],
      }))
      tabDisposers.push(tabCtx.slots.inject('sidebar.right.pane.tab', () => tabCtx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: KNOWLEDGE_TAB_ID,
        locale: NS,
        inject: (sessionId?: string) => ({ sessionId, ctx: tabCtx, store }),
      }, KnowledgePanel)))
      tabDisposers.push(tabCtx.slots.inject('sidebar.right.pane.tab.title', () => tabCtx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: KNOWLEDGE_TAB_ID,
        locale: NS,
      }, KnowledgeTabTitle)))
      return () => {
        for (const dispose of tabDisposers.reverse()) dispose()
      }
    }))

    return () => {
      for (const fiber of fibers.reverse()) void disposeFiber(fiber)
      for (const dispose of disposers.reverse()) dispose()
    }
  }

  childFibers.push(ctx.inject(['remote:knowledge', 'slots', 'locale'], mountUi))

  return async () => {
    try {
      for (const fiber of childFibers.reverse()) {
        try {
          await disposeFiber(fiber)
        } catch {
          // Continue cleanup to release remote mount.
        }
      }
    } finally {
      await unmountRemote()
    }
  }
}
