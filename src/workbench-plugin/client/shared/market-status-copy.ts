/** Pure function shared by the settings page and injected connection card. */
export interface MarketInstallationStatusInput {
  mode?: string
  bundledMarketEnabled?: boolean
  marketRestartAvailable?: boolean
  bundledMarketInstallation?: {
    state: 'unknown' | 'missing' | 'incomplete' | 'registered' | 'unregistered'
    version?: string
    owned: boolean
    uninstalled?: boolean
    disabledInProfile?: boolean
  }
}

export function formatMarketInstallationStatus(status: MarketInstallationStatusInput, chinese: boolean): string {
  const m = status.bundledMarketInstallation
  let line: string
  if (m === undefined || m.state === 'unknown') {
    line = chinese ? '正在检测安装状态。' : 'Checking installation status.'
  } else if (m.state === 'missing') {
    line = chinese ? '未安装。' : 'Not installed.'
  } else if (m.state === 'incomplete') {
    line = chinese ? '安装不完整。' : 'Installation is incomplete.'
  } else {
    const ver = m.version !== undefined && m.version !== '' ? ' v' + m.version : ''
    line = m.state === 'unregistered'
      ? (chinese ? `已安装${ver}（未启用）。` : `Installed${ver} (not enabled).`)
      : (chinese ? `已安装${ver}。` : `Installed${ver}.`)
  }
  if (status.mode !== 'local' && status.marketRestartAvailable !== true) {
    line += chinese
      ? ' 当前连接的是外部服务，修改后将在下次本地启动时生效。'
      : ' Connected to an external service; changes apply on the next local launch.'
  } else if (status.bundledMarketEnabled !== true) {
    line += (m !== undefined && m.state === 'registered' && !m.owned)
      ? (chinese ? ' 已关闭自动启用，但保留你手动安装的版本。' : ' Auto-enable is off; your manually installed copy is kept.')
      : (chinese
        ? ' 已停用，重启客户端后生效。'
        : ' Disabled. Takes effect after restarting the app.')
  } else if (m?.disabledInProfile === true) {
    line += chinese
      ? ' 当前已在插件管理中停用，如需使用请在插件页重新开启。'
      : ' Disabled in Plugins. Turn it back on in Plugins when needed.'
  } else if (m !== undefined && ((m.state === 'incomplete' && !m.owned) || (m.state === 'unregistered' && !m.owned))) {
    line += chinese
      ? ' 检测到手动安装的旧版本，请先在插件管理中卸载后再重启客户端。'
      : ' A manual copy is blocking setup. Remove it in Plugins, then restart the app.'
  } else if (m?.uninstalled === true) {
    line += chinese
      ? ' 已从插件管理卸载，可在插件页重新安装，或关闭再开启此开关恢复。'
      : ' Uninstalled in Plugins. Reinstall it there, or toggle this switch off and on to restore.'
  } else if (m !== undefined && m.state !== 'registered' && m.state !== 'unknown') {
    line += chinese
      ? ' 重启客户端后将自动恢复内置插件市场。'
      : ' The built-in plugin market will be restored after restarting the app.'
  }
  return line
}
