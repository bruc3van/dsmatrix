/**
 * Build the GitHub Release body for an independent Management Server & Console
 * release (`console-v*`) from `apps/console/CHANGELOG.md`.
 *
 * Usage:
 *   node scripts/write-console-release-notes.mjs \
 *     --version 1.1.0 \
 *     --changelog apps/console/CHANGELOG.md \
 *     --out release-notes.md \
 *     [--image ghcr.io/bruc3van/dsmatrix-server]
 *
 * @module desktop/scripts/write-console-release-notes
 */

import { readFileSync, writeFileSync } from 'node:fs'

const args = parseArgs(process.argv.slice(2))
const version = (args.version ?? '').replace(/^(?:console-)?v/i, '')
const changelogPath = args.changelog ?? 'apps/console/CHANGELOG.md'
const out = args.out
const image = (args.image ?? 'ghcr.io/bruc3van/dsmatrix-server').replace(/\/+$/, '')

if (version === '' || out === undefined) {
  throw new Error('usage: write-console-release-notes.mjs --version <version> --out <file> [--changelog apps/console/CHANGELOG.md] [--image <repo>]')
}
if (!/\/dsmatrix-server$/u.test(image)) {
  throw new Error(`--image must end with "/dsmatrix-server", got: ${image}`)
}
const imagePrefix = image.replace(/\/dsmatrix-server$/u, '/')

const changes = extractVersionSection(readFileSync(changelogPath, 'utf8'), version)
const body = `> **管理控制台与服务端独立发布 / Independent Console & Server release：** 控制台与服务端采用独立版本号（\`console-v*\`）与更新日志维护，与桌面客户端（\`v*\`）解耦并通过协议版本向后兼容。

## 版本变更

${changes}

## 部署与升级

### 方式一：源码 Docker Compose 构建（推荐）

\`\`\`bash
git fetch --tags
git checkout console-v${version}
docker compose -f deploy/docker-compose.yml up -d --build server
\`\`\`

### 方式二：拉取预构建多架构镜像（支持 \`linux/amd64\` 与 \`linux/arm64\`）

在 \`deploy/.env\` 中配置预构建镜像前缀与版本标签后直接拉取启动（免本地编译）：

\`\`\`bash
# deploy/.env
DSMATRIX_IMAGE_PREFIX=${imagePrefix}
DSMATRIX_IMAGE_TAG=${version}
\`\`\`

\`\`\`bash
# 核心服务（管理服务端 + PostgreSQL）
docker compose -f deploy/docker-compose.yml pull
docker compose -f deploy/docker-compose.yml up -d --no-build

# 可选：同时启用云端工作区、隔离浏览器、无头执行节点与 IM 长连接网关时额外拉取对应镜像并启动
docker compose -f deploy/docker-compose.yml --profile web --profile browser --profile runner --profile im pull
docker pull ${imagePrefix}dsmatrix-web:${version}
docker pull ${imagePrefix}dsmatrix-virtual-desktop:${version}
docker compose -f deploy/docker-compose.yml --profile web --profile browser --profile runner --profile im up -d --no-build
\`\`\`

### 方式三：离线归档包部署（纯内网 / 无外网镜像拉取环境）

直接从本 Release 附件下载对应架构的离线归档包与 \`SHA256SUMS.txt\`（支持 \`linux/amd64\` 与 \`linux/arm64\`）：

- \`DSMatrix-Server-${version}-linux-amd64-offline.tar.gz\`
- \`DSMatrix-Server-${version}-linux-arm64-offline.tar.gz\`

\`\`\`bash
# 1. 校验归档包完整性（以 amd64 为例）
grep "DSMatrix-Server-${version}-linux-amd64-offline.tar.gz" SHA256SUMS.txt | sha256sum -c -

# 2. 解压并导入全部离线镜像
tar -xzf DSMatrix-Server-${version}-linux-amd64-offline.tar.gz
cd DSMatrix-Server-${version}-linux-amd64-offline
docker load -i images.tar

# 3. 初始化 .env 并启动（离线包默认启用 DSMATRIX_OUTBOUND_POLICY=intranet）
cp .env.example .env
# 编辑 .env 填入 DSMATRIX_PUBLIC_URL、DSMATRIX_SERVER_SECRET 与 POSTGRES_PASSWORD
docker compose up -d --no-build --pull never --wait
\`\`\`

> 升级服务端不会改动 PostgreSQL 数据卷，启动时会自动执行增量数据库迁移；如未改动桌面端协议，员工无需强制重装客户端。
`

writeFileSync(out, body)
console.log('wrote ' + out + ' from ' + changelogPath + ' ' + version)

function extractVersionSection(changelog, requestedVersion) {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n')
  const escaped = requestedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const heading = new RegExp('^##\\s+\\[?' + escaped + '\\]?(?:\\s+-\\s+.*|\\s*（.*）)?\\s*$')
  const start = lines.findIndex(line => heading.test(line.trim()))
  if (start < 0) throw new Error('CHANGELOG has no section for version ' + requestedVersion)
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index] ?? '')) {
      end = index
      break
    }
  }
  const section = lines.slice(start + 1, end).join('\n').trim()
  if (section === '') throw new Error('CHANGELOG section is empty for version ' + requestedVersion)
  return section
}

function parseArgs(argv) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? ''
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      parsed[key] = '1'
      continue
    }
    parsed[key] = value
    index += 1
  }
  return parsed
}
