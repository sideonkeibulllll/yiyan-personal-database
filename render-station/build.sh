#!/bin/sh
set -eu

export NPM_CONFIG_REGISTRY='https://registry.npmjs.org/'
npm ci --omit=dev --no-audit --no-fund --registry='https://registry.npmjs.org/'

mkdir -p dist
cp server.js run.sh dist/
cp -R src dist/src
cp -R public dist/public
cp -R assets dist/assets
cp -R node_modules dist/node_modules
chmod 755 dist/run.sh
