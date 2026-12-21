#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
if [[ $EUID == 0 || $PWD != "$HOME/exedev-native" ]]; then
  echo "Run as the provider user from a checkout at ~/exedev-native." >&2
  exit 1
fi
node=$(command -v node) || { echo 'Install Node 24.12+ and npm first.' >&2; exit 1; }
"$node" -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<24 || a===24 && b<12) throw Error("Requires Node 24.12+")'
[[ $node =~ ^/[a-zA-Z0-9_./+-]+$ ]] || { echo 'Use a simple absolute Node path.' >&2; exit 1; }
systemctl --user show-environment >/dev/null
npm ci --ignore-scripts
if [[ ! -s ~/.config/ap-exedev/exe.token ]]; then
  if [[ -t 0 ]]; then
    echo "Supply the exe.dev credential on stdin or use node install-token.mjs first." >&2
    exit 1
  fi
  "$node" install-token.mjs
fi
unit=exedev-native.service
install -d -m700 ~/.config/systemd/user
if [[ -s ~/.config/ap-exedev/runtime.env ]]; then
  sed "s|^ExecStart=.*|ExecStart=$node runtime-host.mjs|" exedev-runtime.service > "$HOME/.config/systemd/user/exedev-runtime.service"
  systemctl --user daemon-reload
  systemctl --user enable exedev-runtime.service
  systemctl --user restart exedev-runtime.service
fi
sed "s|^ExecStart=.*|ExecStart=$node server.mjs|" exedev-provider.service > "$HOME/.config/systemd/user/$unit"
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
for i in {1..30}; do
  if [[ -S $XDG_RUNTIME_DIR/ap-native/provider.sock ]]; then
    exec "$node" admin.mjs doctor
  fi
  sleep 1
done
echo "Provider failed to start. Check journalctl --user -u $unit." >&2
exit 1
