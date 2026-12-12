#!/usr/bin/env bash
# Records which dev-work role a session has run and refuses the other role in the same session, so an agent that
# wrote the code never reviews it. Usage: session-role.sh <develop|review> <session-id>
# Exit 0: the role is recorded, or the session already ran it. Exit 2: no usable session id. Exit 3: the session
# already ran the other role.
set -eu

role=${1:-}
id=${2:-}
case $role in
  develop | review) ;;
  *) echo "usage: session-role.sh <develop|review> <session-id>" >&2; exit 2 ;;
esac
if [[ ! $id =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo 'no session id: ${CLAUDE_SESSION_ID} was not substituted' >&2
  exit 2
fi

dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/dev-work/sessions"
file="$dir/$id"
if [[ -f $file ]]; then
  ran=$(<"$file")
  if [[ $ran == "$role" ]]; then
    exit 0
  fi
  if [[ $ran == develop || $ran == review ]]; then
    other=$ran
    echo "This session already ran /dev-work:$other. Run /dev-work:$role in a separate session." >&2
    exit 3
  fi
fi
mkdir -p "$dir"
printf '%s\n' "$role" > "$file"
