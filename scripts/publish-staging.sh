#!/usr/bin/env bash
#
# publish-staging.sh <command> <dir> — publish built packages to staging's registry.
#
# <dir> holds one directory per package, each with its package.json and the dist/ its build
# produced: the artifact a build hands on. Two kinds of version reach staging, and a run publishes
# one kind or the other, never a mix (.github/workflows/publish-staging.yml, `kind`):
#
#   a final, X.Y.Z         what a release has already published to production. Staging's
#                          registry gets the same version, from the same artifact, with the same
#                          cli, after production's, and never one production doesn't hold:
#                          staging's copy must be production's by digest.
#   a candidate, X.Y.Z-rc.N  what release-candidate.yml built. It goes to staging only, so
#                          production's registry must not hold it, before or after.
#
# The bytes are not this script's: publish-staging.yml uploads them to staging's own bucket,
# appshell-staging, with upload-examples.sh, before anything here publishes.
#
#   finals <dir>            every version is a final release, X.Y.Z with nothing after it. The
#                           release workflow's production job runs this too, before it uploads
#                           anything, so a prerelease can't reach production's registry.
#   candidates <dir>        every version is a release candidate, X.Y.Z-rc.N, N from 1.
#   preflight <dir>         production's registry holds each version (finals).
#   unreleased <dir>        production's registry holds none of them (candidates).
#   publish <dir>           publishes each to staging's registry, as this workflow (trusted
#                           publishing). Republishing a version staging holds unchanged is a
#                           no-op.
#   verify <dir>            staging's registry holds each, with the digest production's has
#                           (finals).
#   verify-candidate <dir>  staging's registry holds each, and production's still holds none
#                           (candidates).
#
# Staging's and production's registries are constants here, so nothing in a job's environment
# can point a publish somewhere else. Production's is only ever read, anonymously.
#
# Environment:
#   APPSHELL_CLI  the cli npx runs, at an exact version (publish)
#   STAGING_CA    the staging root's public certificate, which staging's registry chains to
#                 (publish, verify, verify-candidate)
set -euo pipefail

readonly STAGING_REGISTRY=https://registry.staging.appshell.org
readonly PRODUCTION_REGISTRY=https://registry.appshell.org

command=${1:?usage: publish-staging.sh finals|candidates|preflight|unreleased|publish|verify|verify-candidate <dir>}
packages=${2:?usage: publish-staging.sh finals|candidates|preflight|unreleased|publish|verify|verify-candidate <dir>}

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

# The digest of one version in a registry, or nothing if the registry hasn't it, which is a 404
# and nothing else. Any other answer stops everything, and so does a 200 without a digest: it
# says nothing about what the registry holds.
digest_in() { # <registry> [curl options...]
  local registry=$1 body="$scratch/record.json" status digest
  shift
  status=$(curl -sS --proto '=https' --max-time 30 "$@" -o "$body" -w '%{http_code}' \
    "$registry/v1/packages/$scope/$package?version=$version") || fail "$registry didn't answer for $id"
  case "$status" in
    200)
      # A record that can't be read, or has no digest, says nothing either way. Taken as
      # "hasn't it", it would let `unreleased` pass a version production does hold.
      digest=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).digest || "")' "$body" 2>/dev/null) \
        || fail "$registry answered 200 for $id with a record that can't be read"
      [ -n "$digest" ] || fail "$registry answered 200 for $id with no digest"
      echo "$digest"
      ;;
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
    candidates)
      # N from 1, with no leading zero: the shape navaris/argocd-deployment-repo's
      # scripts/package-pins.py keeps out of production's pins.
      if ! [[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-rc\.[1-9][0-9]*$ ]]; then
        fail "$id isn't a release candidate: only X.Y.Z-rc.N is published as one"
      fi
      echo "$id: a release candidate"
      ;;
    preflight)
      production=$(digest_in "$PRODUCTION_REGISTRY")
      [ -n "$production" ] || fail "production's registry doesn't hold $id, so staging doesn't get it"
      echo "$id: in production's registry ($production)"
      ;;
    unreleased)
      # digest_in stops on anything but a 200 or a 404, so "nothing" here is a 404 and never an
      # answer that didn't arrive.
      production=$(digest_in "$PRODUCTION_REGISTRY")
      [ -z "$production" ] || fail "production's registry holds $id ($production): a candidate goes to staging only, and this number is a release's"
      echo "$id: not in production's registry"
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
    verify-candidate)
      staging_ca
      production=$(digest_in "$PRODUCTION_REGISTRY")
      staging=$(digest_in "$STAGING_REGISTRY" --cacert "$STAGING_CA")
      [ -z "$production" ] || fail "production's registry holds $id ($production), and a candidate must never reach it"
      [ -n "$staging" ] || fail "staging's registry doesn't hold $id"
      echo "$id: in staging's registry ($staging), and not in production's"
      ;;
    *) fail "unknown command '$command'" ;;
  esac
done

[ "$found" -gt 0 ] || fail "no package in $packages"
