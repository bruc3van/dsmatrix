#!/bin/sh
set -eu

# Provision a dedicated least-privilege PostgreSQL role for LiteLLM when LITELLM_DB_PASSWORD is provided.
# Rejects misconfiguration where LITELLM_DB_USER is set without LITELLM_DB_PASSWORD.
if [ -n "${LITELLM_DB_USER:-}" ] && [ -z "${LITELLM_DB_PASSWORD:-}" ]; then
  echo "Error: LITELLM_DB_USER is set without LITELLM_DB_PASSWORD." >&2
  exit 1
fi

if [ -n "${LITELLM_DB_PASSWORD:-}" ]; then
  LITELLM_USER="${LITELLM_DB_USER:-litellm}"
  psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-dsmatrix}" --dbname postgres \
    -v litellm_user="$LITELLM_USER" \
    -v litellm_pass="$LITELLM_DB_PASSWORD" \
    -v dsmatrix_db="${POSTGRES_DB:-dsmatrix}" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'litellm_user', :'litellm_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'litellm_user')
\gexec
SELECT format('ALTER DATABASE litellm OWNER TO %I', :'litellm_user')
\gexec
REVOKE ALL ON DATABASE litellm FROM PUBLIC;
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'dsmatrix_db')
\gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM %I', :'dsmatrix_db', :'litellm_user')
\gexec
EOSQL
fi
