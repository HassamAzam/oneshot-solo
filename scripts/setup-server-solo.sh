#!/usr/bin/env bash
# Oneshot Solo server setup — installs Solo BESIDE an already-installed oneshot on the
# same Ubuntu/Debian host, as the same `oneshot` user, in its own tree. Idempotent: every
# step checks first and does nothing when the host already has it, so re-running is
# always safe (and is how you upgrade: git pull, then run it again).
#
#   sudo scripts/setup-server-solo.sh [--env-file /etc/oneshot-solo/solo.env] [--start]
#   scripts/setup-server-solo.sh --check [--env-file ...]     report only, change nothing
#
# It REQUIRES oneshot's scripts/setup-server.sh to have run first: packages, Python 3.12,
# Node 22, the Claude CLI, the `oneshot` user, Postgres with the hrdb_baseline template,
# Redis, the git credential helper. It refuses otherwise and names what is missing.
# docs/SERVER-SETUP.md is the walkthrough; deploy/solo.env.example lists every key.
set -euo pipefail

ENV_FILE=/etc/oneshot-solo/solo.env
CHECK=0
START=0
ORIG_ARGS=("$@")
SELF_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOLO_DIR="${SOLO_DIR:-/srv/oneshot-solo}"
ONESHOT_DIR="${ONESHOT_DIR:-/srv/oneshot}"
ONESHOT_ENV="${ONESHOT_ENV:-/etc/oneshot/oneshot.env}"
SVC_USER=oneshot
SVC_HOME=/home/oneshot
NODE_MAJOR=22
PY=python3.12
SUPERPOWERS_REPO=https://github.com/obra/superpowers

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  cat <<'EOF'

Options:
  --env-file PATH   Solo's server env file (default /etc/oneshot-solo/solo.env)
  --check           report what is missing; change nothing; exit 1 if anything is
  --start           (re)start the Solo services at the end (default: enable only)
  -h, --help        this text
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift 2 ;;
    --check) CHECK=1; shift ;;
    --start) START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  G=$'\e[32m' Y=$'\e[33m' R=$'\e[31m' B=$'\e[1m' X=$'\e[0m'
else
  G='' Y='' R='' B='' X=''
fi
MISSING=0
step() { printf '\n%s==> %s%s\n' "$B" "$*" "$X"; }
ok()   { printf '  %sok%s    %s\n' "$G" "$X" "$*"; }
did()  { printf '  %sdid%s   %s\n' "$G" "$X" "$*"; }
due()  { printf '  %sdue%s   %s\n' "$Y" "$X" "$*"; MISSING=$((MISSING + 1)); }
warn() { printf '  %swarn%s  %s\n' "$Y" "$X" "$*"; }
die()  { printf '  %sFAIL%s  %s\n' "$R" "$X" "$1" >&2; [ -n "${2:-}" ] && printf '        fix: %s\n' "$2" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
# In --check mode a hard failure is reported and counted, not fatal, so the whole list prints.
need() { if [ "$CHECK" = 1 ]; then due "$1${2:+ — fix: $2}"; else die "$1" "${2:-}"; fi; }

# ------------------------------------------------------------------ env files

is_placeholder() { case "$1" in ""|*REPLACE_ME*) return 0 ;; *) return 1 ;; esac; }

# Parse KEY=value lines without sourcing (values may hold $, quotes, spaces).
declare -A CFG=() ONE=()
load_env() {
  local -n into="$2"
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in ''|'#'*) continue ;; esac
    line="${line#export }"
    key="${line%%=*}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    val="${line#*=}"
    if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
    # shellcheck disable=SC2034  # a nameref: the write lands in the caller's array
    into["$key"]="$val"
  done < "$1"
}
cfg() { local v="${CFG[$1]:-}"; if is_placeholder "$v"; then printf '%s' "${2:-}"; else printf '%s' "$v"; fi; }
one() { local v="${ONE[$1]:-}"; if is_placeholder "$v"; then printf '%s' "${2:-}"; else printf '%s' "$v"; fi; }

step "Platform"
if [ "$CHECK" = 0 ] && [ "$(id -u)" != 0 ]; then
  die "must run as root (or with sudo) to install services" "sudo $0 ${ORIG_ARGS[*]:-}"
fi
[ "$CHECK" = 1 ] && [ "$(id -u)" != 0 ] && warn "not root: root-only files (the env files, Postgres, the seed) are reported, not inspected"
ok "$( [ "$(id -u)" = 0 ] && echo root || echo "uid $(id -u), check only")"

step "Env file $ENV_FILE"
if [ ! -f "$ENV_FILE" ]; then
  if [ "$CHECK" = 1 ]; then
    due "$ENV_FILE does not exist — copy deploy/solo.env.example there and fill it in"
  else
    install -d -m 0700 "$(dirname "$ENV_FILE")"
    install -m 0600 "$SELF_ROOT/deploy/solo.env.example" "$ENV_FILE"
    die "wrote a template to $ENV_FILE — fill in every REPLACE_ME, then re-run" "\$EDITOR $ENV_FILE"
  fi
elif [ ! -r "$ENV_FILE" ]; then
  warn "not root: $ENV_FILE is not readable — its keys are not checked"
else
  load_env "$ENV_FILE" CFG
  perms="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE")"
  [ "$perms" = 600 ] || [ "$perms" = 400 ] || warn "$ENV_FILE is mode $perms — it holds secrets; chmod 600"
  missing=()
  for k in GITLAB_REPO_URL ONESHOT_PICKUP_LABEL WORK_REPO ONESHOT_SEED_FROM WT_ROOT CONTEXT_REPO DB_NAME DB_USER DB_PASSWORD \
           REDIS_URL ONESHOT_PORT ONESHOT_TEST_LOGIN ONESHOT_DASHBOARD_TOKEN BOARD_SESSION_SECRET \
           ONESHOT_SUPERPOWERS_PATH; do
    is_placeholder "${CFG[$k]:-}" && missing+=("$k")
  done
  if is_placeholder "${CFG[GITLAB_TOKEN]:-}" && is_placeholder "${CFG[ONESHOT_GITLAB_TOKEN]:-}"; then missing+=("GITLAB_TOKEN"); fi
  case "$(cfg ONESHOT_TEST_LOGIN)" in *:*|'') ;; *) missing+=("ONESHOT_TEST_LOGIN must be email:password") ;; esac
  if [ ${#missing[@]} -gt 0 ]; then
    need "unset or placeholder in $ENV_FILE: ${missing[*]}" "edit $ENV_FILE (deploy/solo.env.example documents each key)"
  else
    ok "every required key is set"
  fi
fi
if [ -r "$ONESHOT_ENV" ]; then load_env "$ONESHOT_ENV" ONE; ok "oneshot's env read from $ONESHOT_ENV (for the collision checks)"
elif [ -f "$ONESHOT_ENV" ]; then warn "not root: $ONESHOT_ENV not readable — collision checks use oneshot's defaults"
else need "$ONESHOT_ENV missing — oneshot is not installed on this host" "run $ONESHOT_DIR/scripts/setup-server.sh first"; fi

WORK_REPO="$(cfg WORK_REPO /srv/erp-solo)"
SEED="$(cfg ONESHOT_SEED_FROM "$WORK_REPO")"
WT_ROOT="$(cfg WT_ROOT /srv/erp-solo-wt)"
DB_NAME="$(cfg DB_NAME hrdb_solo)"
DB_USER="$(cfg DB_USER oneshot)"
DB_PASSWORD="$(cfg DB_PASSWORD)"
REDIS_URL="$(cfg REDIS_URL redis://127.0.0.1:6379/20)"
APP_PORT="$(cfg ONESHOT_PORT 8200)"
BOARD_PORT="$(cfg BOARD_PORT 3101)"
BOARD_DB="$(cfg BOARD_DB_NAME oneshot_board_solo)"
BOARD_DIR="$(cfg BOARD_DIR /srv/oneshot-board)"
BOARD_ENV="$(dirname "$ENV_FILE")/board.env"
REPO_URL="$(cfg GITLAB_REPO_URL)"
SP_PATH="$(cfg ONESHOT_SUPERPOWERS_PATH /srv/superpowers)"
BASELINE="$(one ONESHOT_DB_BASELINE "$(one DB_NAME hrdb)_baseline")"
for ident in "$DB_NAME" "$DB_USER" "$BOARD_DB"; do
  [[ "$ident" =~ ^[a-z_][a-z0-9_]*$ ]] || die "DB_NAME/DB_USER '$ident' is not a plain lower-case identifier" "use letters, digits and _"
done
for p in "$WORK_REPO" "$SEED" "$WT_ROOT" "$SP_PATH" "$(cfg CONTEXT_REPO "$WORK_REPO")"; do
  case "$p" in /*) ;; *) die "path '$p' is not absolute (systemd does not expand ~)" "use absolute paths in $ENV_FILE" ;; esac
done

# ------------------------------------------------------ oneshot prerequisites

step "oneshot prerequisites (installed by $ONESHOT_DIR/scripts/setup-server.sh)"
FIX_ONESHOT="run $ONESHOT_DIR/scripts/setup-server.sh first"
if id "$SVC_USER" >/dev/null 2>&1; then ok "user $SVC_USER"; else need "user $SVC_USER does not exist" "$FIX_ONESHOT"; fi
SVC_HOME="$(getent passwd "$SVC_USER" 2>/dev/null | cut -d: -f6 || echo "$SVC_HOME")"; SVC_HOME="${SVC_HOME:-/home/oneshot}"
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if have node && [ "$(node_major)" -ge "$NODE_MAJOR" ]; then ok "node $(node --version)"; else need "node >= $NODE_MAJOR missing" "$FIX_ONESHOT"; fi
if have "$PY"; then ok "$("$PY" --version)"; else need "$PY missing" "$FIX_ONESHOT"; fi
if have claude; then ok "claude $(claude --version 2>/dev/null | head -1)"; else need "claude CLI missing" "$FIX_ONESHOT"; fi
if have psql; then ok "psql"; else need "psql missing" "$FIX_ONESHOT"; fi
if have redis-cli && redis-cli ping 2>/dev/null | grep -q PONG; then ok "redis answers PONG"; else need "redis not running" "$FIX_ONESHOT"; fi
if [ -f "$ONESHOT_DIR/scripts/provision-seed.cjs" ]; then ok "$ONESHOT_DIR/scripts/provision-seed.cjs (reused for the Solo seed)"
else need "$ONESHOT_DIR/scripts/provision-seed.cjs missing" "$FIX_ONESHOT"; fi
if [ "$(id -u)" != 0 ]; then warn "not root: git credential helper not inspected"
elif [ -n "$REPO_URL" ] && printf '%s' "$REPO_URL" | grep -q '^https://' && id "$SVC_USER" >/dev/null 2>&1; then
  git_origin="$(printf '%s' "$REPO_URL" | sed -E 's#^(https://[^/]+).*#\1#')"
  helper="$(runuser -u "$SVC_USER" -- env HOME="$SVC_HOME" git config --global --get-all "credential.$git_origin.helper" 2>/dev/null || true)"
  case "$helper" in *git-credential-oneshot.cjs*) ok "git credential helper for $git_origin is oneshot's (same bot token answers Solo's sessions)" ;;
    *) need "git credential helper for $git_origin is not oneshot's — Solo's sessions could not fetch or push" "$FIX_ONESHOT" ;; esac
fi

# --------------------------------------------------------------- collisions

step "Collisions with oneshot"
# Every port oneshot's env names, plus the webpack pair (+1000) of each Django port.
expand_ports() {
  local spec="$1" item lo hi items
  IFS=',' read -ra items <<<"$spec"
  for item in "${items[@]}"; do
    item="${item// /}"; [ -n "$item" ] || continue
    if [[ "$item" =~ ^([0-9]+)-([0-9]+)$ ]]; then lo="${BASH_REMATCH[1]}"; hi="${BASH_REMATCH[2]}"; seq "$lo" "$hi"
    elif [[ "$item" =~ ^[0-9]+$ ]]; then echo "$item"; fi
  done
}
declare -A TAKEN=()
take() { local p; for p in $(expand_ports "$2"); do TAKEN["$p"]="$1"; TAKEN["$((p + 1000))"]="$1 webpack"; done; }
take "PORT_POOL" "$(one PORT_POOL 8000-8002)"
take "ONESHOT_APP_PORTS" "$(one ONESHOT_APP_PORTS)"
take "ONESHOT_LOCAL_TESTS_PORT" "$(one ONESHOT_LOCAL_TESTS_PORT)"
TAKEN["$(one ONESHOT_LOCAL_TESTS_FE_PORT 0)"]="ONESHOT_LOCAL_TESTS_FE_PORT"
TAKEN["$(one BOARD_PORT 3100)"]="oneshot board"
collide=0
for pair in "ONESHOT_PORT=$APP_PORT" "ONESHOT_PORT+1000=$((APP_PORT + 1000))" "BOARD_PORT=$BOARD_PORT"; do
  name="${pair%%=*}"; port="${pair#*=}"
  if [ -n "${TAKEN[$port]:-}" ]; then need "Solo $name=$port collides with oneshot's ${TAKEN[$port]}" "pick another port in $ENV_FILE"; collide=1; fi
done
[ "$collide" = 0 ] && ok "ports $APP_PORT/$((APP_PORT + 1000)) (app) and $BOARD_PORT (board) are not oneshot's"
if have ss; then
  for port in "$APP_PORT" "$((APP_PORT + 1000))" "$BOARD_PORT"; do
    if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$port$"; then
      if systemctl is-active --quiet oneshot-solo-conductor oneshot-solo-board 2>/dev/null; then ok "port $port is in use by a Solo unit"
      else warn "port $port is already listening — something else holds it"; fi
    fi
  done
fi
redis_idx="${REDIS_URL##*/}"
case "$redis_idx" in
  ''|*[!0-9]*) need "REDIS_URL '$REDIS_URL' does not end in a database index" "redis://127.0.0.1:6379/20" ;;
  0|1|2|3|4|5|6|7|8|9|10|11|15) need "Redis index $redis_idx is oneshot's (0 seed, 1-11 runs, 15 local tests)" "use 20" ;;
  *) if [ "$redis_idx" -lt 32 ]; then ok "Redis index $redis_idx is free of oneshot's"; else need "Redis index $redis_idx is past Redis's 32 databases" "use 20"; fi ;;
esac
for pair in "WORK_REPO=$(one WORK_REPO /srv/erp)" "WT_ROOT=$(one WT_ROOT /srv/erp-wt)"; do
  theirs="${pair#*=}"
  for mine in "$WORK_REPO" "$SEED" "$WT_ROOT"; do
    [ "$mine" = "$theirs" ] && need "Solo path $mine is oneshot's ${pair%%=*}" "Solo needs its own clone and worktree root"
  done
done
case "$DB_NAME" in
  "$(one DB_NAME hrdb)"|"$BASELINE") need "DB_NAME $DB_NAME is oneshot's database or its baseline template" "use hrdb_solo" ;;
  oneshot_run_*) need "DB_NAME $DB_NAME would be swept by oneshot's rundb sweep" "use hrdb_solo" ;;
  *) ok "database name $DB_NAME is Solo's alone" ;;
esac
[ "$(one DB_PASSWORD x)" = "$DB_PASSWORD" ] || warn "DB_PASSWORD differs from oneshot's — the role $DB_USER has one password; the seed's connection will fail if this one is wrong"

# ------------------------------------------------------------------ dirs

step "Directories"
# The seed is created empty and owned by the service user: its parent (/srv) is root's, and
# provision-seed clones into an existing empty directory but cannot create one there.
for d in "$SEED" "$WT_ROOT" "$WT_ROOT/logs" "$(dirname "$SEED")/logs" "$(dirname "$ENV_FILE")"; do
  if [ -d "$d" ]; then ok "$d"
  elif [ "$CHECK" = 1 ]; then due "$d missing"
  else install -d -m 0755 -o "$SVC_USER" -g "$SVC_USER" "$d" && did "created $d"
  fi
done
if [ "$CHECK" = 0 ]; then
  chmod 0700 "$(dirname "$ENV_FILE")"; chown "$SVC_USER:$SVC_USER" "$(dirname "$ENV_FILE")" "$ENV_FILE"; chmod 600 "$ENV_FILE"
  chown "$SVC_USER:$SVC_USER" "$WT_ROOT"
fi
if [ ! -f "$SOLO_DIR/package.json" ]; then
  need "$SOLO_DIR is not an Oneshot Solo checkout" "git clone -b fable-lead <solo repo> $SOLO_DIR && sudo $SOLO_DIR/scripts/setup-server-solo.sh"
elif [ "$CHECK" = 0 ]; then
  [ "$SELF_ROOT" = "$SOLO_DIR" ] || warn "running $SELF_ROOT/scripts/setup-server-solo.sh but installing $SOLO_DIR"
  [ -L "$SOLO_DIR/node_modules" ] && die "$SOLO_DIR/node_modules is a symlink" "remove it; the server needs its own install"
  chown -R "$SVC_USER:$SVC_USER" "$SOLO_DIR"
  ok "$SOLO_DIR owned by $SVC_USER"
fi

as_svc() { (cd "$SOLO_DIR" && runuser -u "$SVC_USER" -- env HOME="$SVC_HOME" PATH="$PATH" NO_COLOR=1 "$@"); }

# ---------------------------------------------------------------- postgres

pg() { runuser -u postgres -- psql -XAtq -v ON_ERROR_STOP=1 "$@"; }

step "Postgres: $DB_NAME from template $BASELINE"
if [ "$CHECK" = 1 ] && [ "$(id -u)" != 0 ]; then warn "not root: Postgres not inspected"
elif ! id postgres >/dev/null 2>&1 || ! pg -c 'SELECT 1' >/dev/null 2>&1; then need "Postgres not answering" "$FIX_ONESHOT"
else
  if [ "$(pg -c "SELECT 1 FROM pg_database WHERE datname = '$BASELINE'")" != 1 ]; then
    need "template $BASELINE missing — oneshot's per-run baseline is what Solo's database is cloned from" "cd $ONESHOT_DIR && sudo -u $SVC_USER node scripts/app.cjs baseline --refresh --terminate"
  elif [ "$(pg -c "SELECT 1 FROM pg_database WHERE datname = '$DB_NAME'")" = 1 ]; then ok "database $DB_NAME"
  elif [ "$CHECK" = 1 ]; then due "database $DB_NAME missing — CREATE DATABASE $DB_NAME OWNER $DB_USER TEMPLATE $BASELINE"
  else
    pg -c "CREATE DATABASE $DB_NAME OWNER $DB_USER TEMPLATE $BASELINE" >/dev/null \
      || die "could not create $DB_NAME from $BASELINE" "the template has open connections? retry when oneshot is not refreshing its baseline"
    did "created database $DB_NAME (TEMPLATE $BASELINE)"
  fi
  PGPASS="$SVC_HOME/.pgpass"
  if [ -f "$PGPASS" ] && grep -q ":$DB_USER:" "$PGPASS"; then ok "$PGPASS has the $DB_USER role (oneshot wrote it)"
  else need "$PGPASS lacks the $DB_USER role — psql runs with -w and never prompts" "$FIX_ONESHOT"; fi
fi

step "Peer state dirs (ONESHOT_PEER_STATE_DIRS)"
IFS=',' read -ra peers <<<"$(cfg ONESHOT_PEER_STATE_DIRS)"
for peer in "${peers[@]}"; do
  peer="${peer// /}"; [ -n "$peer" ] || continue
  if [ -d "$peer" ]; then ok "$peer"; else warn "$peer does not exist — oneshot's quota park would not park Solo"; fi
done

step "Redis index $redis_idx"
if have redis-cli && [[ "$redis_idx" =~ ^[0-9]+$ ]]; then
  keys="$(redis-cli -n "$redis_idx" dbsize 2>/dev/null || echo '?')"
  if [ "$keys" = 0 ]; then ok "redis db $redis_idx is empty"; else warn "redis db $redis_idx holds $keys key(s) — Solo's own from an earlier run, or somebody else's"; fi
fi

# ----------------------------------------------------------- superpowers

step "superpowers skills ($SP_PATH)"
if [ -f "$SP_PATH/skills/brainstorming/SKILL.md" ] && [ -f "$SP_PATH/skills/writing-plans/SKILL.md" ]; then ok "brainstorming and writing-plans present"
elif [ "$CHECK" = 1 ]; then due "$SP_PATH lacks skills/brainstorming/SKILL.md or skills/writing-plans/SKILL.md — git clone $SUPERPOWERS_REPO $SP_PATH"
else
  install -d -m 0755 -o "$SVC_USER" -g "$SVC_USER" "$SP_PATH"
  runuser -u "$SVC_USER" -- env HOME="$SVC_HOME" git clone -q --depth 1 "$SUPERPOWERS_REPO" "$SP_PATH" \
    || die "could not clone $SUPERPOWERS_REPO" "github.com reachable? (some VPN profiles block it)"
  [ -f "$SP_PATH/skills/brainstorming/SKILL.md" ] || die "$SP_PATH has no skills/brainstorming/SKILL.md after the clone" "the plugin layout changed; check $SUPERPOWERS_REPO"
  did "cloned superpowers into $SP_PATH"
fi

# --------------------------------------------------------- as the service user

step "Solo install ($SOLO_DIR)"
lock_hash() { sha256sum "$1/package-lock.json" | cut -d' ' -f1; }
if [ ! -f "$SOLO_DIR/package-lock.json" ]; then due "no package-lock.json in $SOLO_DIR"
elif [ -f "$SOLO_DIR/node_modules/.oneshot-lock.sha256" ] \
  && [ "$(cat "$SOLO_DIR/node_modules/.oneshot-lock.sha256")" = "$(lock_hash "$SOLO_DIR")" ]; then
  ok "node_modules matches package-lock.json"
elif [ "$CHECK" = 1 ]; then due "npm ci in $SOLO_DIR"
else
  as_svc npm ci --no-audit --no-fund
  lock_hash "$SOLO_DIR" | as_svc tee node_modules/.oneshot-lock.sha256 >/dev/null
  did "npm ci"
fi

step "Playwright chromium"
pw_cache="$(cfg PLAYWRIGHT_BROWSERS_PATH "$(one PLAYWRIGHT_BROWSERS_PATH "$SVC_HOME/.cache/ms-playwright")")"
if ls -d "$pw_cache"/chromium-* >/dev/null 2>&1; then ok "chromium in $pw_cache (shared with oneshot)"
elif [ "$CHECK" = 1 ]; then due "chromium not installed in $pw_cache"
else
  as_svc env PLAYWRIGHT_BROWSERS_PATH="$pw_cache" npx --no-install playwright install chromium
  ls -d "$pw_cache"/chromium-* >/dev/null 2>&1 || die "playwright install finished but no chromium-* is in $pw_cache" "cdn.playwright.dev reachable? — re-run"
  did "installed chromium into $pw_cache"
fi

step "Solo .env ($SOLO_DIR/.env from $ENV_FILE)"
if [ -f "$SOLO_DIR/.env" ] && cmp -s "$ENV_FILE" "$SOLO_DIR/.env"; then ok ".env current"
elif [ "$CHECK" = 1 ]; then due ".env missing or differs from $ENV_FILE"
else install -m 0600 -o "$SVC_USER" -g "$SVC_USER" "$ENV_FILE" "$SOLO_DIR/.env"; did "installed $ENV_FILE as $SOLO_DIR/.env (mode 600)"
fi

step "Seed ($SEED, via $ONESHOT_DIR/scripts/provision-seed.cjs)"
if [ -f "$ONESHOT_DIR/scripts/provision-seed.cjs" ] && have node && [ -r "$ENV_FILE" ]; then
  if [ "$CHECK" = 1 ]; then
    if [ "$(id -u)" = 0 ] && id "$SVC_USER" >/dev/null 2>&1; then
      (cd "$ONESHOT_DIR" && runuser -u "$SVC_USER" -- env HOME="$SVC_HOME" PATH="$PATH" NO_COLOR=1 node scripts/provision-seed.cjs --env-file "$ENV_FILE" --check) || MISSING=$((MISSING + 1))
    else warn "not root: seed not inspected"; fi
  else
    (cd "$ONESHOT_DIR" && runuser -u "$SVC_USER" -- env HOME="$SVC_HOME" PATH="$PATH" NO_COLOR=1 node scripts/provision-seed.cjs --env-file "$ENV_FILE")
  fi
fi

# ------------------------------------------------------------------- board

# Solo's operator UI: the oneshot-board app (oneshot's checkout, built by oneshot's setup) run a
# second time with BOARD_FLAVOR=solo on BOARD_PORT. It reads Solo's runs, report pages and queue
# through scripts/board-feed.ts here, keeps its accounts in its own database BOARD_DB_NAME, and
# also signs in the accounts of Solo's state/dashboard-users.json.
step "Solo board ($BOARD_DIR as BOARD_FLAVOR=solo on :$BOARD_PORT, database $BOARD_DB)"
if [ ! -f "$BOARD_DIR/web/.next/BUILD_ID" ] || [ ! -d "$BOARD_DIR/web/node_modules/pg" ]; then
  need "$BOARD_DIR is not a built oneshot-board checkout" "set ONESHOT_BOARD=1 in $ONESHOT_ENV and run $ONESHOT_DIR/scripts/setup-server.sh"
else
  ok "$BOARD_DIR built"
  if [ "$CHECK" = 1 ] && [ "$(id -u)" != 0 ]; then warn "not root: board database not inspected"
  elif [ "$(pg -c "SELECT 1 FROM pg_database WHERE datname = '$BOARD_DB'")" = 1 ]; then ok "database $BOARD_DB"
  elif [ "$CHECK" = 1 ]; then due "database $BOARD_DB missing"
  else pg -c "CREATE DATABASE $BOARD_DB OWNER $DB_USER" >/dev/null && did "created database $BOARD_DB (empty: accounts and roles)"
  fi
  if have node; then
    urlenc() { node -p 'encodeURIComponent(process.argv[1]).replace(/[!\x27()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())' "$1"; }
    db_url="postgresql://$(urlenc "$DB_USER"):$(urlenc "$DB_PASSWORD")@127.0.0.1:$(cfg DB_PORT 5432)/$BOARD_DB"
    tmp_env="$(mktemp)"
    cat > "$tmp_env" <<ENV
# Written by scripts/setup-server-solo.sh from $ENV_FILE — edit that file and re-run, not this one.
DATABASE_URL="$db_url"
SESSION_SECRET=$(cfg BOARD_SESSION_SECRET)
RETENTION_DAYS=0
PORT=$BOARD_PORT
BOARD_FLAVOR=solo
BOARD_HARNESS_HOME=$SOLO_DIR
BOARD_HARNESS_ENV_FILE=$ENV_FILE
BOARD_DASHBOARD_USERS=$SOLO_DIR/state/dashboard-users.json
BOARD_API_TOKEN=$(cfg ONESHOT_DASHBOARD_TOKEN)
ENV
    if [ -f "$BOARD_ENV" ] && cmp -s "$tmp_env" "$BOARD_ENV"; then ok "$BOARD_ENV current"
    elif [ "$CHECK" = 1 ]; then due "$BOARD_ENV missing or out of date"
    else install -m 0600 -o "$SVC_USER" -g "$SVC_USER" "$tmp_env" "$BOARD_ENV"; did "wrote $BOARD_ENV (mode 600)"
    fi
    rm -f "$tmp_env"
    if [ "$CHECK" = 0 ]; then
      (cd "$BOARD_DIR/web" && runuser -u "$SVC_USER" -- env HOME="$SVC_HOME" PATH="$PATH" DATABASE_URL="$db_url" USE_ENV_LOCAL=0 node scripts/db-migrate.mjs >/dev/null) \
        && ok "board schema applied to $BOARD_DB" || need "applying the board schema to $BOARD_DB failed" "cd $BOARD_DIR/web && sudo -u $SVC_USER env DATABASE_URL=… npm run db:migrate"
    fi
  else need "node missing — $BOARD_ENV not written" "$FIX_ONESHOT"
  fi
fi

# ----------------------------------------------------------------- systemd

step "systemd units"
UNITS=(oneshot-solo-conductor.service oneshot-solo-board.service oneshot-solo-window.service oneshot-solo-window.timer)
ENABLE=(oneshot-solo-conductor.service oneshot-solo-board.service oneshot-solo-window.timer)
if ! have systemctl || [ ! -d /run/systemd/system ]; then
  warn "systemd is not running here — units not installed"
else
  changed=0
  # The dashboard (:8788) is retired: the Solo board on BOARD_PORT serves every page it had.
  if [ -f /etc/systemd/system/oneshot-solo-dashboard.service ]; then
    if [ "$CHECK" = 1 ]; then due "retired oneshot-solo-dashboard.service still installed"
    else
      systemctl disable --now oneshot-solo-dashboard.service >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/oneshot-solo-dashboard.service; changed=1
      did "removed the retired oneshot-solo-dashboard.service (the Solo board on :$BOARD_PORT replaces it)"
    fi
  fi
  for u in "${UNITS[@]}"; do
    src="$SOLO_DIR/deploy/systemd/$u"; dst="/etc/systemd/system/$u"
    [ -f "$src" ] || src="$SELF_ROOT/deploy/systemd/$u"
    if [ -f "$dst" ] && cmp -s "$src" "$dst"; then ok "$u current"
    elif [ "$CHECK" = 1 ]; then due "$u not installed or out of date"
    else install -m 0644 "$src" "$dst"; changed=1; did "installed $dst"
    fi
  done
  if [ "$CHECK" = 0 ]; then
    [ "$changed" = 1 ] && systemctl daemon-reload
    if systemctl enable "${ENABLE[@]}" >/dev/null 2>&1; then ok "enabled ${ENABLE[*]}"; else need "systemctl enable failed for ${ENABLE[*]}" "journalctl -xe"; fi
    if [ "$START" = 1 ]; then systemctl restart "${ENABLE[@]}" && did "(re)started ${ENABLE[*]} (the conductor only inside ONESHOT_WINDOW)"
    else ok "not started (pass --start, or: sudo systemctl start ${ENABLE[*]})"; fi
  else
    for u in "${ENABLE[@]}"; do
      if systemctl is-enabled --quiet "$u" 2>/dev/null; then ok "$u enabled"; else due "$u not enabled"; fi
    done
  fi
fi

# --------------------------------------------------------- final verdict

step "Doctor (npm run doctor -- --no-probe)"
if [ "$CHECK" = 0 ] && [ -f "$SOLO_DIR/.env" ] && [ -d "$SOLO_DIR/node_modules" ]; then
  as_svc npm run --silent doctor -- --no-probe || MISSING=$((MISSING + 1))
else
  ok "skipped (run it by hand: sudo -u $SVC_USER -H bash -c 'cd $SOLO_DIR && npm run doctor')"
fi

echo
if [ "$MISSING" -gt 0 ]; then
  printf '%s%d item(s) need attention%s — see the due/FAIL lines above.\n' "$R" "$MISSING" "$X"
  exit 1
fi
printf '%sSolo ready beside oneshot.%s ' "$G" "$X"
[ "$CHECK" = 1 ] && echo "(check only)" || echo "Logs: journalctl -u oneshot-solo-conductor -f"
