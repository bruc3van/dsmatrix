import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { PRO_IPC } from './ipc-channels.ts'

function subscribeChannel<T>(channel: string, listener: (payload: T) => void): () => void {
  const handle = (_event: IpcRendererEvent, payload: T): void => {
    listener(payload)
  }
  ipcRenderer.on(channel, handle)
  return () => {
    ipcRenderer.off(channel, handle)
  }
}

export function installProPreload(): void {
  contextBridge.exposeInMainWorld('desktop', {
    platform: process.platform,
    versions: {
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
    },
    connection: {
      restart: () => ipcRenderer.invoke(PRO_IPC.connectionRestart),
      getStatus: () => ipcRenderer.invoke(PRO_IPC.connectionStatusGet),
      enterpriseAction: (action: string) => ipcRenderer.invoke(PRO_IPC.enterpriseAction, action),
      previewJoinOrganisation: (server: string) => ipcRenderer.invoke(PRO_IPC.enterpriseJoinPreview, server),
      joinOrganisation: (server: string, options?: { confirmed?: boolean; confirmationToken?: string }) => ipcRenderer.invoke(PRO_IPC.enterpriseJoin, server, options),
      enterpriseSkills: () => ipcRenderer.invoke(PRO_IPC.enterpriseSkills),
      setEnterpriseSkill: (skill: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseSetSkill, skill),
      enterpriseMcps: () => ipcRenderer.invoke(PRO_IPC.enterpriseMcps),
      setEnterpriseMcp: (mcp: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseSetMcp, mcp),
      enterprisePlugins: () => ipcRenderer.invoke(PRO_IPC.enterprisePlugins),
      installEnterprisePlugin: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseInstallPlugin, payload),
      removeEnterprisePlugin: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseRemovePlugin, payload),
      installAllEnterprisePlugins: () => ipcRenderer.invoke(PRO_IPC.enterpriseInstallAllPlugins),
      enterpriseQuotas: () => ipcRenderer.invoke(PRO_IPC.enterpriseQuotas),
      enterpriseAccount: () => ipcRenderer.invoke(PRO_IPC.enterpriseAccount),
      enterpriseSessions: (options?: { deviceId?: string; limit?: number }) => ipcRenderer.invoke(PRO_IPC.enterpriseSessions, options),
      enterprisePreferences: () => ipcRenderer.invoke(PRO_IPC.enterprisePreferences),
      revokeEnterpriseDevice: (id: string) => ipcRenderer.invoke(PRO_IPC.enterpriseRevokeDevice, id),
      changeEnterprisePassword: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseChangePassword, payload),
      enterpriseSkillSubmissions: () => ipcRenderer.invoke(PRO_IPC.enterpriseSkillSubmissions),
      submitEnterpriseSkill: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseSubmitSkill, payload),
      withdrawEnterpriseSkillSubmission: (id: string) => ipcRenderer.invoke(PRO_IPC.enterpriseWithdrawSkillSubmission, id),
      enterpriseComputerNodes: () => ipcRenderer.invoke(PRO_IPC.enterpriseComputerNodes),
      enterpriseWorkspace: () => ipcRenderer.invoke(PRO_IPC.enterpriseWorkspaceGet),
      enterprisePersonalIm: () => ipcRenderer.invoke(PRO_IPC.enterprisePersonalImGet),
      createEnterpriseImBindCode: (provider: string, accountId?: string) => ipcRenderer.invoke(PRO_IPC.enterpriseImBindCodeCreate, provider, accountId),
      startEnterpriseWeixinQr: () => ipcRenderer.invoke(PRO_IPC.enterpriseWeixinQrStart),
      pollEnterpriseWeixinQr: (qrId: string) => ipcRenderer.invoke(PRO_IPC.enterpriseWeixinQrPoll, qrId),
      unbindEnterpriseImAccount: (accountId: string) => ipcRenderer.invoke(PRO_IPC.enterpriseImAccountUnbind, accountId),
      enterpriseSchedules: (options?: { cursor?: string; limit?: number; sourceDeviceId?: string }) => ipcRenderer.invoke(PRO_IPC.enterpriseSchedules, options),
      setEnterpriseNodeMode: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseSetNodeMode, payload),
      enterpriseRuns: (status?: string, options?: { cursor?: string; ownedCursor?: string; limit?: number }) => ipcRenderer.invoke(PRO_IPC.enterpriseRuns, status, options),
      enterpriseRunDetail: (runId: string, options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string }) => ipcRenderer.invoke(PRO_IPC.enterpriseRunDetail, runId, options),
      createEnterpriseRun: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseCreateRun, payload),
      cancelEnterpriseRun: (runId: string, reason?: string) => ipcRenderer.invoke(PRO_IPC.enterpriseCancelRun, runId, reason),
      enterpriseApprovals: (status?: string, options?: { cursor?: string; limit?: number; sort?: 'created_desc' | 'expires_asc' }) => ipcRenderer.invoke(PRO_IPC.enterpriseApprovals, status, options),
      decideEnterpriseApproval: (id: string, payload: unknown) => ipcRenderer.invoke(PRO_IPC.enterpriseDecideApproval, id, payload),
      enterpriseApprovalScreenshot: (id: string) => ipcRenderer.invoke(PRO_IPC.enterpriseApprovalScreenshot, id),
      openEnterpriseTakeoverVnc: (approvalId: string) => ipcRenderer.invoke(PRO_IPC.enterpriseOpenTakeoverVnc, approvalId),
      downloadEnterpriseRunArtifact: (artifactId: string, suggestedName?: string) => ipcRenderer.invoke(PRO_IPC.enterpriseDownloadRunArtifact, artifactId, suggestedName),
      triggerEnterpriseEmergencyStop: () => ipcRenderer.invoke(PRO_IPC.enterpriseEmergencyStop),
      setNetworkProxy: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.connectionSetNetworkProxy, payload),
      setPluginRegistry: (payload: unknown) => ipcRenderer.invoke(PRO_IPC.connectionSetPluginRegistry, payload),
      setBundledMarketEnabled: (enabled: boolean) => ipcRenderer.invoke(PRO_IPC.connectionSetBundledMarket, enabled),
      setTrayIconEnabled: (enabled: boolean) => ipcRenderer.invoke(PRO_IPC.connectionSetTrayIcon, enabled),
      getLegacyImportInfo: () => ipcRenderer.invoke(PRO_IPC.connectionGetLegacyImportInfo),
      requestLegacyImport: (options?: { sourceDataDir?: string }) => ipcRenderer.invoke(PRO_IPC.connectionRequestLegacyImport, options),
      dismissRemovedPlugins: () => ipcRenderer.invoke(PRO_IPC.connectionDismissRemovedPlugins),
      subscribe: (listener: (status: unknown) => void) => subscribeChannel(PRO_IPC.connectionStatusChanged, listener),
    },
    agentRuntime: {
      setSource: (source: 'auto' | 'bundled', options?: { confirmInPage?: boolean }) => ipcRenderer.invoke(PRO_IPC.agentRuntimeSetSource, source, options),
      importZip: () => ipcRenderer.invoke(PRO_IPC.agentRuntimeImportZip),
      installBuiltin: () => ipcRenderer.invoke(PRO_IPC.agentRuntimeInstallBuiltin),
      recheck: () => ipcRenderer.invoke(PRO_IPC.agentRuntimeRecheck),
      repair: () => ipcRenderer.invoke(PRO_IPC.agentRuntimeRepair),
      remove: () => ipcRenderer.invoke(PRO_IPC.agentRuntimeRemove),
      cleanupLegacy: () => ipcRenderer.invoke(PRO_IPC.agentRuntimeCleanupLegacy),
      copyInfo: () => ipcRenderer.invoke(PRO_IPC.agentRuntimeCopyInfo),
    },
    diagnostics: {
      preview: (options?: unknown) => ipcRenderer.invoke(PRO_IPC.diagnosticsPreview, options),
      copySummary: (options?: unknown) => ipcRenderer.invoke(PRO_IPC.diagnosticsCopySummary, options),
      exportBundle: (options?: unknown) => ipcRenderer.invoke(PRO_IPC.diagnosticsExportBundle, options),
    },
    security: {
      getState: () => ipcRenderer.invoke(PRO_IPC.securityGetState),
      updateLocal: (patch: unknown) => ipcRenderer.invoke(PRO_IPC.securityUpdateLocal, patch),
      clearLocalAudit: () => ipcRenderer.invoke(PRO_IPC.securityClearLocalAudit),
    },
    update: {
      getStatus: () => ipcRenderer.invoke(PRO_IPC.updateGetStatus),
      check: () => ipcRenderer.invoke(PRO_IPC.updateCheck),
      install: () => ipcRenderer.invoke(PRO_IPC.updateInstall),
      dismiss: () => ipcRenderer.invoke(PRO_IPC.updateDismiss),
      subscribe: (listener: (state: unknown) => void) => subscribeChannel(PRO_IPC.updateStatusChanged, listener),
    },
    workbench: {
      notifyMounted: (info: { mounted: boolean; hasSidebar?: boolean }) => {
        ipcRenderer.send(PRO_IPC.workbenchMounted, info)
      },
      onNavigate: (listener: (payload: unknown) => void) => subscribeChannel(PRO_IPC.workbenchNavigate, listener),
    },
    openConnectionSettings: () => {
      ipcRenderer.send(PRO_IPC.workbenchOpenSettings)
    },
  })
}
