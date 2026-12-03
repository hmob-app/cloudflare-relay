#!/usr/bin/env bash
# Deploy the hmob relay to your own Cloudflare account, then point this host's
# hmob at it.
#
#   scripts/deploy.sh [--name NAME] [--domain HOST] [--location HINT] [--rotate] [--skip-hmob]
#   scripts/deploy.sh --delete [--name NAME]
#
#   --name NAME       Worker name, also the first label of its address (default hmob-relay)
#   --domain HOST     serve the relay at HOST, a hostname in a zone of this account
#                     (e.g. relay.example.com); Cloudflare creates its DNS record
#                     and certificate. Pass it on every later deployment too.
#   --location HINT   where the relay's Durable Object lives, near your host:
#                     wnam enam sam weur eeur apac oc afr me. Only the first
#                     deployment of a Worker name places it.
#   --rotate          replace the relay credential; every phone must scan a new QR
#   --skip-hmob       deploy only, do not touch the local hmob configuration
#   --delete          remove the Worker and its relay state from Cloudflare
#
# Log in once first: `npx wrangler login`. The credential is generated here,
# uploaded with the Worker from a 0600 file that is deleted afterwards, and handed
# to hmob through the environment. It never appears in argv or in any output.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="hmob-relay"
LOCATION=""
DOMAIN=""
ROTATE=false
SKIP_HMOB=false
DELETE=false

usage() { sed -n '2,/^[^#]/p' "$0" | sed '$d; s/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:?--name needs a value}"; shift 2 ;;
    --domain) DOMAIN="${2:?--domain needs a value}"; shift 2 ;;
    --location) LOCATION="${2:?--location needs a value}"; shift 2 ;;
    --rotate) ROTATE=true; shift ;;
    --skip-hmob) SKIP_HMOB=true; shift ;;
    --delete) DELETE=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# Worker names: lower-case letters, digits and dashes, at most 63 characters.
if ! [[ "$NAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
  echo "invalid --name '$NAME': use lower-case letters, digits and dashes" >&2
  exit 2
fi
# A plain hostname: labels of letters, digits and dashes, no scheme, port or path.
if [ -n "$DOMAIN" ] && ! [[ "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; then
  echo "invalid --domain '$DOMAIN': give a lower-case hostname such as relay.example.com" >&2
  exit 2
fi
case "$LOCATION" in
  ""|wnam|enam|sam|weur|eeur|apac|oc|afr|me) ;;
  *) echo "invalid --location '$LOCATION': one of wnam enam sam weur eeur apac oc afr me" >&2; exit 2 ;;
esac

cd "$HERE"
if [ -z "${WRANGLER:-}" ]; then
  [ -d node_modules/wrangler ] || { echo "→ installing dependencies"; npm ci --no-audit --no-fund; }
  WRANGLER="npx --no-install wrangler"
fi

if [ "$DELETE" = true ]; then
  echo "→ deleting Worker $NAME and its relay state"
  $WRANGLER delete --name "$NAME"
  echo "Done. Phones paired through this relay can no longer connect; run hmob pair --direct, or deploy again."
  exit 0
fi

# Is there already a credential? Then a plain deploy updates the code and keeps it.
# Only "no such Worker" means a first deployment: any other failure (not logged
# in, network) must stop here, or a transient error would rotate the credential
# and lock out every paired phone.
HAS_TOKEN=false
if LIST="$($WRANGLER secret list --name "$NAME" --format json 2>&1)"; then
  if printf '%s' "$LIST" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const json = s.slice(s.indexOf("["));
      try { process.exit(JSON.parse(json).some((x) => x.name === "RELAY_TOKEN") ? 0 : 1); }
      catch { process.exit(1); }
    });'; then
    HAS_TOKEN=true
  fi
elif ! printf '%s' "$LIST" | grep -qE 'Worker "[^"]*" not found|does not exist|10007'; then
  printf '%s\n' "$LIST" >&2
  echo "could not read the Worker's secrets; is wrangler logged in (npx wrangler login)?" >&2
  exit 1
fi

NEW_TOKEN=false
DEPLOY_ARGS=(deploy --name "$NAME")
[ -n "$DOMAIN" ] && DEPLOY_ARGS+=(--domain "$DOMAIN")
[ -n "$LOCATION" ] && DEPLOY_ARGS+=(--var "LOCATION_HINT:$LOCATION")

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
if [ "$HAS_TOKEN" = false ] || [ "$ROTATE" = true ]; then
  NEW_TOKEN=true
  (
    umask 077
    node -e '
      const token = require("node:crypto").randomBytes(32).toString("base64url");
      require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ RELAY_TOKEN: token }));
    ' "$WORK/secrets.json"
  )
  # The secret ships with the version, so the Worker is never live without it.
  DEPLOY_ARGS+=(--secrets-file "$WORK/secrets.json")
fi

echo "→ deploying Worker $NAME"
OUTPUT="$($WRANGLER "${DEPLOY_ARGS[@]}" 2>&1)" || { printf '%s\n' "$OUTPUT" >&2; exit 1; }
printf '%s\n' "$OUTPUT" | grep -vi 'secret' || true

if [ -n "$DOMAIN" ]; then
  HOST="$DOMAIN"
else
  HOST="$(printf '%s\n' "$OUTPUT" | grep -oE 'https://[A-Za-z0-9.-]+\.workers\.dev' | head -n1 | sed 's#^https://##')"
fi
if [ -z "$HOST" ]; then
  echo "could not find the workers.dev address in the deploy output." >&2
  echo "Is workers_dev enabled, and is a workers.dev subdomain registered for this account?" >&2
  exit 1
fi
URL="wss://$HOST"

if [ "$SKIP_HMOB" = true ]; then
  echo "relay: $URL"
  [ "$NEW_TOKEN" = true ] && echo "The new credential was not stored anywhere else; deploy again with --rotate to configure a host."
  exit 0
fi

HMOB_CMD="${HMOB:-$(command -v hmob || echo "$HOME/.local/bin/hmob")}"
if [ ! -x "$HMOB_CMD" ]; then
  echo "relay deployed at $URL, but no hmob was found (set HMOB=/path/to/hmob)." >&2
  [ "$NEW_TOKEN" = true ] && echo "Install hmob, then run this again with --rotate." >&2
  exit 1
fi

if [ "$NEW_TOKEN" = true ]; then
  echo "→ storing the endpoint and credential in the local hmob config"
  HMOB_RELAY_TOKEN="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).RELAY_TOKEN)' "$WORK/secrets.json")"
  export HMOB_RELAY_TOKEN
  "$HMOB_CMD" relay configure --url "$URL"
  unset HMOB_RELAY_TOKEN
else
  # hmob keeps the stored credential when only the address is given. That is
  # right for this relay, and wrong if the stored one belongs to another relay.
  CURRENT="$("$HMOB_CMD" relay status 2>/dev/null | sed -n 's/^relay url: *//p' | head -n1)"
  if [ "$CURRENT" != "$URL" ]; then
    echo "This host is configured for ${CURRENT:-no relay}, and its credential is not this relay's." >&2
    [ -z "$DOMAIN" ] && [ -n "$CURRENT" ] && echo "If that is this relay at its custom domain, pass --domain ${CURRENT#wss://} again." >&2
    echo "Run again with --rotate to issue a new credential (phones paired through $URL need a new QR)." >&2
    exit 1
  fi
  echo "→ relay code updated; this host's configuration is unchanged"
fi

cat <<EOF

Next:
  hmob relay run                  # dial out and stay connected (no inbound ports)
  hmob install-service --relay    # or keep it running as a service
  hmob pair                       # the QR now carries the relay address
EOF
if [ "$ROTATE" = true ]; then
  echo
  echo "The credential changed: phones paired before must scan a new QR from hmob pair."
fi
