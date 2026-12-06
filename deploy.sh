#!/usr/bin/env bash
# Deploy the web players to pi5 in one step.   ./deploy.sh [--dry-run]
#
#  1. refuses to run with uncommitted changes, off main, or behind GitHub
#  2. stamps cache-busting versions (tools/stamp.mjs) and commits them if they changed
#  3. runs the checks (tools/test.mjs)
#  4. pushes to GitHub, pulls into /var/www/discovery-radio on pi5
#  5. confirms both sites serve the new stamps
set -euo pipefail

PI=${PI:-john@pi5.home}
WEBROOT=/var/www/discovery-radio
DRY=0; [[ ${1:-} == --dry-run ]] && DRY=1

cd "$(dirname "$0")"
say() { printf '\n==> %s\n' "$*"; }
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }

say "Checking the working tree"
[[ $(git symbolic-ref --short HEAD) == main ]] || die "not on main"
[[ -z $(git status --porcelain) ]] || { git status -s; die "commit or discard changes first"; }
git fetch -q origin
[[ -z $(git rev-list HEAD..origin/main) ]] || die "behind origin/main: pull first"

say "Stamping asset versions"
if [[ $DRY == 1 ]]; then
  node tools/stamp.mjs --check || echo "(would stamp and commit)"
else
  node tools/stamp.mjs
  if [[ -n $(git status --porcelain) ]]; then
    git commit -qam "Stamp asset versions" && echo "committed $(git rev-parse --short HEAD)"
  fi
fi

say "Running checks"
node tools/test.mjs

ahead=$(git rev-list --count origin/main..HEAD)
if [[ $DRY == 1 ]]; then
  say "Dry run: would push $ahead commit(s) and pull $(git rev-parse --short HEAD) into $PI:$WEBROOT"
  exit 0
fi

say "Pushing $ahead commit(s) to GitHub"
git push -q origin main

say "Pulling on pi5"
remote=$(ssh "$PI" "sudo git -C $WEBROOT pull -q --ff-only && git -C $WEBROOT rev-parse HEAD")
[[ $remote == $(git rev-parse HEAD) ]] || die "pi5 is at ${remote:0:7}, expected $(git rev-parse --short HEAD)"
echo "pi5 at ${remote:0:7}"

say "Verifying the live sites"
check() {  # host page-file
  local want; want=$(grep -o 'app\.js?v=[0-9a-f]*' "$2")
  if curl -fsS --max-time 10 "http://$1/" | grep -q "$want"; then echo "  ok    $1 serves $want"
  else echo "  FAIL  $1 does not serve $want"; return 1; fi
}
module_check() {  # url of a shared module
  if curl -fsS --max-time 10 -o /dev/null "$1"; then echo "  ok    $1"
  else echo "  FAIL  $1"; return 1; fi
}
redirect_check() {  # url expected-location: the retired WJC3 player's addresses (Caddy)
  local got; got=$(curl -sS --max-time 10 -o /dev/null -w '%{redirect_url}' "$1")
  if [[ $got == "$2" ]]; then echo "  ok    $1 -> $2"
  else echo "  FAIL  $1 -> ${got:-no redirect} (expected $2)"; return 1; fi
}
bad=0
check discovery.home index.html || bad=1
redirect_check http://wjc3.home/ 'http://discovery.home/#wjc3' || bad=1
module_check http://discovery.home/shared/screens.js || bad=1
[[ $bad == 0 ]] || die "pi5 pulled the new commit but a site isn't serving it (cached? Caddy down?)"
say "Deployed $(git rev-parse --short HEAD)"
