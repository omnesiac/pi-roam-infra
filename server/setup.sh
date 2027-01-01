#!/bin/bash
# Set up or update the host. Run as root through `mise run setup`; safe to repeat.
# Usage: setup.sh <vol-id> [--format-blank-disk] [--restart]
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=server/versions.env
. ./versions.env
HOST_NAME=pi-roam
# Written by scripts/host.sh.
# shellcheck disable=SC1091
[ ! -f host.env ] || . ./host.env
die() { echo "setup: $*" >&2; exit 1; }
say() { echo "==> $*"; }

root=${SETUP_ROOT:-} # tests only: a scratch directory instead of /
by_id=${SETUP_BY_ID:-/dev/disk/by-id}
sys=${SETUP_SYS:-/sys/block}

volume=${1:-}; shift || true
[[ $volume =~ ^vol-[a-f0-9]{17}$ ]] || die "expected the data disk's volume ID"
format=no restart=no
for flag; do
  case $flag in
    --format-blank-disk) format=yes ;;
    --restart) restart=yes ;;
    *) die "unknown option: $flag" ;;
  esac
done

case ${DEV_TOOLS:-false} in
  true|false) ;;
  *) die "PI_ROAM_DEV_TOOLS: expected true or false" ;;
esac

case ${DEV_INSTANCE-unchanged} in
  unchanged|true|false) ;;
  *) die "PI_ROAM_DEV_INSTANCE: expected true or false" ;;
esac

case ${PLUGIN_UPDATES-pinned} in
  pinned|checked-main) ;;
  *) die "PI_ROAM_PLUGIN_UPDATES: expected pinned or checked-main" ;;
esac

# Optional exception to the firewall: one TCP port on one Tailscale device, such as a model server.
allow=${AGENT_ALLOW:-}
if [ -n "$allow" ]; then
  [[ $allow =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){2}:([1-9][0-9]{0,4})$ ]] &&
    [ "${allow##*:}" -le 65535 ] || die "PI_ROAM_AGENT_ALLOW: expected <Tailscale IPv4 address>:<port>"
fi

# pi-firewall.nft, with the exception (if any) ahead of the Tailscale reject.
firewall_rules() {
  local rule=
  [ -z "$allow" ] || rule="meta skuid 1500 oifname \"tailscale0\" ip daddr ${allow%:*} tcp dport ${allow##*:} accept"
  awk -v rule="$rule" 'rule != "" && /oifname "tailscale0" reject/ { print "\t\t" rule } { print }' pi-firewall.nft
}

find_disk() {
  # By EBS serial number: Linux may order the disks differently at each boot.
  disk=$(readlink -f "$by_id/nvme-Amazon_Elastic_Block_Store_${volume/-/}") || disk=
  [ -n "$disk" ] && [ -e "$disk" ] || die "disk $volume is not attached"
  [ "$(lsblk -dnro TYPE "$disk")" = disk ] || die "$disk is not a whole disk"
  [ "$(lsblk -nro NAME "$disk" | wc -l)" -eq 1 ] || die "$disk has partitions; expected none"
}

prepare_disk() {
  local type label written status=0
  type=$(blkid -p -s TYPE -o value "$disk") || status=$?
  # blkid: 2 means nothing recognised. Anything else is an error, never a blank disk.
  [ "$status" -eq 0 ] || [ "$status" -eq 2 ] || die "could not read $disk (blkid: $status)"
  if [ -n "$type" ]; then
    label=$(blkid -p -s LABEL -o value "$disk") || die "could not read the label of $disk"
    [ "$type" = ext4 ] && [ "$label" = pi-data ] || die "$disk holds something else ($type, '$label'); left alone"
    say "Data disk $volume already has its filesystem; keeping it"
    return
  fi
  # Unwritten blocks of an encrypted EBS disk read as random bytes, so "all zeros" proves
  # nothing. Linux must have written nothing since boot; host.sh checks AWS's history too.
  written=$(awk '{ print $7 }' "$sys/$(basename "$disk")/stat")
  [ "$written" = 0 ] || die "$disk has been written to; left alone"
  [ "$format" = yes ] || die "$disk is blank. If this is a NEW disk, repeat with --format-blank-disk"
  say "Formatting blank data disk $volume"
  mkfs.ext4 -q -L pi-data "$disk"
}

mount_disk() {
  local uuid mounted
  uuid=$(blkid -p -s UUID -o value "$disk")
  [ -n "$uuid" ] || die "no filesystem UUID on $disk"
  mkdir -p "$root/data"
  # nofail: without the disk the host still boots, so it can be repaired over SSH.
  awk '$2 != "/data"' "$root/etc/fstab" > "$root/etc/fstab.new"
  echo "UUID=$uuid /data ext4 defaults,nofail,x-systemd.device-timeout=30s 0 2" >> "$root/etc/fstab.new"
  chmod 0644 "$root/etc/fstab.new" && mv "$root/etc/fstab.new" "$root/etc/fstab"
  systemctl daemon-reload
  mountpoint -q "$root/data" || mount "$root/data"
  mounted=$(findmnt -nro UUID "$root/data")
  [ "$mounted" = "$uuid" ] || die "/data is a different disk ($mounted)"
}

install_packages() {
  say "Installing Ubuntu packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -yq git curl jq ripgrep nftables build-essential python3 unzip xz-utils unattended-upgrades
}

set_hostname() {
  echo 'preserve_hostname: true' > /etc/cloud/cloud.cfg.d/99-pi-hostname.cfg
  sed -i '/^127\.0\.1\.1 /d' /etc/hosts
  echo "127.0.1.1 $HOST_NAME" >> /etc/hosts
  [ "$(hostnamectl --static)" = "$HOST_NAME" ] || hostnamectl set-hostname "$HOST_NAME"
  # A new host joins Tailscale as pi-roam (first-boot.sh, which can't change without replacing it).
  tailscale set --hostname="$HOST_NAME"
}

make_user() {
  # A fixed UID, so files on the data disk keep their owner on a replacement host.
  getent group pi > /dev/null || groupadd --gid 1500 pi
  id pi > /dev/null 2>&1 || useradd --uid 1500 --gid 1500 --home-dir /data/home --no-create-home --shell /bin/bash pi
  [ "$(id -u pi):$(id -g pi)" = 1500:1500 ] || die "user pi has an unexpected UID"
  [ "$(id -nG pi)" = pi ] || die "user pi must be in no other group"
  install -d -o pi -g pi -m 0700 /data/home
}

make_swap() {
  [ -f /swapfile ] && return
  say "Adding 1 GiB of swap"
  fallocate -l 1G /swapfile.new && chmod 0600 /swapfile.new && mkswap -q /swapfile.new
  mv /swapfile.new /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  swapon /swapfile
}

install_node() {
  local dir=/opt/node-v$NODE_VERSION tmp
  if [ ! -x "$dir/bin/node" ]; then
    say "Installing Node $NODE_VERSION"
    tmp=$(mktemp -d)
    curl -fsSL --retry 3 "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" -o "$tmp/node.tar.xz"
    echo "$NODE_SHA256  $tmp/node.tar.xz" | sha256sum -c --quiet || die "Node checksum mismatch"
    mkdir "$tmp/node"
    tar -xJf "$tmp/node.tar.xz" -C "$tmp/node" --strip-components=1 --no-same-owner
    rm -rf "$dir" && mv "$tmp/node" "$dir" && chmod 0755 "$dir"
    rm -rf "$tmp"
  fi
  ln -sfn "$dir" /opt/node
}

install_gh() {
  local dir=/opt/gh-$GH_VERSION tmp
  if [ ! -x "$dir/bin/gh" ]; then
    say "Installing GitHub CLI $GH_VERSION"
    tmp=$(mktemp -d)
    curl -fsSL --retry 3 "https://github.com/cli/cli/releases/download/v$GH_VERSION/gh_${GH_VERSION}_linux_amd64.tar.gz" -o "$tmp/gh.tar.gz"
    echo "$GH_SHA256  $tmp/gh.tar.gz" | sha256sum -c --quiet || die "GitHub CLI checksum mismatch"
    mkdir "$tmp/gh"
    tar -xzf "$tmp/gh.tar.gz" -C "$tmp/gh" --strip-components=1 --no-same-owner
    rm -rf "$dir" && mv "$tmp/gh" "$dir" && chmod 0755 "$dir"
    rm -rf "$tmp"
  fi
  ln -sfn "$dir/bin/gh" /usr/local/bin/gh
}

install_pi_roam() {
  local dir=/opt/pi-roam-$PI_ROAM_VERSION
  if [ ! -e "$dir/.complete" ]; then
    say "Installing Pi Roam $PI_ROAM_VERSION"
    rm -rf "$dir" && mkdir -m 0755 "$dir"
    cp app/package.json app/package-lock.json "$dir/"
    (cd "$dir" && PATH=/opt/node/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
    touch "$dir/.complete"
  fi
  ln -sfn "$dir" /opt/pi-roam
  install -d /usr/local/lib
  # pi-roam for the service; the command in bin switches to the pi user first.
  printf '#!/bin/sh\nexec /opt/node/bin/node /opt/pi-roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js "$@"\n' > /usr/local/lib/pi-roam
  # shellcheck disable=SC2016
  printf '#!/bin/sh\n[ "$(id -un)" = pi ] && exec /usr/local/lib/pi-roam "$@"\ncd / && exec sudo -u pi -H /usr/local/lib/pi-roam "$@"\n' > /usr/local/bin/pi-roam
  chmod 0755 /usr/local/lib/pi-roam /usr/local/bin/pi-roam
}

pause_plugin_updates() {
  # Don't race a link switch during a repeat setup. Never kill a running update.
  if [ -f /etc/systemd/system/pi-plugin-update.timer ]; then
    systemctl disable --now pi-plugin-update.timer
    # A oneshot is 'activating' for the duration of its work, not 'active'.
    local state
    state=$(systemctl show --property=ActiveState --value pi-plugin-update.service)
    case $state in
      inactive|failed) ;;
      *) die 'Plugin update in progress. Wait for it to finish and repeat setup.' ;;
    esac
    rm -f /etc/pi-plugin-update.env
  fi
}

configure_plugin_updates() {
  [ "${PLUGIN_UPDATES-pinned}" = checked-main ] || return 0
  local dir=/usr/local/lib/pi-plugin-update names
  # plugins.ts has already validated the pin and the names against the catalog.
  names=$(jq -er '.plugins | map(.name) | join(",") | select(length > 0)' plugins.json)
  install -d -m 0755 "$dir"
  install -m 0644 plugins.ts pack.ts update.ts "$dir/"
  install -m 0644 pi-plugin-update.service pi-plugin-update.timer /etc/systemd/system/
  printf 'BOOTSTRAP_PIN=%s\nENABLED=%s\n' "$PLUGINS_COMMIT" "$names" > /etc/pi-plugin-update.env
  systemctl daemon-reload
  systemctl enable --now pi-plugin-update.timer
}

install_plugins() {
  /opt/node/bin/node ./plugins.ts "$PLUGINS_COMMIT" < plugins.json
}

install_firewall() {
  firewall_rules > /etc/pi-firewall.nft.new
  nft -c -f /etc/pi-firewall.nft.new
  chmod 0644 /etc/pi-firewall.nft.new && mv /etc/pi-firewall.nft.new /etc/pi-firewall.nft
  install -m 0644 pi-firewall.service /etc/systemd/system/pi-firewall.service
  systemctl daemon-reload
  # Reload the rules directly: restarting the unit would restart Pi Roam, which requires it.
  systemctl enable -q --now pi-firewall
  nft -f /etc/pi-firewall.nft
}

configure_dev_instance() {
  # A missing setting must not stop a review during an unrelated setup.
  local unit=pi-roam-dev.service
  case ${DEV_INSTANCE-unchanged} in
    unchanged) return 0 ;;
    false)
      if [ -f "/etc/systemd/system/$unit" ]; then
        systemctl disable --now "$unit"
      fi
      return 0 ;;
  esac
  install -m 0644 "$unit" /etc/systemd/system/
  systemctl daemon-reload
  # A skipped ConditionPathExists is a successful start to systemd. Don't enable
  # a fresh service at boot until the operator has prepared a usable checkout.
  systemctl start "$unit"
  if systemctl is-active --quiet "$unit"; then
    systemctl enable "$unit"
    say 'Development Pi running. Use the development checkout to apply changes.'
  else
    say 'Development Pi not running. Check the trusted checkout and pi-roam-dev.service.'
    return 1
  fi
}

start_service() {
  install -m 0644 pi-roam.service /etc/systemd/system/pi-roam.service
  systemctl daemon-reload
  systemctl enable -q pi-roam
  if ! systemctl is-active -q pi-roam; then
    say "Starting Pi Roam"
    systemctl start pi-roam
  elif [ "$restart" = yes ]; then
    say "Restarting Pi Roam (this ends its running agents and terminals)"
    systemctl restart pi-roam
  else
    say "Pi Roam is running; left alone. Use --restart to load a new version"
  fi
  pi-roam status
}

find_disk
prepare_disk
mount_disk
[ -z "$root" ] || { firewall_rules > "$root/etc/pi-firewall.nft"; exit 0; }
pause_plugin_updates
set_hostname
install_packages
make_user
make_swap
if [ "${DEV_TOOLS:-false}" = true ]; then
  say "Installing development tools"
  bash ./install-mise.sh /usr/local/bin
  # Keep user-managed tools off the service PATH. Do not run config hooks as root.
  (cd / && sudo -u pi -H env MISE_DISABLE_TOOLS=aws /usr/local/bin/mise install shellcheck@0.12.0)
fi
install_node
install_gh
install_pi_roam
install_plugins
install_firewall
start_service
configure_plugin_updates
configure_dev_instance
