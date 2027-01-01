# 架构决策记录（ADR）

记录以后很难改的决定：当时为什么这么选，放弃了什么。新决定追加编号，旧决定被推翻时在原文里标注「已被 ADR-xxxx 取代」，不删除。

| 编号 | 决定 |
|---|---|
| [0001](0001-one-binary-enterprise-mode.md) | 同一个安装包，按企业配置切换企业模式 |
| [0002](0002-desired-state-reconciliation.md) | 期望状态文档 + 客户端对账，文件与服务端共用一套 |
| [0003](0003-signatures-and-device-proof.md) | 组织签名、密钥固定与设备证明 |
| [0004](0004-hard-and-soft-controls.md) | 硬管控在网关，软管控在客户端 |
| [0005](0005-portable-storage-tenant-id.md) | 可移植 SQL、全表 `tenant_id`、单仓库 monorepo |
| [0006](0006-open-source-apache.md) | （已停用）历史开源许可证记录（已被 `2.1.1` `LICENSE` DSMatrix 开源许可证取代） |
| [0007](0007-paid-support.md) | （已停用）历史技术支持模式记录（已被 `2.1.1` `LICENSE` 商业授权模型取代） |
| [0008](0008-identity-sources.md) | 身份源：飞书、钉钉、企业微信、OIDC 的登录与通讯录同步用同一个模型 |
| [0009](0009-join-from-settings.md) | 员工从客户端设置加入组织：先登录，再拿组织公钥 |
| [0010](0010-agent-runtime-pack.md) | Agent 离线运行时包（Python + 办公库；2.0/2.2 演进为四平台扩展 `primary-runtime`） |
| [0011](0011-ai-native-control-plane-and-console-copilot.md) | AI-Native 控制面变更集、零模型接触密钥注入与控制台原生配置整栏（提议中） |

0001–0005、0008–0010 在 2.x 有修订；0006、0007 已停用，见各文说明。
