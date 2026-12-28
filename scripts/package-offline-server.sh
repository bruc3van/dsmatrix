#!/usr/bin/env bash
set -euo pipefail

version=$1
output=$2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
owner="${GITHUB_REPOSITORY_OWNER:-bruc3van}"
owner="${owner,,}"
server="ghcr.io/${owner}/dsmatrix-server:$version"
postgres=postgres:16-alpine
server_tag="dsmatrix-offline/server:$version-amd64"
postgres_tag=dsmatrix-offline/postgres:16-amd64
bundle_name="DSMatrix-Server-$version-linux-amd64-offline"
work=$(mktemp -d)
bundle_dir="$work/$bundle_name"
verify_dir="$work/verify/$bundle_name"
mkdir -p "$output" "$bundle_dir" "$work/verify"

cleanup() {
  if [[ -f "$verify_dir/.env" && -f "$verify_dir/compose.yaml" ]]; then
    DSMATRIX_CONTAINER_PREFIX=dsmatrix-release-check docker compose --project-name dsmatrix-release-check --env-file "$verify_dir/.env" -f "$verify_dir/compose.yaml" down -v >/dev/null 2>&1 || true
  fi
  docker rmi -f "$server_tag" "$postgres_tag" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

docker pull --platform linux/amd64 "$server"
docker pull --platform linux/amd64 "$postgres"
server_digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "$server")
postgres_digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "$postgres")
docker tag "$server" "$server_tag"
docker tag "$postgres" "$postgres_tag"

if docker save --help 2>&1 | grep -q -- '--platform'; then
  docker save --platform linux/amd64 -o "$bundle_dir/images.tar" "$server_tag" "$postgres_tag" \
    || docker save -o "$bundle_dir/images.tar" "$server_tag" "$postgres_tag"
else
  docker save -o "$bundle_dir/images.tar" "$server_tag" "$postgres_tag"
fi

sed "s/__VERSION__/$version/g" deploy/offline/compose.yaml > "$bundle_dir/compose.yaml"
sed \
  -e "s/__VERSION__/$version/g" \
  -e "s/__OWNER__/$owner/g" \
  -e "s/__SERVER_DIGEST__/${server_digest##*sha256:}/g" \
  -e "s/__POSTGRES_DIGEST__/${postgres_digest##*sha256:}/g" \
  -e 's|\.\./\.\./docs/images/||g' \
  deploy/offline/README.zh.md > "$bundle_dir/README.zh.md"
cp deploy/offline/.env.example docs/images/dsmatrix-deployment.png "$bundle_dir/"
tar -C "$work" -czf "$output/$bundle_name.tar.gz" "$bundle_name"

# 独立验证归档解压、无本地 tag 条件下的 docker load 与宿主机端口健康检查。
docker rmi -f "$server_tag" "$postgres_tag"
tar -C "$work/verify" -xzf "$output/$bundle_name.tar.gz"
cd "$verify_dir"
test -f dsmatrix-deployment.png
if grep -Eq '\.\./\.\./docs/images/|__[A-Z0-9_]+__' README.zh.md; then
  echo "Offline README.zh.md still contains unresolved asset paths or placeholders" >&2
  exit 1
fi
docker load -i images.tar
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
"${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 120
curl -fsS "http://127.0.0.1:${check_port}/healthz" \
  | python3 -c 'import json, sys; assert json.load(sys.stdin) == {"ok": True, "version": sys.argv[1]}' "$version"
