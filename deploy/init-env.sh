#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PROFILES=""
PUBLIC_URL="https://dsmatrix.example.com"
OUTPUT_FILE="$SCRIPT_DIR/.env"
FORCE=0
INTRANET=0
BIND_HOST=""

usage() {
  cat <<'EOF'
Usage: ./init-env.sh [options]

Generate a DSMatrix deploy .env file with independent random secrets per service.

Options:
  --profiles <list>    Comma-separated optional Compose profiles to enable:
                       web, browser, im, runner, litellm (default: core only)
  --public-url <url>   Public URL for DSMATRIX_PUBLIC_URL (default: https://dsmatrix.example.com)
  --bind-host <ip>     Host bind address for DSMATRIX_BIND_HOST (default: 0.0.0.0 for LAN http://, else 127.0.0.1)
  --intranet           Enable DSMATRIX_OUTBOUND_POLICY=intranet for private enterprise networks
  --output <path>      Output .env file path (default: <script-dir>/.env)
  --force              Overwrite existing output file
  -h, --help           Show this help message

Note: Upgrading an existing <= 2.3.0-rc.7 server-data / runner-data volume without
the official Compose server-data-init / runner-data-init service requires a one-time:
  docker compose run --rm --user 0:0 --entrypoint sh server -c 'chown -R -P -h 10001:10001 /data'
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --profiles)
      [ $# -ge 2 ] || { echo "Error: --profiles requires a value" >&2; exit 1; }
      PROFILES="$2"
      shift 2
      ;;
    --public-url)
      [ $# -ge 2 ] || { echo "Error: --public-url requires a value" >&2; exit 1; }
      PUBLIC_URL="$2"
      shift 2
      ;;
    --bind-host)
      [ $# -ge 2 ] || { echo "Error: --bind-host requires a value" >&2; exit 1; }
      BIND_HOST="$2"
      shift 2
      ;;
    --intranet)
      INTRANET=1
      shift
      ;;
    --output)
      [ $# -ge 2 ] || { echo "Error: --output requires a value" >&2; exit 1; }
      OUTPUT_FILE="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$PUBLIC_URL" in
  http://*|https://*) ;;
  *)
    echo "Error: --public-url must start with http:// or https://" >&2
    exit 1
    ;;
esac
NL=$(printf '\n_')
NL=${NL%_}
CR=$(printf '\r')
case "$PUBLIC_URL" in
  *"$NL"*|*"$CR"*|*" "*|*"	"*|*"$"*|*"#"*|*"'"*|*'"'*|*"\\"*|*[[:cntrl:]]*)
    echo "Error: --public-url must not contain whitespace, control characters, or shell metacharacters (\$, #, ', \", \\)" >&2
    exit 1
    ;;
esac

if [ -n "$BIND_HOST" ]; then
  case "$BIND_HOST" in
    *"$NL"*|*"$CR"*|*" "*|*"	"*|*"$"*|*"#"*|*"'"*|*'"'*|*"\\"*|*"/"*|*"?"*|*[[:cntrl:]]*)
      echo "Error: --bind-host contains invalid characters" >&2
      exit 1
      ;;
  esac
  if ! printf '%s' "$BIND_HOST" | grep -Eq '^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)$'; then
    echo "Error: --bind-host must be an IPv4 address, hostname, or bracketed IPv6 literal (e.g. 127.0.0.1, 0.0.0.0, [::1])" >&2
    exit 1
  fi
fi

if [ -L "$OUTPUT_FILE" ]; then
  echo "Error: refusing to write through symlink '$OUTPUT_FILE'." >&2
  exit 1
fi
if [ -d "$OUTPUT_FILE" ]; then
  echo "Error: output path '$OUTPUT_FILE' is a directory." >&2
  exit 1
fi
OUTPUT_DIR=$(dirname -- "$OUTPUT_FILE")
if [ ! -d "$OUTPUT_DIR" ]; then
  echo "Error: output directory '$OUTPUT_DIR' does not exist." >&2
  exit 1
fi
if [ -e "$OUTPUT_FILE" ] && [ "$FORCE" -ne 1 ]; then
  echo "Error: '$OUTPUT_FILE' already exists. Pass --force to overwrite." >&2
  exit 1
fi

rand_hex_32() {
  if command -v openssl >/dev/null 2>&1; then
    raw=$(openssl rand -hex 32)
  elif [ -r /dev/urandom ]; then
    raw=$(od -An -tx1 -N32 /dev/urandom)
  else
    echo "Error: neither openssl nor /dev/urandom is available to generate secrets." >&2
    exit 1
  fi
  val=$(printf '%s' "$raw" | tr -d ' \t\r\n')
  if [ -z "$val" ] || [ "${#val}" -lt 64 ]; then
    echo "Error: failed to generate 32-byte random secret." >&2
    exit 1
  fi
  printf '%s\n' "$val"
}

rand_b64_48() {
  if command -v openssl >/dev/null 2>&1; then
    raw=$(openssl rand -base64 48)
    val=$(printf '%s' "$raw" | tr -d ' \t\r\n')
    if [ -z "$val" ] || [ "${#val}" -lt 64 ]; then
      echo "Error: failed to generate 48-byte base64 secret." >&2
      exit 1
    fi
    printf '%s\n' "$val"
  else
    rand_hex_32
  fi
}

trim_ws() {
  val="$1"
  val="${val#"${val%%[![:space:]]*}"}"
  val="${val%"${val##*[![:space:]]}"}"
  printf '%s' "$val"
}

NORMALIZED_PROFILES=""
if [ -n "$PROFILES" ]; then
  OLD_IFS=$IFS
  set -f
  IFS=','
  for raw_p in $PROFILES; do
    p=$(trim_ws "$raw_p")
    case "$p" in
      ""|core) ;;
      web|browser|im|runner|litellm)
        NORMALIZED_PROFILES="${NORMALIZED_PROFILES},${p}"
        ;;
      *)
        IFS=$OLD_IFS
        set +f
        echo "Error: unsupported profile '$p' (allowed: core, web, browser, im, runner, litellm)" >&2
        exit 1
        ;;
    esac
  done
  IFS=$OLD_IFS
  set +f
fi

has_profile() {
  case "${NORMALIZED_PROFILES}," in
    *,"$1",*) return 0 ;;
    *) return 1 ;;
  esac
}

SERVER_SECRET=$(rand_b64_48)
POSTGRES_PASSWORD=$(rand_hex_32)
BOOTSTRAP_TOKEN=$(rand_hex_32)

DOCKER_GID="0"
if has_profile web && [ "$(uname -s)" = "Linux" ]; then
  if [ -S /var/run/docker.sock ]; then
    DETECTED_GID=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo "0")
    case "$DETECTED_GID" in
      *[!0-9]*|"") DOCKER_GID="0" ;;
      *) DOCKER_GID="$DETECTED_GID" ;;
    esac
  fi
  if [ "$DOCKER_GID" = "0" ]; then
    echo "Warning: could not detect a non-zero GID for /var/run/docker.sock; DSMATRIX_DOCKER_GID defaulted to 0. Set it manually (e.g. stat -c '%g' /var/run/docker.sock) if the orchestrator cannot access Docker." >&2
  fi
fi

umask 077
TMP_FILE=$(mktemp "$OUTPUT_DIR/.init-env.tmp.XXXXXX")
cleanup_tmp() {
  rm -f "$TMP_FILE"
}
trap cleanup_tmp EXIT HUP INT TERM

PUBLIC_AUTHORITY=${PUBLIC_URL#*://}
PUBLIC_AUTHORITY=${PUBLIC_AUTHORITY%%/*}
PUBLIC_AUTHORITY=${PUBLIC_AUTHORITY%%\?*}
PUBLIC_AUTHORITY=${PUBLIC_AUTHORITY%%#*}
case "$PUBLIC_AUTHORITY" in
  \[*\]*)
    PUBLIC_HOST="[${PUBLIC_AUTHORITY#\[}"
    PUBLIC_HOST="${PUBLIC_HOST%%\]*}]"
    ;;
  *)
    PUBLIC_HOST=${PUBLIC_AUTHORITY%%:*}
    ;;
esac
PUBLIC_HOST=$(printf '%s' "$PUBLIC_HOST" | tr 'A-Z' 'a-z')
IS_LOOPBACK_PUBLIC=0
case "$PUBLIC_HOST" in
  localhost|*.localhost|127.*|"[::1]"|::1) IS_LOOPBACK_PUBLIC=1 ;;
esac
IS_LAN_HTTP=0
case "$PUBLIC_URL" in
  http://*)
    if [ "$IS_LOOPBACK_PUBLIC" -eq 0 ]; then
      IS_LAN_HTTP=1
    fi
    ;;
esac
if [ -z "$BIND_HOST" ]; then
  if [ "$IS_LAN_HTTP" -eq 1 ]; then
    BIND_HOST="0.0.0.0"
  else
    BIND_HOST="127.0.0.1"
  fi
fi
if [ "$INTRANET" -eq 0 ] && [ "$IS_LAN_HTTP" -eq 1 ]; then
  INTRANET=1
fi

{
  printf '# Generated by deploy/init-env.sh\n'
  printf '# Core required settings\n'
  printf 'DSMATRIX_PUBLIC_URL=%s\n' "$PUBLIC_URL"
  printf 'DSMATRIX_BIND_HOST=%s\n' "$BIND_HOST"
  printf 'DSMATRIX_SERVER_SECRET=%s\n' "$SERVER_SECRET"
  printf 'POSTGRES_PASSWORD=%s\n' "$POSTGRES_PASSWORD"
  printf 'DSMATRIX_BOOTSTRAP_TOKEN=%s\n' "$BOOTSTRAP_TOKEN"
  printf 'DSMATRIX_TENANT_ID=default\n'
  printf 'DSMATRIX_TENANT_NAME=My Organisation\n'
  printf 'DSMATRIX_TIMEZONE=Asia/Shanghai\n'
  printf 'DSMATRIX_GATEWAY=%s\n' "$(has_profile litellm && echo litellm || echo direct)"
  if [ "$INTRANET" -eq 1 ]; then
    printf 'DSMATRIX_OUTBOUND_POLICY=intranet\n'
  else
    printf '# For private enterprise deployments targeting internal models/MCP/OIDC:\n'
    printf '# DSMATRIX_OUTBOUND_POLICY=intranet\n'
    printf '# DSMATRIX_ALLOWED_PRIVATE_HOSTS=\n'
  fi

  if has_profile web; then
    ORCH_TOKEN=$(rand_hex_32)
    printf '\n# Profile: web (cloud workspaces & virtual desktops)\n'
    printf 'DSMATRIX_DOCKER_GID=%s\n' "$DOCKER_GID"
    printf 'DSMATRIX_ORCHESTRATOR_URL=http://orchestrator:8091\n'
    printf 'DSMATRIX_INTERNAL_SERVER_URL=http://host.docker.internal:8080\n'
    printf 'DSMATRIX_ORCHESTRATOR_TOKEN=%s\n' "$ORCH_TOKEN"
    printf '# Optional image overrides (leave commented to use DSMATRIX_IMAGE_PREFIX / DSMATRIX_IMAGE_TAG defaults):\n'
    printf '# DSMATRIX_WEB_IMAGE=dsmatrix-web:latest\n'
    printf '# DSMATRIX_VIRTUAL_DESKTOP_IMAGE=dsmatrix-virtual-desktop:latest\n'
    printf '# DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES=dsmatrix-web:latest,dsmatrix-virtual-desktop:latest\n'
    printf 'DSMATRIX_CONTAINER_RUNTIME=runc\n'
    printf 'DSMATRIX_EXEC_NETWORK=dsmatrix-exec-net\n'
    printf 'DSMATRIX_ORCHESTRATOR_MAX_ACTIVE=50\n'
  fi

  if has_profile browser; then
    BROWSER_TOKEN=$(rand_hex_32)
    printf '\n# Profile: browser (stateless isolated browser pool)\n'
    printf 'DSMATRIX_BROWSER_POOL_URL=http://browser-pool:8092\n'
    printf 'DSMATRIX_BROWSER_POOL_TOKEN=%s\n' "$BROWSER_TOKEN"
  fi

  if has_profile im; then
    IM_TOKEN=$(rand_hex_32)
    printf '\n# Profile: im (isolated IM long-connection gateway)\n'
    printf 'DSMATRIX_IM_GATEWAY_URL=http://im-gateway:8093\n'
    printf 'DSMATRIX_IM_GATEWAY_TOKEN=%s\n' "$IM_TOKEN"
    printf 'DSMATRIX_IM_SERVER_CALLBACK_URL=http://server:8080\n'
  fi

  if has_profile runner; then
    RUNNER_KEY=$(rand_hex_32)
    printf '\n# Profile: runner (headless background runner)\n'
    printf 'DSMATRIX_RUNNER_MASTER_KEY=%s\n' "$RUNNER_KEY"
    printf 'DSMATRIX_SERVER_URL=http://server:8080\n'
    printf 'DSMATRIX_RUNNER_NAME=runner-01\n'
    printf '# Paste a one-time token from Admin Console -> Execution resources -> Runners:\n'
    printf '# DSMATRIX_RUNNER_TOKEN=\n'
  fi

  if has_profile litellm; then
    LITELLM_KEY=$(rand_hex_32)
    LITELLM_DB_PASS=$(rand_hex_32)
    printf '\n# Profile: litellm\n'
    printf 'LITELLM_URL=http://litellm:4000\n'
    printf 'LITELLM_MASTER_KEY=%s\n' "$LITELLM_KEY"
    printf 'LITELLM_DB_USER=litellm\n'
    printf 'LITELLM_DB_PASSWORD=%s\n' "$LITELLM_DB_PASS"
  fi
} > "$TMP_FILE"
chmod 600 "$TMP_FILE"
mv -f "$TMP_FILE" "$OUTPUT_FILE"
trap - EXIT HUP INT TERM

COMPOSE_FLAGS=""
for p in web browser im runner litellm; do
  if has_profile "$p"; then
    COMPOSE_FLAGS="$COMPOSE_FLAGS --profile $p"
  fi
done

printf 'Wrote %s (mode 600).\n' "$OUTPUT_FILE"
printf 'Next steps:\n'
STEP=1
if has_profile litellm; then
  printf '  %d. Copy litellm.env.example to litellm.env and configure upstream model keys.\n' "$STEP"
  STEP=$((STEP + 1))
fi
printf '  %d. Start services:  docker compose%s up -d\n' "$STEP" "$COMPOSE_FLAGS"
STEP=$((STEP + 1))
printf '  %d. Open Admin Console at %s/admin and sign in with DSMATRIX_BOOTSTRAP_TOKEN from %s.\n' "$STEP" "$PUBLIC_URL" "$OUTPUT_FILE"
STEP=$((STEP + 1))
printf '  %d. Remove DSMATRIX_BOOTSTRAP_TOKEN from %s after creating a formal administrator.\n' "$STEP" "$OUTPUT_FILE"
printf 'Upgrade note (from <= 2.3.0-rc.7 volumes owned by 100:101):\n'
printf '  Official docker-compose.yml runs server-data-init automatically. For custom Compose or standalone volumes, run once before starting:\n'
printf "    docker compose run --rm --user 0:0 --entrypoint sh server -c 'chown -R -P -h 10001:10001 /data'\n"
