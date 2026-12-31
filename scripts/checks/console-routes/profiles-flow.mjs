import assert from 'node:assert/strict'

export async function verifyProfileCloneApi({ apiJson, base, adminCookie, memberId }) {
  // POST /admin/api/profiles must reject masked MCP placeholder secrets (P0-1).
  const maskedCreate = await apiJson(base, adminCookie, 'POST', '/admin/api/profiles', {
    name: '掩码拒绝校验场景包',
    spec: { mcp: [{ name: 'inline-secret-mcp', transport: 'streamable-http', url: 'https://mcp.example.com/rpc', headers: { Authorization: '••••••' } }] },
  })
  assert.equal(maskedCreate.status, 400, 'creating profile with masked MCP secret must be rejected')
  assert.equal(maskedCreate.json.error, 'masked_mcp_secret')

  // POST /admin/api/profiles/:id/clone preserves real unredacted inline MCP credentials end-to-end.
  const secretSource = await apiJson(base, adminCookie, 'POST', '/admin/api/profiles', {
    name: '内嵌凭据源场景包',
    spec: { mcp: [{ name: 'inline-secret-mcp', transport: 'streamable-http', url: 'https://mcp.example.com/rpc', headers: { Authorization: 'Bearer real-secret-token-123' } }] },
  })
  assert.equal(secretSource.status, 200)
  const clonedProfile = await apiJson(base, adminCookie, 'POST', `/admin/api/profiles/${secretSource.json.id}/clone`, {
    name: '内嵌凭据克隆场景包',
    description: '验证克隆保留内嵌 MCP 凭据',
  })
  assert.equal(clonedProfile.status, 200)
  const cloneBind = await apiJson(base, adminCookie, 'POST', '/admin/api/bindings', {
    profileId: clonedProfile.json.id,
    targetType: 'user',
    targetId: memberId,
  })
  assert.equal(cloneBind.status, 200)
  const cloneDesired = await apiJson(base, adminCookie, 'GET', `/admin/api/users/${memberId}/desired-state`)
  assert.equal(cloneDesired.status, 200)
  assert.ok(
    (cloneDesired.json.mcp ?? []).some(srv => srv.name === 'inline-secret-mcp' && srv.url === 'https://mcp.example.com/rpc'),
    'cloned profile must preserve inline MCP server without masked-secret drop in desired-state',
  )
  await apiJson(base, adminCookie, 'DELETE', `/admin/api/bindings/${cloneBind.json.id}`)
  await apiJson(base, adminCookie, 'POST', `/admin/api/profiles/${secretSource.json.id}/archive`, {})
  return { unassignedProfileId: clonedProfile.json.id }
}

export async function verifyProfileDetailPage({ page, svcId, unassignedProfileId }) {
  await page.locator('.tabs a', { hasText: '能力配置' }).waitFor()
  await page.locator('.tabs a', { hasText: '权限与安全' }).waitFor()
  await page.locator('.tabs a', { hasText: '分配与生效' }).waitFor()
  await page.locator('.tabs a', { hasText: '版本与运维' }).waitFor()
  const nameEditBtn = page.getByRole('button', { name: '编辑名称', exact: true })
  await nameEditBtn.click()
  const dlg = page.getByRole('dialog', { name: '编辑名称与说明' })
  await dlg.waitFor()
  const nameInput = dlg.getByLabel('名称', { exact: true })
  const prevName = await nameInput.inputValue()
  await nameInput.fill(prevName + '（草稿）')
  await dlg.getByRole('button', { name: '确定', exact: true }).click()
  await dlg.waitFor({ state: 'detached' })
  const savebar = page.locator('.savebar')
  await savebar.waitFor({ state: 'visible' })
  const dockMetrics = await savebar.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const sidebarRight = document.querySelector('aside.sidebar')?.getBoundingClientRect().right ?? 0
    return { width: rect.width, bottomGap: window.innerHeight - rect.bottom, sidebarRight, innerWidth: window.innerWidth }
  })
  assert.ok(dockMetrics.bottomGap >= 8, `savebar must float above viewport bottom, got gap=${dockMetrics.bottomGap}`)
  assert.ok(dockMetrics.width < dockMetrics.innerWidth - dockMetrics.sidebarRight, `savebar must be compact floating dock, got width=${dockMetrics.width}`)
  await page.locator('.page-head .badge', { hasText: '未保存' }).waitFor({ state: 'visible' })
  await savebar.getByRole('button', { name: /查看变更/ }).click()
  const diffDlg = page.getByRole('dialog', { name: /未保存的变更/ })
  await diffDlg.waitFor()
  await diffDlg.getByText(/名称：研发标准场景包 → 研发标准场景包（草稿）/).waitFor()
  await diffDlg.locator('.dialog-foot').getByRole('button', { name: '关闭', exact: true }).click()
  await diffDlg.waitFor({ state: 'detached' })
  await savebar.getByRole('button', { name: '放弃修改', exact: true }).click()
  await savebar.waitFor({ state: 'hidden' })
  await page.locator('.tabs a', { hasText: '分配与生效' }).click()
  await page.getByRole('button', { name: '预览成员生效', exact: true }).click()
  const previewDlg = page.getByRole('dialog', { name: /成员最终生效预览/ })
  await previewDlg.waitFor()
  await previewDlg.getByText('合并后权限', { exact: true }).waitFor()
  assert.equal(await previewDlg.getByText('当前合并配置禁用了联网工具，云端隔离浏览器已被自动停用').count(), 0, 'browser pool warning must not false-fire when disabled')
  await previewDlg.locator('.dialog-foot').getByRole('button', { name: '关闭', exact: true }).click()
  await previewDlg.waitFor({ state: 'detached' })
  await page.locator('.tabs a', { hasText: '版本与运维' }).click()
  await page.getByRole('heading', { name: '版本历史', exact: true }).waitFor()

  // Verify unassigned cloned profile: preview drawer service-account link & archive -> restore draft isolation (P1-5, P1-8).
  await page.evaluate((id) => { location.hash = `#/profiles/${id}/assign` }, unassignedProfileId)
  await page.getByRole('heading', { name: '内嵌凭据克隆场景包', exact: true }).waitFor()
  await page.getByRole('button', { name: '预览成员生效', exact: true }).click()
  const svcPreviewDlg = page.getByRole('dialog', { name: /成员最终生效预览/ })
  await svcPreviewDlg.waitFor()
  await svcPreviewDlg.getByLabel('选择成员', { exact: true }).selectOption(svcId)
  await svcPreviewDlg.locator('a[href="#/service-accounts"]', { hasText: '前往服务账号 ↗' }).waitFor()
  await svcPreviewDlg.locator('.dialog-foot').getByRole('button', { name: '关闭', exact: true }).click()
  await svcPreviewDlg.waitFor({ state: 'detached' })

  await page.getByRole('button', { name: '编辑名称', exact: true }).click()
  const draftDlg = page.getByRole('dialog', { name: '编辑名称与说明' })
  await draftDlg.waitFor()
  await draftDlg.getByLabel('说明', { exact: true }).fill('归档前临时草稿')
  await draftDlg.getByRole('button', { name: '确定', exact: true }).click()
  await draftDlg.waitFor({ state: 'detached' })
  await savebar.waitFor({ state: 'visible' })
  await page.getByRole('button', { name: '归档', exact: true }).click()
  const archDlg = page.getByRole('dialog', { name: /归档「/ })
  await archDlg.waitFor()
  await archDlg.locator('.dialog-foot').getByRole('button', { name: '归档', exact: true }).click()
  await archDlg.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '恢复场景包', exact: true }).click()
  await page.getByRole('button', { name: '编辑名称', exact: true }).waitFor()
  await savebar.waitFor({ state: 'hidden' })
  // Archive back so list remains clean for downstream assertions.
  await page.getByRole('button', { name: '归档', exact: true }).click()
  const reArchDlg = page.getByRole('dialog', { name: /归档「/ })
  await reArchDlg.waitFor()
  await reArchDlg.locator('.dialog-foot').getByRole('button', { name: '归档', exact: true }).click()
  await reArchDlg.waitFor({ state: 'detached' })
}
