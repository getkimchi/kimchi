#!/usr/bin/env bash
# Run the Remote Workspace prototype in YOUR terminal (Terminal.app, iTerm, ...), not in the browser,
# so you can check the native window/tab title and see how the cloud icon renders.
#
#   docs/prototypes/remote-workspace-host/native.sh [remote|local|ask]   (default: remote)
#
#   remote  starts straight in a Remote session (title gets the cloud)
#   local   starts local; press ctrl+e inside to switch to Remote and watch the title change
#   ask     shows the Local/Remote question first
#
# Settings are throwaway: the prototype's saved defaults live in a temp folder that is deleted on exit,
# so your real ~/.config/kimchi preferences are untouched. Kimchi itself still runs as you.
set -euo pipefail

mode="${1:-remote}"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
binary="$repo/dist/bin/kimchi"

if [ ! -x "$binary" ]; then
	echo "dist/bin/kimchi not found. Build it first:  pnpm run build:binary" >&2
	exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/kimchi-native-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

case "$mode" in
remote) prefs='{"startLocation":"remote","defaultWorkspace":{"workspaceName":"storefront-redesign","templateName":"team-frontend","pinned":false}}' ;;
local) prefs='{"startLocation":"local"}' ;;
ask) prefs='{"startLocation":"ask"}' ;;
*)
	echo "usage: $0 [remote|local|ask]" >&2
	exit 2
	;;
esac

printf '%s\n' "$prefs" >"$tmp/prefs.json"
printf '{"workspaces":"one"}\n' >"$tmp/account.json"
printf '{"folder":"git"}\n' >"$tmp/folder.json"

cd "$repo"
KIMCHI_REMOTE_PROTOTYPE_PREFS="$tmp/prefs.json" \
	KIMCHI_REMOTE_PROTOTYPE_ACCOUNT="$tmp/account.json" \
	KIMCHI_REMOTE_PROTOTYPE_FOLDER="$tmp/folder.json" \
	"$binary" --plan=true
