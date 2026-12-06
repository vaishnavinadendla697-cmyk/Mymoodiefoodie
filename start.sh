#!/bin/sh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
echo "Starting MoodieFoodie on http://localhost:3000"
node verify-server.js
