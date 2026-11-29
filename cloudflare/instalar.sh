#!/usr/bin/env bash
# Instala (ou atualiza) o servidor da Agenda Pallozzi no Cloudflare. Roda no GitHub Actions.
# Precisa de: CLOUDFLARE_API_TOKEN (e opcional CLOUDFLARE_ACCOUNT_ID).
# Pode rodar quantas vezes quiser: o que já existe é reaproveitado.
# No fim grava o endereço do servidor em ../config.js (o app lê de lá).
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
ORIGENS="https://dannistur.github.io"
CELULARES="${CELULARES:-19988990747}"
WR="${WR:-npx --yes wrangler@3}"
erro() { echo "::error::$*"; exit 1; }
cf() { curl -sS -X "$1" "$API$2" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" ${3:+--data "$3"}; }
ok() { echo "$1" | jq -e '.success == true' >/dev/null; }
msgs() { echo "$1" | jq -r '[.errors[]?.message] | join("; ")'; }

# 1. Conta
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  r=$(cf GET "/accounts?per_page=5")
  ok "$r" || erro "A chave do Cloudflare não funcionou: $(msgs "$r"). Confira se colou o valor da chave (não o nome nem o ID) no segredo CLOUDFLARE_API_TOKEN. A chave tem ${#CLOUDFLARE_API_TOKEN} caracteres."
  CLOUDFLARE_ACCOUNT_ID=$(echo "$r" | jq -r '.result[0].id // empty')
  [ -n "$CLOUDFLARE_ACCOUNT_ID" ] || erro "Não achei a conta. Crie também o segredo CLOUDFLARE_ACCOUNT_ID (Account ID do painel do Cloudflare)."
fi
export CLOUDFLARE_ACCOUNT_ID
A="/accounts/$CLOUDFLARE_ACCOUNT_ID"
echo "Conta encontrada."

# 2. Banco D1 (só do Pallozzi)
r=$(cf GET "$A/d1/database?name=$NOME")
ok "$r" || erro "Sem permissão no D1: $(msgs "$r"). A chave precisa de 'D1 - Edit'."
DB_ID=$(echo "$r" | jq -r --arg n "$NOME" '.result[]? | select(.name==$n) | .uuid' | head -1)
if [ -z "$DB_ID" ]; then
  r=$(cf POST "$A/d1/database" "{\"name\":\"$NOME\"}")
  ok "$r" || erro "Não consegui criar o banco: $(msgs "$r")"
  DB_ID=$(echo "$r" | jq -r '.result.uuid'); echo "Banco criado."
else echo "Banco já existia."; fi

# 3. Endereço workers.dev
r=$(cf GET "$A/workers/subdomain")
SUB=$(echo "$r" | jq -r '.result.subdomain // empty')
if [ -z "$SUB" ]; then
  for t in dannistur pallozzi "pallozzi-$(openssl rand -hex 3)"; do
    r=$(cf PUT "$A/workers/subdomain" "{\"subdomain\":\"$t\"}")
    if ok "$r"; then SUB="$t"; break; fi
    echo "Endereço $t indisponível: $(msgs "$r")"
  done
  [ -n "$SUB" ] || erro "Não consegui reservar um endereço workers.dev."
fi
URL="https://$NOME.$SUB.workers.dev"

# 4. Publicação
cat > wrangler.toml <<EOF
name = "$NOME"
main = "worker.js"
compatibility_date = "2024-11-01"
workers_dev = true

[vars]
ORIGENS = "$ORIGENS"
CELULARES = "$CELULARES"

[[d1_databases]]
binding = "DB"
database_name = "$NOME"
database_id = "$DB_ID"
EOF
$WR deploy

# 5. Endereço no app
printf '// Gravado sozinho pela instalação do servidor. Não precisa mexer.\nwindow.PALLOZZI_CONFIG = { api: "%s" };\n' "$URL" > ../config.js

# 6. Teste (endereço novo pode levar alguns minutos)
for i in $(seq 1 30); do
  if curl -sS -m 10 "$URL/api/saude" | jq -e '.ok == true' >/dev/null 2>&1; then
    echo "Servidor no ar: $URL"
    { echo "## Servidor da Agenda Pallozzi no ar"; echo; echo "Endereço: $URL"; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
    exit 0
  fi
  sleep 10
done
echo "::warning::Publicado em $URL, mas ainda não respondeu. Endereço novo pode demorar alguns minutos."
