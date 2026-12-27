#!/usr/bin/env bash
#
# publish-staging.sh <command> <dir> — publish a release's packages to staging's registry too.
#
# <dir> holds one directory per package, each with its package.json and the dist/ its build
# produced: the artifact the release hands on, which its production job has already
# published to production. Staging's registry gets the same versions, from the same artifact,
# with the same cli, after production's, and never one production doesn't hold: a final is in
# production first, and staging's copy must be production's by digest. A version's bytes are
# not uploaded again: staging's registry reads production's bucket.
#
#   finals <dir>     every version is a final release, X.Y.Z with nothing after it. The release
#                    workflow's production job runs this too, before it uploads anything, so a
#                    prerelease can't reach production's registry.
#   preflight <dir>  production's registry holds each version.
#   publish <dir>    publishes each to staging's registry, as this workflow (trusted
#                    publishing). Republishing a version staging holds unchanged is a no-op.
#   verify <dir>     staging's registry holds each, with the digest production's has.
#
# Staging's and production's registries are constants here, so nothing in a job's environment
# can point a publish somewhere else. Production's is only ever read, anonymously.
#
# Environment:
#   APPSHELL_CLI  the cli npx runs, at an exact version (publish)
#   STAGING_CA    the staging root's public certificate, which staging's registry chains to
#                 (publish, verify)
set -euo pipefail

readonly STAGING_REGISTRY=https://registry.staging.appshell.org
readonly PRODUCTION_REGISTRY=https://registry.appshell.org

command=${1:?usage: publish-staging.sh finals|preflight|publish|verify <dir>}
packages=${2:?usage: publish-staging.sh finals|preflight|publish|verify <dir>}

# To stderr: some of these run inside a command substitution, whose stdout is a value.
fail() { echo "::error::$*" >&2; exit 1; }

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# name, version, scope and package of the directory in $1, from its package.json.
identify() {
  name=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).name' "$1/package.json")
  version=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$1/package.json")
  scope=${name#@}
  scope=${scope%%/*}
  package=${name#*/}
  id="$scope/$package@$version"
}

# The digest of one version in a registry, or nothing if the registry hasn't it. Any answer but
# a 200 or a 404 stops everything: it says nothing about what the registry holds.
digest_in() { # <registry> [curl options...]
  local registry=$1 body="$scratch/record.json" status
  shift
  status=$(curl -sS --proto '=https' --max-time 30 "$@" -o "$body" -w '%{http_code}' \
    "$registry/v1/packages/$scope/$package?version=$version") || fail "$registry didn't answer for $id"
  case "$status" in
    200) node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).digest || "")' "$body" ;;
    404) ;;
    *) fail "$registry answered $status for $id" ;;
  esac
}

staging_ca() {
  : "${STAGING_CA:?}"
  [ -f "$STAGING_CA" ] || fail "no staging root at $STAGING_CA"
  # Made absolute: the publish runs from each package's own directory, and Node reads
  # NODE_EXTRA_CA_CERTS relative to the directory it starts in. A path it can't find is only
  # a warning to Node, and then nothing verifies staging's certificate.
  STAGING_CA="$(cd "$(dirname "$STAGING_CA")" && pwd)/$(basename "$STAGING_CA")"
}

found=0
for dir in "$packages"/*/; do
  dir=${dir%/}
  [ -f "$dir/package.json" ] || continue
  found=$((found + 1))
  identify "$dir"

  case "$command" in
    finals)
      if ! [[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
        fail "$id isn't a final release: only X.Y.Z is published from a release"
      fi
      echo "$id: a final release"
      ;;
    preflight)
      production=$(digest_in "$PRODUCTION_REGISTRY")
      [ -n "$production" ] || fail "production's registry doesn't hold $id, so staging doesn't get it"
      echo "$id: in production's registry ($production)"
      ;;
    publish)
      staging_ca
      : "${APPSHELL_CLI:?}"
      # A token here would be sent in place of the workflow's own identity.
      [ -z "${APPSHELL_TOKEN:-}" ] || fail "APPSHELL_TOKEN is set; staging is published to with trusted publishing only"
      # So would a stored sign-in: the cli presents one before it mints the job's token. It is
      # pointed at a file that isn't there, so the workflow's identity is all it has.
      (cd "$dir" && APPSHELL_REGISTRY=$STAGING_REGISTRY NODE_EXTRA_CA_CERTS=$STAGING_CA \
        APPSHELL_CREDENTIALS="$scratch/no-stored-credential" \
        npx --yes "$APPSHELL_CLI" publish --template dist/appshell.template.json)
      ;;
    verify)
      staging_ca
      production=$(digest_in "$PRODUCTION_REGISTRY")
      staging=$(digest_in "$STAGING_REGISTRY" --cacert "$STAGING_CA")
      [ -n "$production" ] || fail "production's registry doesn't hold $id"
      [ -n "$staging" ] || fail "staging's registry doesn't hold $id"
      [ "$staging" = "$production" ] || fail "$id is $staging in staging's registry and $production in production's"
      echo "$id: in staging's registry, as production's ($staging)"
      ;;
    *) fail "unknown command '$command'" ;;
  esac
done

[ "$found" -gt 0 ] || fail "no package in $packages"
