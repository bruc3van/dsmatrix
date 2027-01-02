#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/package-offline-server.sh [--arch <amd64|arm64>] [--profiles <list>] <version> <output-dir>

Options:
  --arch <arch>       Target Linux CPU architecture (default: amd64, or DSMATRIX_OFFLINE_ARCH env).
                      Supported values: amd64, arm64.
  --profiles <list>   Comma-separated profiles to bundle into images.tar
                      (default: core, or DSMATRIX_OFFLINE_PROFILES env).
                      Supported values: core, web, runner, browser, im, all.
  -h, --help          Show this help message and exit.

Examples:
  scripts/package-offline-server.sh 2.3.0 dist/offline
  scripts/package-offline-server.sh --arch arm64 2.3.0 dist/offline
  scripts/package-offline-server.sh --arch amd64 --profiles all 2.3.0 dist/offline
  scripts/package-offline-server.sh --profiles web,im 2.3.0-rc.11 dist/offline
EOF
}

arch_raw="${DSMATRIX_OFFLINE_ARCH:-amd64}"
profiles_raw="${DSMATRIX_OFFLINE_PROFILES:-core}"
positional=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --arch)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --arch" >&2
        exit 1
      fi
      arch_raw="$2"
      shift 2
      ;;
    --arch=*)
      arch_raw="${1#*=}"
      shift
      ;;
    --profiles)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --profiles" >&2
        exit 1
      fi
      profiles_raw="$2"
      shift 2
      ;;
    --profiles=*)
      profiles_raw="${1#*=}"
      shift
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        positional+=("$1")
        shift
      done
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      positional+=("$1")
      shift
      ;;
  esac
done

if [[ ${#positional[@]} -ne 2 ]]; then
  usage >&2
  exit 1
fi

version="${positional[0]}"
output="${positional[1]}"
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version: $version (expected X.Y.Z or X.Y.Z-prerelease)" >&2
  exit 1
fi

arch="$(echo "$arch_raw" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
case "$arch" in
  amd64)
    arch_label="x86-64"
    ;;
  arm64)
    arch_label="ARM64"
    ;;
  *)
    echo "Unsupported offline architecture: $arch_raw (allowed: amd64, arm64)" >&2
    exit 1
    ;;
esac

include_web=0
include_runner=0
include_browser=0
include_im=0
profile_tokens=()
if [[ -n "$profiles_raw" ]]; then
  IFS=',' read -r -a profile_tokens <<< "$profiles_raw"
fi
for raw_tok in ${profile_tokens[@]+"${profile_tokens[@]}"}; do
  tok="$(echo "$raw_tok" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  case "$tok" in
    ""|core)
      ;;
    web)
      include_web=1
      ;;
    runner)
      include_runner=1
      ;;
    browser)
      include_browser=1
      ;;
    im)
      include_im=1
      ;;
    all)
      include_web=1
      include_runner=1
      include_browser=1
      include_im=1
      ;;
    *)
      echo "Unsupported offline profile: $tok (allowed: core, web, runner, browser, im, all)" >&2
      exit 1
      ;;
  esac
done

selected_profiles=()
[[ $include_web -eq 1 ]] && selected_profiles+=(web)
[[ $include_runner -eq 1 ]] && selected_profiles+=(runner)
[[ $include_browser -eq 1 ]] && selected_profiles+=(browser)
[[ $include_im -eq 1 ]] && selected_profiles+=(im)

if [[ ${#selected_profiles[@]} -eq 0 ]]; then
  bundle_suffix=""
elif [[ ${#selected_profiles[@]} -eq 4 ]]; then
  bundle_suffix="-full"
else
  bundle_suffix="-$(IFS='-'; echo "${selected_profiles[*]}")"
fi

owner="${GITHUB_REPOSITORY_OWNER:-bruc3van}"
owner="$(echo "$owner" | tr '[:upper:]' '[:lower:]')"
server="ghcr.io/${owner}/dsmatrix-server:$version"
postgres=postgres:16-alpine
server_tag="dsmatrix-offline/server:$version-$arch"
postgres_tag="dsmatrix-offline/postgres:16-$arch"
bundle_name="DSMatrix-Server-$version-linux-${arch}${bundle_suffix}-offline"
work=$(mktemp -d)
bundle_dir="$work/$bundle_name"
verify_dir="$work/verify/$bundle_name"
mkdir -p "$output" "$bundle_dir" "$work/verify"

extra_sources=()
extra_tags=()
extra_names=()
add_extra_image() {
  local name="$1"
  extra_names+=("$name")
  extra_sources+=("ghcr.io/${owner}/dsmatrix-${name}:$version")
  extra_tags+=("dsmatrix-offline/${name}:$version-$arch")
}

if [[ $include_web -eq 1 ]]; then
  add_extra_image orchestrator
  add_extra_image web
  add_extra_image virtual-desktop
fi
if [[ $include_runner -eq 1 ]]; then
  add_extra_image runner
fi
if [[ $include_browser -eq 1 ]]; then
  add_extra_image browser-pool
fi
if [[ $include_im -eq 1 ]]; then
  add_extra_image im-gateway
fi

all_tags=("$server_tag" "$postgres_tag" ${extra_tags[@]+"${extra_tags[@]}"})

cleanup() {
  if [[ -f "$verify_dir/.env" && -f "$verify_dir/compose.yaml" ]]; then
    DSMATRIX_CONTAINER_PREFIX=dsmatrix-release-check docker compose --project-name dsmatrix-release-check --env-file "$verify_dir/.env" -f "$verify_dir/compose.yaml" down -v >/dev/null 2>&1 || true
  fi
  docker rmi -f "${all_tags[@]}" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

pull_and_resolve_digest() {
  local ref="$1"
  local pull_log
  pull_log=$(mktemp "$work/pull-XXXXXX.log")
  docker pull --platform "linux/$arch" "$ref" 2>&1 | tee "$pull_log" >&2
  local digest=""
  digest=$(sed -n 's/^Digest: \(sha256:[0-9a-f]\{64\}\).*$/\1/p' "$pull_log" | tail -n 1 || true)
  rm -f "$pull_log"
  if [[ -z "$digest" ]]; then
    # Classic Docker image stores clear .RepoDigests when pulling a second platform for an existing tag.
    digest=$(docker image inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{else}}{{.Id}}{{end}}' "$ref")
  fi
  if [[ -z "$digest" ]]; then
    echo "Failed to resolve image digest for $ref (linux/$arch)" >&2
    exit 1
  fi
  if [[ "$digest" == sha256:* ]]; then
    printf '%s@%s\n' "${ref%:*}" "$digest"
  else
    printf '%s\n' "$digest"
  fi
}

server_digest=$(pull_and_resolve_digest "$server")
postgres_digest=$(pull_and_resolve_digest "$postgres")
docker tag "$server" "$server_tag"
docker tag "$postgres" "$postgres_tag"

extra_digests=()
if [[ ${#extra_sources[@]} -gt 0 ]]; then
  for idx in "${!extra_sources[@]}"; do
    src_ref="${extra_sources[$idx]}"
    dst_tag="${extra_tags[$idx]}"
    img_digest=$(pull_and_resolve_digest "$src_ref")
    extra_digests+=("$img_digest")
    docker tag "$src_ref" "$dst_tag"
  done
fi

if docker save --help 2>&1 | grep -q -- '--platform'; then
  docker save --platform "linux/$arch" -o "$bundle_dir/images.tar" "${all_tags[@]}" \
    || docker save -o "$bundle_dir/images.tar" "${all_tags[@]}"
else
  docker save -o "$bundle_dir/images.tar" "${all_tags[@]}"
fi

sed \
  -e "s/__VERSION__/$version/g" \
  -e "s/__ARCH__/$arch/g" \
  deploy/offline/compose.yaml > "$bundle_dir/compose.yaml"
sed \
  -e "s/__VERSION__/$version/g" \
  -e "s/__ARCH__/$arch/g" \
  -e "s/__ARCH_LABEL__/$arch_label/g" \
  -e "s/__BUNDLE_NAME__/$bundle_name/g" \
  -e "s/__OWNER__/$owner/g" \
  -e "s/__SERVER_DIGEST__/${server_digest##*sha256:}/g" \
  -e "s/__POSTGRES_DIGEST__/${postgres_digest##*sha256:}/g" \
  -e 's|\.\./\.\./docs/images/||g' \
  -e 's|\.\./\.\./docs/environment-variables\.zh\.md|environment-variables.zh.md|g' \
  deploy/offline/README.zh.md > "$bundle_dir/README.zh.md"

if [[ ${#extra_names[@]} -gt 0 ]]; then
  {
    echo ""
    echo "## 本归档已包含的扩展镜像"
    for idx in "${!extra_names[@]}"; do
      echo "- \`${extra_tags[$idx]}\`（来源：\`${extra_digests[$idx]}\`）"
    done
  } >> "$bundle_dir/README.zh.md"
fi

cp deploy/offline/.env.example docs/images/dsmatrix-deployment.png docs/environment-variables.zh.md "$bundle_dir/"
tar -C "$work" -czf "$output/$bundle_name.tar.gz" "$bundle_name"

# 独立验证归档解压、无本地 tag 条件下的 docker load、镜像架构核验与本机健康检查。
docker rmi -f "${all_tags[@]}"
tar -C "$work/verify" -xzf "$output/$bundle_name.tar.gz"
cd "$verify_dir"
test -f dsmatrix-deployment.png
test -f environment-variables.zh.md
if grep -Eq '\.\./\.\./docs/|__[A-Z0-9_]+__' README.zh.md; then
  echo "Offline README.zh.md still contains unresolved asset paths or placeholders" >&2
  exit 1
fi
if grep -Eq '__[A-Z0-9_]+__' compose.yaml; then
  echo "Offline compose.yaml still contains unresolved placeholders" >&2
  exit 1
fi
docker load -i images.tar
for tag in "${all_tags[@]}"; do
  loaded_arch=$(docker image inspect --format '{{.Architecture}}' "$tag")
  if [[ "$loaded_arch" != "$arch" ]]; then
    echo "Loaded image $tag has unexpected architecture: $loaded_arch (expected $arch)" >&2
    exit 1
  fi
done
check_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
sed "s/^DSMATRIX_LOCAL_PORT=.*/DSMATRIX_LOCAL_PORT=${check_port}/" .env.example > .env
printf 'DSMATRIX_SERVER_SECRET=%s\nDSMATRIX_BOOTSTRAP_TOKEN=%s\nPOSTGRES_PASSWORD=%s\n' \
  "$(openssl rand -hex 48)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
python3 - <<'PY'
from pathlib import Path
seen = set()
for raw in Path('.env').read_text().splitlines():
    line = raw.strip()
    if not line or line.startswith('#'):
        continue
    key = line.split('=', 1)[0]
    if key in seen:
        raise SystemExit(f'Duplicate key in .env: {key}')
    seen.add(key)
PY
compose=(env DSMATRIX_CONTAINER_PREFIX=dsmatrix-release-check docker compose --project-name dsmatrix-release-check --env-file "$verify_dir/.env" -f "$verify_dir/compose.yaml")
"${compose[@]}" config >/dev/null

host_machine="$(uname -m)"
host_arch=""
case "$host_machine" in
  x86_64|amd64) host_arch="amd64" ;;
  aarch64|arm64) host_arch="arm64" ;;
esac
if [[ "$host_arch" == "$arch" ]]; then
  "${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 120
  curl -fsS "http://127.0.0.1:${check_port}/healthz" \
    | python3 -c 'import json, sys; assert json.load(sys.stdin) == {"ok": True, "version": sys.argv[1]}' "$version"
else
  echo "Cross-architecture bundle ($arch on host $host_machine): verified archive, compose config, and loaded image architectures; skipped native container boot."
fi
