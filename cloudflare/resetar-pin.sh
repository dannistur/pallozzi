#!/usr/bin/env bash
# Apaga o PIN de um celular (a agenda continua guardada). Na próxima vez, o app pede um PIN novo.
set -euo pipefail
# Limpa a chave colada (espaços, quebras de linha, aspas, "Bearer").
# Se colaram o comando de teste do Cloudflare (curl ... Bearer CHAVE), pega só a chave e o ID da conta.
BRUTO=$(printf '%s' "${CLOUDFLARE_API_TOKEN:-}" | tr -d '[:space:]"'"'"'\\')
CLOUDFLARE_API_TOKEN=$(printf '%s' "$BRUTO" | sed 's/.*[Bb]earer//')
CLOUDFLARE_ACCOUNT_ID=$(printf '%s' "${CLOUDFLARE_ACCOUNT_ID:-}" | tr -d '[:space:]"'"'")
if [ -z "$CLOUDFLARE_ACCOUNT_ID" ]; then CLOUDFLARE_ACCOUNT_ID=$(printf '%s' "$BRUTO" | grep -oE '/accounts/[0-9a-f]{32}' | head -1 | cut -d/ -f3 || true); fi
export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
[ -n "$CLOUDFLARE_API_TOKEN" ] || { echo "::error::O segredo CLOUDFLARE_API_TOKEN está vazio."; exit 1; }
API="${CF_API:-https://api.cloudflare.com/client/v4}"
NOME="pallozzi"
WR="${WR:-npx --yes wrangler@3}"
CEL=$(echo "${CELULAR:-}" | tr -cd '0-9'); [ "${#CEL}" -ge 12 ] && [ "${CEL:0:2}" = "55" ] && CEL="${CEL:2}"
[ "${#CEL}" -ge 10 ] || { echo "::error::Celular inválido."; exit 1; }
cf() { curl -sS -X "$1" "$API$2" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json"; }
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then CLOUDFLARE_ACCOUNT_ID=$(cf GET "/accounts?per_page=5" | jq -r '.result[0].id // empty'); fi
export CLOUDFLARE_ACCOUNT_ID
DB_ID=$(cf GET "/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database?name=$NOME" | jq -r --arg n "$NOME" '.result[]? | select(.name==$n) | .uuid' | head -1)
[ -n "$DB_ID" ] || { echo "::error::Banco não encontrado. O servidor já foi instalado?"; exit 1; }
printf 'name = "%s"\nmain = "worker.js"\ncompatibility_date = "2024-11-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "%s"\ndatabase_id = "%s"\n' "$NOME" "$NOME" "$DB_ID" > wrangler.toml
$WR d1 execute "$NOME" --remote --yes --command "DELETE FROM contas WHERE cel = '$CEL'; DELETE FROM sessoes WHERE cel = '$CEL'; DELETE FROM falhas WHERE chave = 'pin:$CEL';"
echo "PIN do celular $CEL apagado. A agenda continua guardada."
echo "## PIN apagado para $CEL — na próxima vez o app pede um PIN novo. A agenda continua guardada." >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
