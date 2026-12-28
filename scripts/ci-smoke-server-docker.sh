#!/usr/bin/env bash
set -euo pipefail

OWNER_LOWER="$(echo "${GITHUB_REPOSITORY_OWNER:?GITHUB_REPOSITORY_OWNER is required}" | tr '[:upper:]' '[:lower:]')"
CACHE_REPO="ghcr.io/$OWNER_LOWER/dsmatrix-buildcache"
SAME_REPO="${SAME_REPO:-false}"
WRITE_CACHE="${WRITE_CACHE:-false}"
BUILDER_NAME="dsmatrix-ci-builder"

cleanup() {
  docker rmi -f dsmatrix-server:ci-smoke dsmatrix-orchestrator:ci-smoke >/dev/null 2>&1 || true
  docker buildx rm -f "$BUILDER_NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [[ "$SAME_REPO" == "true" ]]; then
  echo "${GH_TOKEN:?GH_TOKEN is required when SAME_REPO=true}" | docker login ghcr.io -u "${GITHUB_ACTOR:?GITHUB_ACTOR is required}" --password-stdin
fi
docker buildx create --name "$BUILDER_NAME" --driver docker-container --use --bootstrap

build_with_cache() {
  local name="$1" dockerfile="$2" tag="$3"
  local args=(--platform linux/amd64 --provenance=false -f "$dockerfile" -t "$tag" --load)
  if [[ "$SAME_REPO" == "true" ]]; then
    args+=(--cache-from "type=registry,ref=$CACHE_REPO:$name-amd64")
    if [[ "$WRITE_CACHE" == "true" ]]; then
      args+=(--cache-to "type=registry,ref=$CACHE_REPO:$name-amd64,mode=max,ignore-error=true")
    fi
  fi
  docker buildx build "${args[@]}" .
}

build_with_cache server apps/server/Dockerfile dsmatrix-server:ci-smoke
node scripts/smoke-server-docker.mjs --image dsmatrix-server:ci-smoke
build_with_cache orchestrator deploy/Dockerfile.orchestrator dsmatrix-orchestrator:ci-smoke
node scripts/smoke-execution-docker.mjs --target orchestrator --image dsmatrix-orchestrator:ci-smoke
