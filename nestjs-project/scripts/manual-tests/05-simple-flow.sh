#!/usr/bin/env bash
# 05-simple-flow.sh
# Exploração simples dos endpoints de auth e vídeo do StreamTube.
# Objetivo: entender o fluxo com o menor número de comandos possível.

set -e

API_URL="${API_URL:-http://localhost:3000}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"

EMAIL="explore-$(date +%s)@streamtube.local"
PASSWORD="Str0ngP@ss!"

echo "==> API:     ${API_URL}"
echo "==> Mailpit: ${MAILPIT_URL}"
echo "==> E-mail:  ${EMAIL}"
echo ""

# -----------------------------------------------------------------------------
# 1. Registrar usuário
# -----------------------------------------------------------------------------
echo "1) POST /auth/register"
curl -sS -X POST "${API_URL}/auth/register" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"${EMAIL}\",\"password\":\"${PASSWORD}\"}" | python3 -m json.tool
echo ""

# -----------------------------------------------------------------------------
# 2. Confirmar e-mail (token do e-mail enviado para o Mailpit)
# -----------------------------------------------------------------------------
echo "2) GET /auth/confirm-email"
echo "    Aguardando e-mail no Mailpit..."
sleep 2

MSG_ID=$(curl -sS "${MAILPIT_URL}/api/v1/messages" | python3 -c "
import json, sys
email = '${EMAIL}'
msgs = json.load(sys.stdin).get('messages', [])
for m in reversed(msgs):
    if any(t.get('Address') == email for t in m.get('To', [])):
        print(m['ID'])
        break
" || true)

TOKEN=$(curl -sS "${MAILPIT_URL}/api/v1/message/${MSG_ID}" | grep -oE 'confirm-email\?token=[A-Za-z0-9._-]+' | tail -1 | cut -d= -f2 || true)

if [[ -z "${TOKEN}" || "${TOKEN}" == "tok" ]]; then
  echo "    Não foi possível extrair o token automaticamente."
  echo "    Abra ${MAILPIT_URL}, copie o link de confirmação e execute:"
  echo "    curl -sS -o /dev/null -w '%{http_code}' \"${API_URL}/auth/confirm-email?token=SEU_TOKEN\""
  exit 1
fi

echo "    Token: ${TOKEN}"
curl -sS -o /dev/null -w "    HTTP %{http_code}\n" "${API_URL}/auth/confirm-email?token=${TOKEN}"
echo ""

# -----------------------------------------------------------------------------
# 3. Login
# -----------------------------------------------------------------------------
echo "3) POST /auth/login"
LOGIN=$(curl -sS -X POST "${API_URL}/auth/login" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"${EMAIL}\",\"password\":\"${PASSWORD}\"}")
echo "${LOGIN}" | python3 -m json.tool
ACCESS_TOKEN=$(echo "${LOGIN}" | grep -oE '"access_token":"[^"]*' | cut -d'"' -f4)
echo ""

# -----------------------------------------------------------------------------
# 4. Dados do usuário autenticado
# -----------------------------------------------------------------------------
echo "4) GET /auth/me"
curl -sS "${API_URL}/auth/me" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" | python3 -m json.tool
echo ""

# -----------------------------------------------------------------------------
# 5. Criar rascunho de vídeo
# -----------------------------------------------------------------------------
echo "5) POST /api/videos (draft)"
DRAFT=$(curl -sS -X POST "${API_URL}/api/videos" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"title":"Vídeo de teste","fileSize":1024,"mimeType":"video/mp4"}')
echo "${DRAFT}" | python3 -m json.tool
SLUG=$(echo "${DRAFT}" | grep -oE '"slug":"[^"]*' | cut -d'"' -f4)
UPLOAD_URL=$(echo "${DRAFT}" | grep -oE '"uploadUrl":"[^"]*' | cut -d'"' -f4)
echo ""

# -----------------------------------------------------------------------------
# 6. Próximos passos para completar o fluxo de vídeo
# -----------------------------------------------------------------------------
echo "6) Próximos passos para completar o fluxo de vídeo:"
echo ""
echo "    a) Gerar um vídeo de teste:"
echo "       ./01-generate-test-video.sh"
echo ""
echo "    b) Fazer upload direto para o MinIO:"
printf "       docker compose exec nestjs-api curl -X PUT -T /tmp/test-video.mp4 '%s'\n" "${UPLOAD_URL}"
echo ""
echo "    c) Confirmar o upload:"
printf "       curl -sS -X POST %s/api/videos/%s/confirm-upload -H 'Authorization: Bearer %s'\n" "${API_URL}" "${SLUG}" "${ACCESS_TOKEN}"
echo ""
echo "    d) Acompanhar o processamento:"
printf "       curl -sS %s/api/videos/%s | python3 -m json.tool\n" "${API_URL}" "${SLUG}"
echo ""
echo "    e) Após 'ready', testar os endpoints públicos (verifica HTTP 302 sem seguir redirect):"
echo "       curl -sS -o /dev/null -w 'stream %{http_code}\n' ${API_URL}/api/videos/${SLUG}/stream"
echo "       curl -sS -o /dev/null -w 'download %{http_code}\n' ${API_URL}/api/videos/${SLUG}/download"
echo "       curl -sS -o /dev/null -w 'thumbnail %{http_code}\n' ${API_URL}/api/videos/${SLUG}/thumbnail"
