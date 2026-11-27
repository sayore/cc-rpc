#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  DEPLOY_HOST=my-server DEPLOY_HEALTH_URL=https://cc.example.org/healthz bash scripts/deploy.sh

Optional environment variables:
  DEPLOY_BASE   Target installation directory (default: /opt/cccontroller)
  DEPLOY_UNIT   Systemd unit name (default: cccontroller.service)
  DEPLOY_USER   Service user/group owning releases (default: services)
EOF
}

if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  usage
  exit 0
fi
[[ $# == 0 ]]

DEPLOY_HOST=${DEPLOY_HOST:-}
DEPLOY_HEALTH_URL=${DEPLOY_HEALTH_URL:-}
DEPLOY_BASE=${DEPLOY_BASE:-/opt/cccontroller}
DEPLOY_UNIT=${DEPLOY_UNIT:-cccontroller.service}
DEPLOY_USER=${DEPLOY_USER:-services}

if [[ -z $DEPLOY_HOST || -z $DEPLOY_HEALTH_URL ]]; then
  echo "Error: DEPLOY_HOST and DEPLOY_HEALTH_URL are required." >&2
  usage >&2
  exit 1
fi

cd "$(dirname "$0")/.."
bun run typecheck
bun run test
bun run build:web

release=$(bun -e 'console.log(crypto.randomUUID())')
archive="/tmp/cccontroller-$release.tgz"
stage=$(mktemp -d)
remote=(ssh -o BatchMode=yes "$DEPLOY_HOST")
trap 'rm -rf "$stage"; "${remote[@]}" "rm -f -- $archive"' EXIT

cp -R gateway "$stage/"
printf 'export const release = "%s";\n' "$release" > "$stage/gateway/release.ts"
ln -s "$PWD/node_modules" "$stage/node_modules"
bun build "$stage/gateway/server.ts" --target=bun --outfile "$stage/server.bundle.js"
tar -czf - agent sdk cli generator tests web package.json bun.lock tsconfig.json cccontroller.rwk.toml README.md -C "$stage" gateway server.bundle.js |
  "${remote[@]}" "umask 077; cat > '$archive'"

"${remote[@]}" "sudo -n bash -s -- '$release' '$archive' '$DEPLOY_BASE' '$DEPLOY_UNIT' '$DEPLOY_USER'" <<'REMOTE'
set -euo pipefail
release=$1
archive=$2
base=$3
unit=$4
svc_user=$5
next=$base/releases/rel-$release
exec 9>"$base/.deploy.lock"
flock -n 9
previous=$(readlink -e "$base/current")
[[ $previous == "$base/releases/"* && -x $previous/cccontroller-server ]]
[[ $(systemctl show "$unit" -p WorkingDirectory --value) == "$base/current" ]]
install -d -o "$svc_user" -g "$svc_user" "$next"
chmod 644 "$archive"
sudo -u "$svc_user" tar -xzf "$archive" -C "$next"
cd "$next"
install -m 755 "$(command -v bun)" "$next/.build-bun"
sudo -u "$svc_user" "$next/.build-bun" build --compile server.bundle.js --outfile cccontroller-server
rm "$next/.build-bun"
switch_release() {
  ln -s "$1" "$base/.current-$release"
  mv -Tf "$base/.current-$release" "$base/current"
}
rollback() {
  echo "Restoring $previous" >&2
  switch_release "$previous"
  systemctl restart "$unit"
}
switch_release "$next"
trap rollback ERR
systemctl restart "$unit"
REMOTE

health_base=${DEPLOY_HEALTH_URL%\?*}
sep='?'
[[ $DEPLOY_HEALTH_URL == *\?* ]] && sep='&'
for ((i=0; i<30; i++)); do
  if curl -fsS --max-time 4 "${DEPLOY_HEALTH_URL}${sep}release=$release" |
    python3 -c 'import json,sys; h=json.load(sys.stdin); sys.exit(0 if h.get("ok") is True and h.get("release")==sys.argv[1] else 1)' "$release" 2>/dev/null; then
    echo "Verified public release $release at $health_base."
    exit 0
  fi
  sleep 2
done
false
