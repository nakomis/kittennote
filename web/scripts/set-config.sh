#!/bin/bash

# Writes src/config/config.json from AWS SSM before a build.
# Usage: scripts/set-config.sh [sandbox|prod|localhost]
#
# Values come from /kittennote/{env}/*. `localhost` uses the sandbox backend with
# http://localhost:3000 as the redirect origin.

set -euo pipefail

ENV="${1:-sandbox}"

case $ENV in
  prod)      AWS_ENV=prod;    WEB_ORIGIN="https://kittennote.nakomis.com" ;;
  sandbox)   AWS_ENV=sandbox; WEB_ORIGIN="https://kittennote.sandbox.nakomis.com" ;;
  localhost) AWS_ENV=sandbox; WEB_ORIGIN="http://localhost:3000" ;;
  *)
    echo "Unknown environment: $ENV (expected sandbox, prod or localhost)" >&2
    exit 1
    ;;
esac

# Only set AWS_PROFILE when no credential env vars are present (i.e. local dev).
if [[ -z "${AWS_ACCESS_KEY_ID:-}" ]]; then
  if [[ "$AWS_ENV" == "prod" ]]; then
    export AWS_PROFILE="nakom.is-admin"
  else
    export AWS_PROFILE="nakom.is-sandbox"
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TEMPLATE="$SCRIPT_DIR/../src/config/config.json.template"
CONFIG_FILE="$SCRIPT_DIR/../src/config/config.json"

REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region || echo eu-west-2)}}"

param() {
  aws ssm get-parameter --region "$REGION" --name "/kittennote/${AWS_ENV}/$1" \
    --query Parameter.Value --output text
}

CLIENT_ID=$(param cognito/web-client-id)
USER_POOL_ID=$(param cognito/user-pool-id)
LOGIN_DOMAIN=$(param cognito/login-domain)
API_URL=$(param api/url)

cp "$TEMPLATE" "$CONFIG_FILE"

setValue() {
  local placeholder="$1"
  local value="$2"
  echo "Setting $placeholder to $value"
  local tmp
  tmp=$(mktemp)
  sed "s|$placeholder|$value|g" "$CONFIG_FILE" > "$tmp" && mv "$tmp" "$CONFIG_FILE"
}

setValue "<ENV>" "$ENV"
setValue "<REGION>" "$REGION"
setValue "<AUTHORITY>" "https://cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}"
setValue "<USER_POOL_ID>" "$USER_POOL_ID"
setValue "<USER_POOL_CLIENT_ID>" "$CLIENT_ID"
setValue "<COGNITO_DOMAIN>" "$LOGIN_DOMAIN"
setValue "<REDIRECT_URI>" "${WEB_ORIGIN}/loggedin"
setValue "<LOGOUT_URI>" "${WEB_ORIGIN}/logout"
setValue "<API_URL>" "$API_URL"

if grep -q '<[A-Z_]*>' "$CONFIG_FILE"; then
  echo "Unfilled placeholders remain in $CONFIG_FILE" >&2
  exit 1
fi

echo "Wrote $CONFIG_FILE"
