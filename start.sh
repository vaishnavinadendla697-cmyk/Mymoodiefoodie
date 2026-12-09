#!/bin/sh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
echo "Starting MoodieFoodie (app + admin: http://localhost:3000  /  http://localhost:3000/admin)"
node verify-server.js
