#!/bin/sh
# macOS counterpart of install-paseo.ps1: downloads this repository's custom Paseo build, verifies
# it against installer.sha256, and installs it to /Applications.
#   sh install-paseo.sh                  download the release build, install, and start Paseo
#   sh install-paseo.sh --dmg <file>     install a local dmg instead (no download, no checksum)
#   sh install-paseo.sh --no-launch      do not start Paseo afterwards
set -eu
cd "$(dirname "$0")"

repo='rainxk2/Paseo-Arbiter'
tag='v0.12.0-arbiter.4'
version='0.12.0'
app='/Applications/Paseo.app'
dmg=''
launch=1
while [ $# -gt 0 ]; do
  case "$1" in
    --dmg) dmg=${2:?--dmg needs a file}; shift 2 ;;
    --no-launch) launch=0; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ "$(uname -s)" = Darwin ] || { echo 'This installer is for macOS.' >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/paseo-arbiter.XXXXXX")
mountpoint="$work/mnt"
cleanup() {
  [ -d "$mountpoint" ] && hdiutil detach "$mountpoint" -quiet -force >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

if [ -z "$dmg" ]; then
  case "$(uname -m)" in
    arm64) arch=arm64 ;;
    x86_64) arch=x64 ;;
    *) echo "This release has no macOS build for $(uname -m)." >&2; exit 1 ;;
  esac
  asset="Paseo-$version-$arch.dmg"
  expected=$(awk -v name="$asset" '$2 == name { print tolower($1) }' installer.sha256)
  if [ -n "$expected" ]; then
    if ! command -v gh >/dev/null 2>&1; then
      command -v brew >/dev/null 2>&1 || {
        echo 'GitHub CLI is required. Install it from https://cli.github.com/ and retry.' >&2
        exit 1
      }
      brew install gh
    fi
    if ! gh auth status --hostname github.com >/dev/null 2>&1; then
      echo 'Sign in to GitHub to download the installer from this private repository.'
      gh auth login --hostname github.com --git-protocol https --web
    fi

    gh release download "$tag" --repo "$repo" --pattern "$asset" --dir "$work"
    dmg="$work/$asset"
    actual=$(shasum -a 256 "$dmg" | awk '{ print $1 }')
    [ "$actual" = "$expected" ] || { echo "Installer checksum mismatch for $asset." >&2; exit 1; }
  else
    # shortcut: no macOS build is published yet, so build this checkout; drop once a release has one.
    echo "No published macOS build. Building Paseo from this checkout; this can take a while."
    ONNXRUNTIME_NODE_INSTALL=skip npm ci
    ONNXRUNTIME_NODE_INSTALL=skip CSC_IDENTITY_AUTO_DISCOVERY=false NODE_OPTIONS=--max-old-space-size=8192 \
      npm run build:desktop -- --publish never --mac "--$arch" --config electron-builder.local.yml
    dmg="packages/desktop/release/$asset"
  fi
fi

# Paseo keeps its daemon running while the window is closed, and installing over a running bundle
# leaves the old code in memory, so wait for every process to go.
if pgrep -x Paseo >/dev/null 2>&1; then
  osascript -e 'quit app "Paseo"' >/dev/null 2>&1 || true
  [ -x "$app/Contents/Resources/bin/paseo" ] && "$app/Contents/Resources/bin/paseo" daemon stop >/dev/null 2>&1 || true
  tries=30
  while pgrep -x Paseo >/dev/null 2>&1 && [ "$tries" -gt 0 ]; do
    sleep 1
    tries=$((tries - 1))
  done
  if pgrep -x Paseo >/dev/null 2>&1; then
    echo 'Paseo is still running. Close it and run setup.sh again.' >&2
    exit 1
  fi
fi

mkdir "$mountpoint"
hdiutil attach "$dmg" -nobrowse -readonly -quiet -mountpoint "$mountpoint"
[ -d "$mountpoint/Paseo.app" ] || { echo 'The disk image has no Paseo.app.' >&2; exit 1; }

# Copied beside the target first, so a failed copy leaves the installed app intact.
staging="$app.installing"
rm -rf "$staging"
ditto "$mountpoint/Paseo.app" "$staging"
rm -rf "$app"
mv "$staging" "$app"
# This build has no Apple Developer signature, so Gatekeeper would refuse a quarantined copy.
xattr -dr com.apple.quarantine "$app" 2>/dev/null || true

[ "$launch" = 1 ] && open "$app"
echo "Paseo $version installed at $app."
