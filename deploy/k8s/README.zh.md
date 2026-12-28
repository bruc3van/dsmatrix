# DSMatrix Kubernetes 部署清单

本目录提供控制面（`dsmatrix` 命名空间）与执行面（`dsmatrix-workspaces` 命名空间）分离的最小权限 Kubernetes 部署清单。

## 资源说明

- `namespace.yaml`：创建 `dsmatrix`（控制面）与 `dsmatrix-workspaces`（执行面）两个命名空间。
- `rbac.yaml`：为 `dsmatrix-orchestrator` 配置仅限 `dsmatrix-workspaces` 内 `pods` 与 `persistentvolumeclaims` 的 `Role`；为工作区 Pod 创建禁用令牌挂载的 `dsmatrix-workspace` `ServiceAccount`。
- `network-policy.yaml`：默认拒绝执行面命名空间东西向互访，仅放行 `dsmatrix-server` 入站 TCP `3080` / `6080` 与出站 DNS、`dsmatrix-server:8080` 及外网（排除 `169.254.0.0/16` 与私网段）；同时限定 `postgres:5432`、`litellm:4000` 与 `dsmatrix-orchestrator:8091` 仅允许 `dsmatrix-server` 访问。
- `resource-quota.yaml`：通过 `ResourceQuota` 与 `LimitRange` 管控 Pod 数量、PVC 数量、总存储配额及单容器 CPU/内存上限。
- `workloads.yaml`：`dsmatrix-server`、`dsmatrix-orchestrator`（启用 `DSMATRIX_ORCHESTRATOR_DRIVER=kubernetes`）、`dsmatrix-runner` 与可选 `dsmatrix-browser-pool`（云端隔离浏览器服务）部署模板。

## 使用前提

1. 集群需启用支持 `NetworkPolicy` 的 CNI（如 Cilium、Calico）。
2. 如启用 `DSMATRIX_CONTAINER_RUNTIME=runsc`，集群需预先配置 `RuntimeClass` `gvisor`（或通过 `DSMATRIX_K8S_RUNTIME_CLASS` 指定）。
3. 需预先在对应命名空间创建 Secret（`dsmatrix-server-secrets`、`dsmatrix-orchestrator-secrets`、`dsmatrix-runner-secrets`）与 `dsmatrix-server-data` PVC，并按发布版本替换 `workloads.yaml` 中的镜像标签与 `DSMATRIX_PUBLIC_URL`。
4. 仅在集群环境需要持久化存储时，通过 `DSMATRIX_K8S_STORAGE_CLASS` 指定支持配额限制的 `StorageClass`。

## 应用命令

```sh
kubectl apply -k deploy/k8s/
kubectl -n dsmatrix rollout status deployment/dsmatrix-server deployment/dsmatrix-orchestrator
```
