#!/usr/bin/env bash
# Launches the KittenNote MCP server on stdio.
#
# Auth needs no secrets here: the server reads its Cognito refresh token from the macOS Keychain
# (service "kittennote", account "{env}-refresh-token") and the cached config from
# ~/.config/kittennote/{env}.json. Both are created by:
#   kittennote login --env prod        (or sandbox)
set -euo pipefail

export KITTENNOTE_ENV="${KITTENNOTE_ENV:-prod}"

exec pnpm --silent --dir "$(dirname "$0")" start
