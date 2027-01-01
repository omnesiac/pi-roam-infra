#!/bin/bash
# host.sh join: show the link that approves the new server into Tailscale.
# host.sh setup [--format-blank-disk] [--restart]: set up or update it over Tailscale SSH.
set -euo pipefail
cd "$(dirname "$0")/.."
region=${PI_ROAM_AWS_REGION:-us-west-2}
name=${PI_ROAM_SERVER_NAME:-pi-roam}
host=${PI_ROAM_HOST:-$name}
[[ $name =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { echo "PI_ROAM_SERVER_NAME: use a-z, 0-9 and -" >&2; exit 1; }
[[ ${PI_ROAM_AWS_ACCOUNT_ID:-} =~ ^[0-9]{12}$ ]] || { echo "Set PI_ROAM_AWS_ACCOUNT_ID in mise.local.toml (copy mise.example.toml)" >&2; exit 1; }
ec2() { aws --profile pi-roam-deploy --region "$region" --output text ec2 "$@"; }
one() { [[ $1 =~ ^(i|vol)-[a-f0-9]+$ ]] || { echo "Expected exactly one $2, found: ${1:-none}" >&2; exit 1; }; }

# Refuse to format a disk that came from a snapshot or that AWS ever saw a write to.
never_written() {
  local created snapshot written
  read -r created snapshot < <(ec2 describe-volumes --volume-ids "$1" --query 'Volumes[0].[CreateTime,SnapshotId]')
  [ -z "$snapshot" ] || [ "$snapshot" = None ] || { echo "$1 came from $snapshot. Not formatting." >&2; exit 1; }
  # Uses the everyday read-only profile. No data points means metrics haven't arrived: wait.
  written=$(aws --region "$region" --output text cloudwatch get-metric-statistics --namespace AWS/EBS \
    --metric-name VolumeWriteBytes --dimensions "Name=VolumeId,Value=$1" --statistics Sum --period 86400 \
    --start-time "$created" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --query 'Datapoints[].Sum' |
    tr '\t' '\n' | awk 'NF { n++; sum += $1 } END { if (n) print sum; else print "unknown" }')
  [ "$written" = 0 ] || { echo "AWS write history of $1: $written bytes, expected 0. Not formatting." >&2; exit 1; }
}

right_account() {
  [ "$(aws --profile pi-roam-deploy --output text sts get-caller-identity --query Account)" = "$PI_ROAM_AWS_ACCOUNT_ID" ] ||
    { echo "The pi-roam-deploy profile is signed in to another AWS account" >&2; exit 1; }
}

case ${1:-} in
  join)
    right_account
    server=$(ec2 describe-instances --filters Name=tag:Name,Values=pi-roam Name=instance-state-name,Values=pending,running \
      --query 'Reservations[].Instances[].InstanceId')
    one "$server" 'running server'
    for _ in $(seq 40); do
      link=$(ec2 get-console-output --instance-id "$server" --latest --query Output |
        grep -oE 'https://login\.tailscale\.com/a/[A-Za-z0-9]+' | tail -1) || true
      [ -n "$link" ] && { echo "Approve the server in your browser: $link"; exit 0; }
      sleep 10
    done
    echo "No login link yet. Already approved? Check: tailscale status" >&2
    exit 1
    ;;
  setup)
    shift
    right_account
    # shellcheck source=server/versions.env
    . server/versions.env
    plugins=${PI_ROAM_PLUGINS:-../pi-roam-plugins}
    volume=$(ec2 describe-volumes --filters Name=tag:Name,Values=pi-roam-data --query 'Volumes[].VolumeId')
    one "$volume" 'data disk'
    case " $* " in *' --format-blank-disk '*) never_written "$volume" ;; esac
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    cp -R server/. "$stage/"
    { echo "HOST_NAME=$name"; printf 'AGENT_ALLOW=%q\n' "${PI_ROAM_AGENT_ALLOW:-}"; } > "$stage/host.env"
    # A previously required sibling checkout is no longer consent to install plugins.
    if [ -z "${PI_ROAM_PLUGINS_ENABLED:-}" ] && [ -d "$plugins" ]; then
      echo 'Plugins checkout detected but no plugins selected. Set PI_ROAM_PLUGINS_ENABLED to provision them.' >&2
    fi
    node scripts/plugins.ts "$PLUGINS_COMMIT" > "$stage/plugins.json"
    # Arguments are checked by setup.sh; %q keeps the remote shell from reading them.
    printf 'DEV_TOOLS=%q\n' "${PI_ROAM_DEV_TOOLS:-false}" >> "$stage/host.env"
    args=$(printf ' %q' "$volume" "$@")
    # shellcheck disable=SC2029
    COPYFILE_DISABLE=1 tar --no-xattrs -C "$stage" -cf - . | ssh "root@$host" "set -e
      d=\$(mktemp -d); trap 'rm -rf \"\$d\"' EXIT; tar -xf - -C \"\$d\" --no-same-owner; \"\$d/setup.sh\"$args < /dev/null"
    ;;
  *) sed -n '2,3s/^# //p' "$0"; exit 2 ;;
esac
