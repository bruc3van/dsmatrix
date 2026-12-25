/**
 * Employee-facing labels for denied tool IDs.
 * Keep this function self-contained: the standalone settings script serialises it.
 */
export function formatDeniedTools(tools: readonly string[], chinese: boolean): string {
  const map: Record<string, [string, string]> = {
    bash: ['运行终端命令', 'Run terminal commands'],
    pwsh: ['PowerShell', 'PowerShell'],
    run_code: ['运行代码', 'Run code'],
    terminal_open: ['终端会话', 'Terminal sessions'],
    terminal_send: ['终端会话', 'Terminal sessions'],
    terminal_read: ['终端会话', 'Terminal sessions'],
    terminal_signal: ['终端会话', 'Terminal sessions'],
    terminal_close: ['终端会话', 'Terminal sessions'],
    terminal_list: ['终端会话', 'Terminal sessions'],
    write: ['写入文件', 'Write files'],
    edit: ['编辑文件', 'Edit files'],
    str_replace_editor: ['编辑文件', 'Edit files'],
    apply_patch: ['修改代码文件', 'Modify code files'],
    web_fetch: ['打开网页', 'Fetch web pages'],
    web_search: ['网页搜索', 'Web search'],
    computer_use: ['操控电脑屏幕', 'Computer control'],
    browser_use: ['操控浏览器', 'Browser automation'],
    subagent: ['子智能体', 'Subagents'],
    subagent_fork: ['子智能体', 'Subagents'],
    workflow: ['工作流', 'Workflows'],
  }
  const seen = new Set<string>()
  const labels: string[] = []
  for (const id of tools) {
    const entry = map[id]
    const label = entry === undefined ? id : (chinese ? entry[0] : entry[1])
    if (seen.has(label)) continue
    seen.add(label)
    labels.push(label)
  }
  return labels.join(chinese ? '、' : ', ')
}
