#!/bin/sh
set -eu

mkdir -p dist
cp server.js run.sh dist/
cp -R src dist/src
cp -R public dist/public
cp -R assets dist/assets
chmod 755 dist/run.sh
