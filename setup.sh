#!/bin/sh
set -eu
cd "$(dirname "$0")"
node_ready() {
  command -v node >/dev/null 2>&1 && [ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 24')" = true ]
}
if ! node_ready; then
  if [ "$(uname -s)" = Darwin ] && command -v brew >/dev/null 2>&1; then
    brew upgrade node || brew install node
  fi
  if ! node_ready; then
    echo "Node.js 24 or newer is required. Install it from https://nodejs.org/en/download and run setup.sh again." >&2
    exit 1
  fi
fi
if [ "$(uname -s)" = Darwin ]; then
  case " $* " in
    *" --check "*|*" --configure-only "*|*" --help "*) ;;
    *) sh ./install-paseo.sh || { echo "Paseo installation failed. No agent settings were changed." >&2; exit 1; } ;;
  esac
fi
exec node machinery/setup.mjs "$@"
