#!/bin/bash
# Double-click to deploy to https://santacon-hunt.wajohack.workers.dev
cd "$(dirname "$0")"
echo "Deploying SantaCon hunt to Cloudflare..."
npx --yes wrangler@latest deploy
echo
echo "Done. You can close this window."
read -n 1
