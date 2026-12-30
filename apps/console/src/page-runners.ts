import { api, dockerReachableServerUrl, shellQuote } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  badge, busy, button, callout, confirmAction, copyButton, empty, executionResourcesNavTabs, field, h, openDialog, pageHead, panel, readOnlyBanner, segmentedControl, select, setFieldError, spinner, table, timeCell, toast,
} from './ui.ts'
import type { ConsoleContext, DepartmentRecord, RunnerRecord, RunnerTokenRecord } from './types.ts'

interface RunnersResponse {
  publicUrl?: string
  onlineCount?: number
  onlineWindowMs?: number
  runners: RunnerRecord[]
  tokens: RunnerTokenRecord[]
}

function generateHexKey32(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function parseTokenLabels(record: RunnerTokenRecord): string[] {
  if (Array.isArray(record.labels)) return record.labels
  if (typeof record.labels_json === 'string' && record.labels_json.trim() !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(record.labels_json)
    } catch (_badLabelsJson) {
      // Malformed labels_json falls back to empty array.
    }
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string')
  }
  return []
}

function isTokenExhausted(tok: Pick<RunnerTokenRecord, 'max_uses' | 'used_count'>): boolean {
  return tok.max_uses !== null && tok.used_count >= tok.max_uses
}

function isMissingDept(row: { department_id: string | null; departmentName?: string | null; departmentMissing?: boolean }): boolean {
  return row.departmentMissing === true
    || (row.department_id !== null && row.department_id !== '' && (row.departmentName ?? null) === null)
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canSys = ctx.canManageSystem()
  const canRevoke = ctx.canManageSystem() || ctx.canManageSecurity()

  const [data, departments] = await Promise.all([
    api<RunnersResponse>('GET', '/admin/api/runners', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch(() => [] as DepartmentRecord[]),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const serverPublicUrl = (data.publicUrl ?? ctx.me.publicUrl ?? location.origin).replace(/\/+$/, '')
  const deptOptions: Array<[string, string]> = [['', t('全组织共享')], ...departments.map((d): [string, string] => [d.id, d.name])]

  const openInstallGuideDialog = (tokenValue: string, tokenRecord: RunnerTokenRecord, initialRunnerIds: ReadonlySet<string>): void => {
    const dockerTarget = dockerReachableServerUrl(serverPublicUrl)
    const generatedMasterKey = generateHexKey32()
    const tokenLabels = parseTokenLabels(tokenRecord)
    const labelsCsv = tokenLabels.join(',')
    const labelsFlag = labelsCsv !== '' ? ` --labels ${shellQuote(labelsCsv)}` : ''
    const labelsEnv = labelsCsv !== '' ? ` -e DSMATRIX_RUNNER_LABELS=${shellQuote(labelsCsv)}` : ''
    const composeLabelsEnv = labelsCsv !== '' ? ` DSMATRIX_RUNNER_LABELS=${shellQuote(labelsCsv)}` : ''
    const dockerHostFlag = dockerTarget.rewritten ? ' --add-host host.docker.internal:host-gateway' : ''
    const qMasterKey = shellQuote(generatedMasterKey)
    const qDockerUrl = shellQuote(dockerTarget.url)
    const qPublicUrl = shellQuote(serverPublicUrl)
    const qToken = shellQuote(tokenValue)

    const composeCmd = `(grep -q '^DSMATRIX_RUNNER_MASTER_KEY=' .env 2>/dev/null || printf 'DSMATRIX_RUNNER_MASTER_KEY=%s\\n' ${qMasterKey} >> .env) && DSMATRIX_SERVER_URL=${qDockerUrl} DSMATRIX_RUNNER_TOKEN=${qToken} DSMATRIX_RUNNER_NAME=runner-01${composeLabelsEnv} docker compose --profile runner up -d runner`
    const dockerOneShotCmd = `docker run -d --restart unless-stopped --name dsmatrix-runner${dockerHostFlag} -e DSMATRIX_RUNNER_MASTER_KEY=${qMasterKey} -e DSMATRIX_SERVER_URL=${qDockerUrl} -e DSMATRIX_RUNNER_TOKEN=${qToken} -e DSMATRIX_RUNNER_NAME=runner-01${labelsEnv} -v dsmatrix-runner-data:/data/runner ghcr.io/bruc3van/dsmatrix-runner:latest run`
    const linuxStep1 = `DSMATRIX_RUNNER_MASTER_KEY=${qMasterKey} dsmatrix-runner register --server ${qPublicUrl} --token ${qToken} --name runner-01${labelsFlag}`
    const linuxStep2 = `DSMATRIX_RUNNER_MASTER_KEY=${qMasterKey} dsmatrix-runner run`

    let deployMode: 'compose' | 'docker' | 'linux' = 'compose'
    let detectedRunnerName: string | null = null
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let polling = false
    let closed = false

    const modeSwitchHost = h('div')
    const modeBodyHost = h('div', { class: 'runner-guide-body' })
    const statusHost = h('div', { class: 'runner-guide-status' })
    let primaryBtn: HTMLButtonElement | null = null

    const stopPolling = (): void => {
      closed = true
      if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      ctx.signal?.removeEventListener('abort', stopPolling)
    }

    const renderStatus = (): void => {
      if (detectedRunnerName !== null) {
        statusHost.replaceChildren(callout('ok', tf('执行节点「{name}」已成功注册并上线，现可立即领取定时任务。', { name: detectedRunnerName })))
        if (primaryBtn !== null) primaryBtn.textContent = t('完成并刷新')
        return
      }
      statusHost.replaceChildren(h('div', { class: 'portal-inline-status' },
        spinner(t('等待节点上线')),
        h('span', {}, t('正在监听节点注册与上线心跳（每 3 秒自动检测）…'))))
    }

    const renderModeContent = (): void => {
      if (deployMode === 'compose') {
        modeBodyHost.replaceChildren(
          dockerTarget.rewritten
            ? callout('info', tf('检测到服务端地址为本机回环地址（{orig}），容器命令已自动切换为 {rewritten}。请在仓库 deploy/ 目录下执行：', { orig: serverPublicUrl, rewritten: dockerTarget.url }))
            : h('p', { class: 'cell-sub' }, t('适用于与管理服务端同机的 Docker Compose 部署（在仓库 deploy/ 目录下执行，复用 .env 中的密钥与数据卷，首次启动将自动注册并常驻运行）：')),
          field(
            t('一键注册并启动（Docker Compose）'),
            h('div', { class: 'portal-inline-status' },
              h('code', { class: 'mono' }, composeCmd),
              copyButton(composeCmd)),
          ),
        )
        return
      }
      if (deployMode === 'docker') {
        const dockerNodes: Node[] = [
          ...(dockerTarget.rewritten
            ? [callout('info', tf('检测到本机回环地址，已自动改写为 {rewritten} 并附加 host.docker.internal 映射。', { rewritten: dockerTarget.url }))]
            : []),
          h('p', { class: 'cell-sub' }, t('在目标宿主机直接执行下方命令即可自动完成安全注册并进入常驻运行：')),
          field(
            t('一键注册并启动（独立 Docker）'),
            h('div', { class: 'portal-inline-status' },
              h('code', { class: 'mono' }, dockerOneShotCmd),
              copyButton(dockerOneShotCmd)),
          ),
        ]
        modeBodyHost.replaceChildren(...dockerNodes)
        return
      }
      modeBodyHost.replaceChildren(
        h('p', { class: 'cell-sub' }, t('在目标 Linux 服务器按顺序执行以下两步完成注册并启动常驻服务：')),
        field(
          t('第 1 步：注册执行节点'),
          h('div', { class: 'portal-inline-status' },
            h('code', { class: 'mono' }, linuxStep1),
            copyButton(linuxStep1)),
        ),
        field(
          t('第 2 步：启动常驻守护进程'),
          h('div', { class: 'portal-inline-status' },
            h('code', { class: 'mono' }, linuxStep2),
            copyButton(linuxStep2)),
        ),
      )
    }

    const renderModeSwitch = (restoreFocus = false): void => {
      modeSwitchHost.replaceChildren(segmentedControl(
        [
          { id: 'compose', label: t('Docker Compose（同机）') },
          { id: 'docker', label: t('独立 Docker') },
          { id: 'linux', label: t('Linux 主机') },
        ],
        deployMode,
        {
          ariaLabel: t('部署方式'),
          onchange: (val) => {
            deployMode = val === 'docker' || val === 'linux' ? val : 'compose'
            renderModeSwitch(true)
            renderModeContent()
          },
        },
      ))
      if (restoreFocus) {
        modeSwitchHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }

    renderModeSwitch(false)
    renderModeContent()
    renderStatus()

    const pollOnce = async (): Promise<void> => {
      if (closed || polling || ctx.signal?.aborted) {
        if (closed || ctx.signal?.aborted) stopPolling()
        return
      }
      polling = true
      let latest: RunnersResponse
      try {
        latest = await api<RunnersResponse>('GET', '/admin/api/runners', undefined, reqOpts)
      } catch (_pollErr) {
        // Transient network error while polling runner registration; next tick retries.
        polling = false
        return
      }
      polling = false
      if (closed || ctx.signal?.aborted) return
      const updatedTok = latest.tokens.find((tok) => tok.id === tokenRecord.id)
      const tokenConsumed = updatedTok !== undefined && updatedTok.used_count > tokenRecord.used_count
      if (tokenConsumed) {
        const added = latest.runners.find((r) => !initialRunnerIds.has(r.id) && r.status === 'active')
        const recentRunner = added ?? latest.runners.find((r) => r.status === 'active' && r.created_at >= tokenRecord.created_at - 5_000)
        detectedRunnerName = recentRunner?.name ?? t('新执行节点')
        stopPolling()
        renderStatus()
      }
    }
    pollTimer = setInterval(() => { void pollOnce() }, 3_000)
    if (ctx.signal) {
      ctx.signal.addEventListener('abort', stopPolling, { once: true })
    }

    void openDialog({
      title: t('接入执行节点'),
      wide: true,
      build: (closeShow) => {
        primaryBtn = button(t('稍后接入'), {
          kind: 'primary',
          autofocus: true,
          onclick: () => {
            stopPolling()
            closeShow(true)
          },
        })
        return {
          body: [
            h('p', {}, t('明文注册令牌仅展示一次，请复制并在目标主机或 Docker 宿主机执行下方命令完成节点注册与启动。')),
            field(
              t('一次性注册令牌'),
              h('div', { class: 'portal-inline-status' },
                h('code', { class: 'mono' }, tokenValue),
                copyButton(tokenValue)),
            ),
            field(t('部署方式'), modeSwitchHost),
            modeBodyHost,
            statusHost,
          ],
          actions: [primaryBtn],
        }
      },
    }).finally(() => {
      stopPolling()
      if (!ctx.signal?.aborted) void ctx.refresh()
    })
  }

  const openCreateToken = (): void => {
    let deptId = ''
    const nameErr = h('div', { class: 'error', role: 'alert' })
    const maxUsesErr = h('div', { class: 'error', role: 'alert' })
    const nameInput = h('input', {
      type: 'text',
      placeholder: t('例如：研发 Linux 节点'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(nameInput, nameErr, '') },
    })
    const labelsInput = h('input', { type: 'text', placeholder: t('例如：linux, office') })
    const maxUsesInput = h('input', { type: 'number', min: '1', max: '1000', value: '1', placeholder: t('默认 1（单次注册），留空不限次数'), oninput: () => { setFieldError(maxUsesInput, maxUsesErr, '') } })
    const advancedDetails = h('details', { class: 'schedule-advanced' },
      h('summary', { class: 'schedule-advanced-summary' }, t('高级选项（默认：全组织共享 · 单次有效）')),
      h('div', { class: 'schedule-advanced-body' },
        field(t('作用域'), select(deptOptions, deptId, (val) => { deptId = val }, t('作用域')), t('绑定部门后，使用此令牌注册的节点仅领取该部门及子部门任务')),
        field(t('节点标签'), labelsInput, t('逗号分隔，如 linux, office；留空则允许节点自报标签')),
        field(t('最大注册次数'), maxUsesInput, t('默认 1（单次有效）；留空不限次数，填写时须为 1–1000 的整数'), maxUsesErr)))

    void openDialog({
      title: t('接入执行节点'),
      compact: true,
      isDirty: () => nameInput.value !== '' || labelsInput.value !== '' || maxUsesInput.value !== '1' || deptId !== '',
      build: (close) => ({
        body: [
          field(t('节点备注名'), nameInput, t('用于标识本次生成的接入命令与一次性注册令牌'), nameErr),
          advancedDetails,
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('生成接入命令'), {
            kind: 'primary',
            onclick: (ev) => {
              const nameVal = nameInput.value.trim()
              if (setFieldError(nameInput, nameErr, nameVal === '' ? t('请输入节点备注名') : '')) { nameInput.focus(); return }
              const rawMaxUses = maxUsesInput.value.trim()
              let maxUses: number | null = null
              if (rawMaxUses !== '') {
                const parsed = Number(rawMaxUses)
                if (!/^\d+$/.test(rawMaxUses) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
                  advancedDetails.open = true
                  setFieldError(maxUsesInput, maxUsesErr, t('最大注册次数须为 1–1000 的正整数'))
                  maxUsesInput.focus()
                  return
                }
                maxUses = parsed
              }
              setFieldError(maxUsesInput, maxUsesErr, '')
              const labels = labelsInput.value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                const latestBefore = await api<RunnersResponse>('GET', '/admin/api/runners', undefined, reqOpts).catch(() => data)
                const beforeRunnerIds = new Set(latestBefore.runners.map((r) => r.id))
                const res = await api<{ token: string; record: RunnerTokenRecord }>('POST', '/admin/api/runners/tokens', {
                  name: nameVal,
                  departmentId: deptId || null,
                  labels,
                  maxUses,
                })
                close(true)
                if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return
                openInstallGuideDialog(res.token, res.record, beforeRunnerIds)
              })
            },
          }),
        ],
      }),
    })
  }

  const openScopeDialog = (runner: RunnerRecord): void => {
    const missingDept = isMissingDept(runner)
    const initialDeptId = runner.department_id ?? ''
    let nextDeptId = initialDeptId
    let scopeOptions: Array<[string, string]> = deptOptions
    if (missingDept && runner.department_id !== null) {
      scopeOptions = [[runner.department_id, tf('{id}（部门已删除，请重新选择）', { id: runner.department_id })], ...deptOptions]
    } else if (runner.department_id !== null && runner.department_id !== '' && !deptOptions.some(([v]) => v === runner.department_id)) {
      scopeOptions = [[runner.department_id, runner.departmentName ?? runner.department_id], ...deptOptions]
    }
    const deptErr = h('div', { class: 'error', role: 'alert' })
    const deptSelect = select(scopeOptions, nextDeptId, (val) => {
      nextDeptId = val
      setFieldError(deptSelect, deptErr, '')
    }, t('作用域'))
    deptSelect.setAttribute('data-modal-autofocus', '')

    void openDialog({
      title: t('调整节点作用域'),
      compact: true,
      isDirty: () => nextDeptId !== initialDeptId,
      build: (close) => ({
        body: [
          missingDept
            ? callout('warn', tf('该执行节点原绑定的部门（{id}）已被删除，导致无法领取部门任务；请重新选择有效部门或调整为全组织共享。', { id: runner.department_id ?? '' }))
            : null,
          h('p', {}, tf('调整执行节点「{name}」的任务作用域。', { name: runner.name })),
          field(t('作用域'), deptSelect, t('选择全组织共享或绑定至指定部门（含子部门）'), deptErr),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (ev) => {
              if (missingDept && nextDeptId === runner.department_id) {
                setFieldError(deptSelect, deptErr, t('原部门已删除，请重新选择有效部门或全组织共享'))
                deptSelect.focus()
                return
              }
              setFieldError(deptSelect, deptErr, '')
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                await api('PATCH', `/admin/api/runners/${encodeURIComponent(runner.id)}`, {
                  departmentId: nextDeptId || null,
                })
                toast(t('节点作用域已更新'))
                close(true)
                await ctx.refresh()
              })
            },
          }),
        ],
      }),
    })
  }

  const changeRunnerStatus = async (runner: RunnerRecord, status: 'active' | 'disabled' | 'revoked'): Promise<void> => {
    if (status === 'revoked') {
      const ok = await confirmAction({
        title: t('吊销执行节点'),
        text: tf('吊销后节点「{name}」将无法继续领取任务，且不可恢复。是否继续？', { name: runner.name }),
        confirmLabel: t('确认吊销'),
        danger: true,
      })
      if (!ok) return
    }
    await api('PATCH', `/admin/api/runners/${encodeURIComponent(runner.id)}`, { status })
    toast(status === 'revoked' ? t('节点已吊销') : status === 'active' ? t('节点已启用') : t('节点已停用'))
    await ctx.refresh()
  }

  const revokeToken = async (tok: RunnerTokenRecord): Promise<void> => {
    const ok = await confirmAction({
      title: t('撤销注册令牌'),
      text: tf('撤销后令牌「{name}」将无法再用于新节点注册。', { name: tok.name }),
      confirmLabel: t('确认撤销'),
      danger: true,
    })
    if (!ok) return
    await api('DELETE', `/admin/api/runners/tokens/${encodeURIComponent(tok.id)}`)
    toast(t('注册令牌已撤销'))
    await ctx.refresh()
  }

  const runnerStatusBadge = (row: RunnerRecord): HTMLElement => {
    if (row.status === 'revoked') return badge(t('已吊销'), 'bad')
    if (row.status === 'disabled') return badge(t('已停用'), 'warn')
    if (row.online === true) return badge(t('在线'), 'ok')
    return h('div', { class: 'title-line' },
      badge(t('活跃'), 'ok'),
      badge(t('离线'), 'warn'))
  }

  const activeNonRevoked = data.runners.filter((r) => r.status !== 'revoked')
  const onlineCount = data.onlineCount ?? activeNonRevoked.filter((r) => r.online === true).length
  const totalActiveRuns = activeNonRevoked.reduce((sum, r) => sum + (r.activeRuns ?? 0), 0)
  const validTokensCount = data.tokens.filter((tok) => (
    tok.revoked_at === null
    && !isTokenExhausted(tok)
    && (tok.expires_at === null || tok.expires_at > Date.now())
  )).length

  const kpis = h('div', { class: 'kpis' },
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('在线执行节点')), h('div', { class: 'kpi-value num' }, String(onlineCount))),
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('已注册节点')), h('div', { class: 'kpi-value num' }, String(activeNonRevoked.length))),
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('有效注册令牌')), h('div', { class: 'kpi-value num' }, String(validTokensCount))),
    h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t('执行中任务')), h('div', { class: 'kpi-value num' }, String(totalActiveRuns))))

  const renderScopeCell = (row: { department_id: string | null; departmentName?: string | null; departmentMissing?: boolean }): HTMLElement | string => {
    if (isMissingDept(row)) {
      return h('div', {},
        badge(t('部门绑定已失效'), 'bad'),
        h('div', { class: 'cell-sub mono' }, row.department_id ?? ''))
    }
    return row.departmentName ?? t('全组织共享')
  }

  const missingDeptRunnersCount = activeNonRevoked.filter((r) => isMissingDept(r)).length
  const missingDeptTokensCount = data.tokens.filter((tok) => (
    tok.revoked_at === null
    && !isTokenExhausted(tok)
    && (tok.expires_at === null || tok.expires_at > Date.now())
    && isMissingDept(tok)
  )).length

  const runnersTable = table<RunnerRecord>(
    [
      {
        label: t('节点名称'),
        cell: (row) => h('div', {},
          h('div', { class: 'cell-title' }, row.name),
          h('div', { class: 'cell-sub mono' }, row.id)),
      },
      { label: t('作用域'), cell: (row) => renderScopeCell(row) },
      {
        label: t('节点标签'),
        cell: (row) => row.labels.length > 0
          ? h('div', { class: 'title-line' }, row.labels.map((lb) => badge(lb, 'plain')))
          : '—',
      },
      {
        label: t('并发'),
        cell: (row) => h('span', { class: 'num' }, `${String(row.activeRuns ?? 0)} / ${String(row.max_concurrency)}`),
      },
      { label: t('节点版本'), cell: (row) => h('span', { class: 'mono' }, row.version ?? '—') },
      { label: t('最近心跳'), className: 'num', cell: (row) => row.last_seen_at ? timeCell(row.last_seen_at) : t('从未上线') },
      { label: t('状态'), cell: (row) => runnerStatusBadge(row) },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => {
          if (row.status === 'revoked') return '—'
          const btns = []
          if (canSys) {
            btns.push(button(t('调整作用域'), {
              kind: 'small',
              onclick: () => openScopeDialog(row),
            }))
            btns.push(button(row.status === 'active' ? t('停用') : t('恢复启用'), {
              kind: 'small',
              onclick: (ev) => {
                void busy(ev.currentTarget as HTMLButtonElement, () => changeRunnerStatus(row, row.status === 'active' ? 'disabled' : 'active'))
              },
            }))
          }
          if (canRevoke) {
            btns.push(button(t('吊销'), {
              kind: 'small danger-outline',
              onclick: (ev) => {
                void busy(ev.currentTarget as HTMLButtonElement, () => changeRunnerStatus(row, 'revoked'))
              },
            }))
          }
          return btns.length > 0 ? h('div', { class: 'row-actions' }, btns) : '—'
        },
      },
    ],
    data.runners,
    {
      emptyState: empty({
        iconName: 'terminal',
        title: t('暂无已注册执行节点'),
        text: t('点击「接入执行节点」生成一键命令，在目标主机或容器内启动后自动上线'),
        action: canSys ? button(t('接入执行节点'), { iconName: 'plus', onclick: openCreateToken }) : null,
      }),
    },
  )

  const tokensTable = table<RunnerTokenRecord>(
    [
      { label: t('令牌名称'), cell: (row) => row.name },
      { label: t('作用域'), cell: (row) => renderScopeCell(row) },
      {
        label: t('节点标签'),
        cell: (row) => row.labels.length > 0
          ? h('div', { class: 'title-line' }, row.labels.map((lb) => badge(lb, 'plain')))
          : '—',
      },
      {
        label: t('使用情况'),
        cell: (row) => h('span', { class: 'num' }, row.max_uses !== null ? `${row.used_count} / ${row.max_uses}` : String(row.used_count)),
      },
      {
        label: t('状态'),
        cell: (row) => row.revoked_at !== null
          ? badge(t('已撤销'), 'bad')
          : isTokenExhausted(row)
            ? badge(t('已用尽'), 'plain')
            : row.expires_at !== null && row.expires_at <= Date.now()
              ? badge(t('已过期'), 'warn')
              : badge(t('有效'), 'ok'),
      },
      { label: t('创建时间'), className: 'num', cell: (row) => timeCell(row.created_at) },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => canSys && row.revoked_at === null
          ? button(t('撤销'), {
            kind: 'small danger-outline',
            onclick: (ev) => { void busy(ev.currentTarget as HTMLButtonElement, () => revokeToken(row)) },
          })
          : '—',
      },
    ],
    data.tokens,
    {
      emptyState: empty({
        iconName: 'key',
        title: t('暂无注册令牌'),
        text: t('点击「接入执行节点」后会自动生成一次性注册令牌'),
        action: canSys ? button(t('接入执行节点'), { iconName: 'plus', onclick: openCreateToken }) : null,
      }),
    },
  )

  const roleBanner = !canRevoke
    ? readOnlyBanner(t('当前角色仅可只读查看执行节点与注册令牌'))
    : !canSys
      ? readOnlyBanner(t('安全保密管理员可查看节点并在紧急情况下吊销节点；签发令牌与启停节点需由系统管理员操作'))
      : null

  const offlineGuidance = canSys && onlineCount === 0 && validTokensCount > 0
    ? callout('warn', t('已签发有效注册令牌，但当前尚无在线执行节点。定时任务会一直处于排队状态，请在目标主机或 Docker 宿主机运行节点接入命令并确认心跳上线。'))
    : null

  const missingDeptGuidance = missingDeptRunnersCount > 0 || missingDeptTokensCount > 0
    ? callout('warn', canSys
      ? tf('检测到 {runners} 台执行节点、{tokens} 个有效注册令牌绑定的部门已删除，关联的部门任务可能静默滞留；请点击「调整作用域」重新归属部门或撤销失效令牌。', {
        runners: missingDeptRunnersCount,
        tokens: missingDeptTokensCount,
      })
      : tf('检测到 {runners} 台执行节点、{tokens} 个有效注册令牌绑定的部门已删除，关联的部门任务可能静默滞留；请联系系统管理员调整作用域或撤销失效令牌。', {
        runners: missingDeptRunnersCount,
        tokens: missingDeptTokensCount,
      }))
    : null

  const tokensDetails = h('details', {
    class: 'schedule-advanced',
    ...((validTokensCount > 0 && onlineCount === 0) || missingDeptTokensCount > 0 ? { open: '' } : {}),
  },
  h('summary', { class: 'schedule-advanced-summary' }, tf('注册令牌管理（有效 {valid} / 共 {total}）', { valid: validTokensCount, total: data.tokens.length })),
  h('div', { class: 'runner-tokens-body' }, tokensTable))

  ctx.render([{ label: t('执行资源') }], [
    pageHead({
      title: t('执行资源'),
      actions: [
        button(t('刷新'), { iconName: 'refresh', onclick: () => { void ctx.refresh() } }),
        ...(canSys ? [button(t('接入执行节点'), { kind: 'primary', iconName: 'plus', onclick: openCreateToken })] : []),
      ],
    }),
    executionResourcesNavTabs('runners'),
    kpis,
    missingDeptGuidance,
    offlineGuidance,
    roleBanner,
    panel({ title: t('已注册节点'), body: runnersTable, flush: true }),
    tokensDetails,
  ].filter(Boolean))
}
