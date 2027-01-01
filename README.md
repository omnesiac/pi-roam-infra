# Pi Roam infrastructure

Run your own always-on [Pi Roam](https://github.com/earendil-works/pi) server on AWS, with a separate
data disk, daily snapshots and budget alerts. About $40/month in Oregon. A personal project, not an
official one: read it before you run it, because it creates resources that cost money.

You need an AWS account, a [Tailscale](https://tailscale.com) network, a Radius account, and
[mise](https://mise.jdx.dev) on macOS or Linux.

## How it fits together

| Part | What it does |
| --- | --- |
| `src/stack.ts` | AWS resources, managed with Alchemy |
| `server/first-boot.sh` | Runs once on a new server: joins Tailscale, nothing else |
| `server/setup.sh` | Everything else on the server; safe to repeat for updates |
| `server/versions.env` | Pinned Node, GitHub CLI, Pi Roam and plugin versions |
| `iam/` | Permissions for deploying and for taking snapshots |
| `mise.example.toml` | Template for your private settings |

- **Server:** `t3a.medium`, Ubuntu 24.04, no inbound ports, no AWS credentials. Administration is
  Tailscale SSH; browsers and phones reach Pi Roam through Radius.
- **Data disk:** separate, encrypted, 50 GiB, mounted at `/data`. The `pi` user's home, sessions and
  projects live there. Pi Roam won't start without it. Setup formats it only when
  `--format-blank-disk` is given, it has no filesystem, and neither Linux nor AWS ever saw a write.
- **Agents** run as `pi`, which can't use sudo. A firewall keeps that user off your other Tailscale
  devices and the EC2 metadata service (`server/pi-firewall.nft`). `PI_ROAM_AGENT_ALLOW` in
  `mise.local.toml` opens one port on one device; every agent can then use whatever listens there.
  Apply it with `mise run setup`.
- **CPU credits** are `standard`: a long CPU-heavy job slows down instead of costing extra.

## Your settings

Account-specific values live in `mise.local.toml`, which Git ignores. Nothing else needs editing:

```sh
cp mise.example.toml mise.local.toml   # then fill in your AWS account number
```

The scripts refuse to touch any other AWS account. A test fails if an account number, resource ID,
Tailscale address or email address ends up in a file Git would publish.

## Multiple servers, including in the same account and region

Keep a separate checkout and ignored `mise.local.toml` per deployment on each admin machine.
On a second laptop clone the same reviewed revision, configure the same account, region, zone,
image and instance selector, and sign in locally. Use `AWS_PROFILE` and `PI_ROAM_DEPLOY_PROFILE`
for machine-specific read and write profile names. Don't copy credentials or local state. For a
**new** instance add these entries under `[env]` (replace any existing hostname entry):

```toml
PI_ROAM_INSTANCE = "lab"
PI_ROAM_SERVER_NAME = "pi-roam-lab"  # optional; defaults to pi-roam-<instance>
```

- Leave `PI_ROAM_INSTANCE` **unset** on existing deployments, even if you previously customized
  `PI_ROAM_SERVER_NAME`. This keeps `PiRoam/live`, the original tags, budget and first-boot bytes.
  A selector is a permanent identity, not a rename: changing it targets a different server and disk,
  potentially creating another bill. Empty strings are refused. Check the printed stage before approving.
- The example uses Alchemy stage `live-lab` in the same regional S3 state store with the same KMS key.
  It creates a separate server, firewall, protected disk, attachment and snapshot policy. Do not copy
  the disk's `Backup` tag to other volumes; the policy selects by that tag. Don't deploy concurrently
  from multiple machines. This separation is not an IAM access boundary.
- Only the original unnamed deployment manages the account-wide budget. Named deployments create
  **no budget**. Review total costs and configure alerts separately if needed. Use only one unnamed
  deployment per account. IAM roles are shared: don't repeat IAM setup for each server. Its inline
  policy covers one region; rerunning it for another region replaces that grant, not adds to it.
  Have an administrator review multi-region permissions before expanding beyond one region.

## Commands

```sh
mise install && mise exec -- npm ci --ignore-scripts
mise run check    # offline: types, shell lint, planner, disk-safety and publishing tests
mise run plan     # read-only AWS preview from empty state; six creates (five if named)
mise run deploy   # COSTS MONEY: shows the live plan and asks first
mise run join     # the link that approves a new server into Tailscale
mise run setup    # set up or update the server
```

`plan` uses your everyday, read-only AWS profile (`default`, or `AWS_PROFILE`). `deploy`, `join` and
`setup` use a second profile in `~/.aws/config`, which assumes the deployment role with your MFA
sign-in (`aws login`). Don't use root or permanent access keys:

```ini
[profile pi-roam-deploy]
role_arn = arn:aws:iam::<your account number>:role/PiRoamDeploy
source_profile = default
region = us-west-2
```

## Changes from other people and agents

Changes reach `main` only through a pull request the owner approves. Read a pull request on GitHub
**before** checking it out: this repository's tasks run on the machine that holds the AWS sign-in, and
`mise`, npm and the scripts all run code from the branch. Deploy from `main` only.

## First deployment

1. **Permissions (administrator, once):** upload `iam/` to AWS CloudShell and run
   `bash iam/setup.sh <your IAM user> [region]`. Your everyday user also needs read access, such as
   `ViewOnlyAccess` and `AWSBudgetsReadOnlyAccess`.
2. **Encrypt new disks by default** in that region, under EC2 → Settings → Data protection. Deployment
   stops without it.
3. **Optional plugins:** review and select any you want (see below). By default setup installs
   no third-party plugins and needs no plugins checkout or plugin download.
4. `mise run deploy`. The first run also creates the state bucket and its encryption key.
5. `mise run join`, open the link and approve the server.
6. In the [Tailscale console](https://login.tailscale.com/admin/machines), open the new server and choose
   **Disable key expiry**. Otherwise it drops off Tailscale when its key expires.
7. Every server initially requests `pi-roam`. Enroll one at a time. Check the **new** machine's actual
   name in Tailscale (it may have a collision suffix). Use that exact name, not an existing server's:
   `PI_ROAM_HOST=<actual-name> mise run setup --format-blank-disk`. Setup checks the instance ID
   reported by cloud-init against AWS and selects the tagged disk attached to that instance as `/dev/sdf`.
   It sets the final hostname; choose a unique name across the whole tailnet. Subsequent runs need
   neither the override nor the format flag.
   If the write history is still unknown, wait a few minutes for AWS to report it.
8. `ssh -t root@<server name> pi-roam login --radius`, then approve the code. That prints the browser
   address. If you will share the server, use a **separate Radius organization**: a Radius sign-in can
   open your other Pis in the same organization.
9. Before moving real work: reboot the server, check that sessions survive, and do a test restore (below).

**Sharing it:** treat anyone who can message an agent on the server as able to read everything there,
including its sign-ins. Keep personal files off it and give it its own GitHub account, with two-factor
sign-in: `ssh -t root@<server name> sudo -u pi -H gh auth login` signs it in. Give that account read access
only, so its changes come as pull requests from a fork.

### Optional plugins

Plugins are trusted code running as `pi`, with access to the Pi's data and sign-ins. Review
[pi-roam-plugins](https://github.com/omnesiac/pi-roam-plugins) at `PLUGINS_COMMIT` in
`server/versions.env` before opting in. Add a line under `[env]` in `mise.local.toml`:

```toml
PI_ROAM_PLUGINS_ENABLED = "commit-viewer,subscription-usage"
```

Choose one or more of `commit-viewer`, `subscription-usage`, `voice` (commas, no spaces or
repeats). Voice needs a separate API key configured in Pi. With a nonempty list, setup uses Git
on the deploying computer to fetch the exact commit from GitHub and sends only the selected
plugin folders to the server. To use a trusted local Git repository instead, also set
`PI_ROAM_PLUGINS` to its path. This uses the same pin, never working files or the branch tip.

Setup is **additive**. It links selected plugins in `~pi/.config/pi/plugins/` without changing
Pi's on/off switches. Omitted or empty selection leaves existing installations alone. This also
applies to older servers that originally installed all three: explicitly list them to re-create
those releases on a replacement host. Keep the matching pin available for that restore.

Setup never prunes plugins or repoints an existing link, even a broken one. If a selected name
is occupied by anything other than the exact requested link, setup stops. For an intentional
upgrade, inspect the links, review the new pin and move only the old links you intend to replace
outside the plugins folder as `pi` before running setup. For removal, omit the name and move its
link out manually. Use **Apply** on the Plugins page to load changes on a running Pi. Keep old
releases and links for rollback.

### Opt in to pull-based plugin updates

The default is `pinned`: no polling, no automatic changes. To let **one instance** follow the
public [pi-roam-plugins](https://github.com/omnesiac/pi-roam-plugins) repository, set both values
in its private `mise.local.toml` and run `mise run setup` from the admin machine:

```toml
PI_ROAM_PLUGINS_ENABLED = "commit-viewer,subscription-usage"
PI_ROAM_PLUGIN_UPDATES = "checked-main"
```

Do not set a local `PI_ROAM_PLUGINS` source in this mode. List only plugins you intend to keep
installed **and enabled**. On an existing server, use **Apply** once if setup added plugins to a
running Pi. Omitted plugins are not removed or updated. No restart is needed.

**Trust decision:** this authorizes future code reviewed by the upstream maintainers to run as `pi`
with the Pi's permissions. It is not a request for your review on each release. Stick to pins if you
need that. GitHub never connects to the host. No webhook, GitHub token, AWS role, Tailscale grant or
additional open port is needed. Only plugin code follows this channel, not the updater, Pi Roam,
firewall, Node or AWS infrastructure.

- The server's systemd timer first runs after about five minutes, then about every ten minutes
  with jitter. The unprivileged service reads the public GitHub API. Both `check.yml` (including
  browser tests) and `artifacts.yml` must have successful **push** runs for the exact `main` tip.
  Pending or failed CI, API limits or offline GitHub leave the current links alone.
- The updater fetches that Git commit directly rather than consuming expiring Actions artifacts.
  It verifies the revision, ancestry, selected plugin identities and regular files, and runs
  `pi-roam plugin check`. This trusts GitHub over HTTPS and the protected upstream branch, not an
  independently signed release. No package installation or build scripts run in the updater.
- The root-owned setup pin stays in `/opt`. Pulled releases, the recovery journal and any rejected
  revision live in `~pi/.local/share/pi-plugin-updates/` on the persistent disk, owned by `pi`.
  Only links to the exact bootstrap pin or a managed release are eligible. Setup preserves those
  pulled links, including on a replacement host. Old releases are retained for rollback.
- This assumes one default Pi on the host. **Apply is global.** The updater refuses outstanding
  changes reported by the plugin list. Don't edit the live installation during updates. It switches
  selected links by individual atomic renames, applies once and checks the reported plugin states.
  A bad rollout restores the previous links, reapplies and blocks that revision. An interrupted
  transaction is rolled back on the next run before contacting GitHub. This checks loading, not UI
  behaviour, and cannot undo data migrations or other plugin side effects.

Inspect on the server as an administrator:

```sh
systemctl list-timers pi-plugin-update.timer
journalctl -u pi-plugin-update.service -n 50
# Optional: poll now rather than waiting for the timer
systemctl start pi-plugin-update.service
```

To pause immediately, `systemctl disable --now pi-plugin-update.timer` and let any in-progress
service finish. To keep it off, remove `PI_ROAM_PLUGIN_UPDATES` and repeat setup. This freezes the
last installed versions; it **does not downgrade**. To return to the setup pin, pause first, move
the affected managed links aside as described above and repeat setup in pinned mode, then Apply.
A setup failure can leave the timer paused; check its status after retrying. If `pending.json`
remains after recovery attempts, review the journal and link targets before changing the selection.

## Updating

For plugin versions, see **Optional plugins** above. For other software, change `server/versions.env`
(Pi Roam also needs `server/app/package-lock.json`), run the checks, then
`mise run setup --restart`. A restart ends running agents and terminals. Without `--restart`, new
versions are installed but not loaded. Previous versions stay in `/opt` for rollback, but an older
Pi Roam may not read data a newer one has migrated: take a snapshot first.

Manage the service with `systemctl restart pi-roam`, not `pi-roam restart`, from an SSH shell.
Logs: `journalctl -u pi-roam` and `/data/home/.local/state/pi/pis/default/logs/server.log`.

## Optional development tools

To work on code as `pi`, set `PI_ROAM_DEV_TOOLS = "true"` in the **administrator's** `mise.local.toml`
and apply it with `mise run setup`. On this Linux x86-64 host, setup installs mise 2026.10.4 in
`/usr/local/bin` after verifying its SHA-256, then installs ShellCheck 0.12.0 via mise as `pi`.
The default (`"false"`) skips this step; it doesn't uninstall tools. No repository is cloned or
trusted automatically. Keep AWS profiles, credentials and deployment settings off the server.

Use a separate checkout under `~/repos`, not the production files under `/opt`. For example,
in a reviewed `pi-roam-infra` checkout **as `pi`**:

```sh
export MISE_DISABLE_TOOLS=aws
mise trust
mise install node shellcheck
mise exec -- npm ci --ignore-scripts --no-audit --no-fund
mise run check
```

GitHub Actions runs the same checks on pull requests and pushes to `main`. Installing tools and
packages needs network access; the checks themselves use fixtures, not an AWS account. CI does
not run `plan`, `deploy`, `join` or live host setup.

For plugin development, follow the plugin repository's instructions instead. The browser suite
(`mise run page`) also needs Chrome or Chromium and its Linux runtime libraries and fonts. Setup
doesn't install a browser; run the suite on a workstation with a working browser sandbox if the
host doesn't support it.

## Optional persistent development Pi

One service, one checkout, one branch under review at a time. This is independent
of the production plugin selection and update channel. **Off on a fresh host**;
setup never clones a repository or signs in to Radius. No extra instance, open
port or firewall rule is required. Allow memory and disk space for two Pis.

**Trust boundary:** both services run as `pi`. The development Pi uses separate
HOME, XDG paths, `--dir`, sessions, sign-ins and plugin links, **not** a separate
Unix security boundary. Code in this checkout can access that user's files and
network. Systemd can execute the current checkout at boot. Don't use it for
untrusted PRs. Use a disposable VM instead. Never point production links into
this checkout or copy production state or credentials into development.

### Enable once

1. As `pi` on the server, prepare `~/repos/pi-roam-plugins`. If absent:

   ```sh
   mkdir -p ~/repos
   git clone https://github.com/omnesiac/pi-roam-plugins.git ~/repos/pi-roam-plugins
   ```

   If present, keep the existing checkout. Review the current `main`, the three
   plugins and `scripts/dev.mjs` (including its `login` command). Confirm
   `node scripts/dev.mjs status` from that directory says stopped, using Node
   from `/opt/node/bin`. Stop any manually started development Pi first. The
   service needs no npm install or mise; development tasks use the optional tools above.
2. On the **admin machine**, add `PI_ROAM_DEV_INSTANCE = "true"` under `[env]`
   in this server's private `mise.local.toml`. Run `mise run setup` with the
   usual settings and **without** `--restart`. This installs and enables
   `pi-roam-dev.service` alongside production. Check `systemctl status pi-roam-dev`
   on the server. If the checkout was missing, prepare it and run
   `systemctl enable --now pi-roam-dev` as administrator. Repeating setup leaves an
   active development Pi running.
3. For browser access from other devices, the owner can sign the **development**
   Pi into Radius once. From a private terminal on the admin machine:

   ```sh
   ssh -t root@<server-name> 'cd /data/home/repos/pi-roam-plugins && sudo -u pi -H /opt/node/bin/node scripts/dev.mjs login'
   ```

   Approve the device code privately. This turns on Radius remote access for
   the dev Pi. Bookmark the resulting address and set **Global → Radius → Name**
   to **Development Pi**. Do not use a bare `pi-roam login` (production) or
   change **Add this device to Radius** (the machine agent is shared). A Radius
   sign-in can grant access to other Pis, models and tools; use an appropriate
   test organization and review those permissions. Provider use can cost money.

### Test a plugin PR

Ask the agent to load a trusted PR and report its SHA. Open the same development
bookmark for each revision. See [Test a plugin PR](https://github.com/omnesiac/pi-roam-plugins/blob/main/docs/pr-review.md)
for the checklist, manual `gh pr checkout --detach`, `mise run dev:apply`, and
return to `main`. Plugin-only changes don't require restarting either service.
The dev Pi loads all three checkout plugins even if production has none.

The service uses the checkout's `scripts/dev.mjs` and keeps its private state in
`/data/home/.pi-roam-dev-<hash>/` on the backed-up disk. Keep that checkout path
stable. Use `systemctl stop|start|restart pi-roam-dev` as administrator, not
manual `dev:start` or `dev:stop`. Stop it before changing the launcher. Runtime
upgrades require their own development service restart; `setup --restart` targets
production. For failures, check `journalctl -u pi-roam-dev` and privately inspect
`logs/server.log` in the `Dev Pi directory` printed by `node scripts/dev.mjs status`.

To retire it, first disable remote access and sign out in the development Pi.
Set `PI_ROAM_DEV_INSTANCE = "false"` and repeat setup to disable and stop only
this development service, retaining its files. **Omitting** the setting leaves
an existing service unchanged. Set it explicitly on a replacement host.

## Backups

AWS snapshots the data disk daily (keeps 7) and weekly (keeps 4). They are taken while Pi Roam runs,
like a copy after a power cut. Pi Roam's own backup feature isn't available yet in 1.12.0.
Snapshots are in the same AWS account and region, so they don't protect against losing the account.

**Test a restore:** create a new encrypted volume from a snapshot in the server's zone,
attach it as `/dev/sdg` and mount it at `/mnt/restore`, never over `/data`. Start Pi Roam from the
copy with `systemd-run -p User=pi -p PrivateNetwork=yes -p PrivateTmp=yes -p BindPaths=/mnt/restore:/data`.
Without the private network the copy would act as the live Pi at Radius and could resume agents.
Then unmount, detach and delete the copy. It has the live disk's UUID: don't reboot while it is attached.

## If Tailscale doesn't work

`mise run join` reads the server's console output, and rebooting prints a fresh link. Otherwise, as an
administrator, temporarily allow SSH from your own address and use EC2 Instance Connect in the AWS
console, then remove that rule. The server itself is disposable; the data disk is not.

## Replacing the server

Alchemy refuses to replace the server or the disk. It must be a deliberate, staged operation:

1. Stop Pi Roam, unmount `/data`, take a snapshot and wait for it to complete.
2. Detach the disk (never forced) and wait until it is available. Keep its protection on.
3. Replace the server in the same zone, attach the original disk, run `mise run setup` without the
   format flag, and check the data before resuming work. Restore the server's protection.

Not rehearsed yet. `server/first-boot.sh`, the image, network or key settings all force a replacement.

## Monthly cost

Oregon public prices checked 2026-12-30, one server for 730 hours, before tax:

| Item | USD |
| --- | ---: |
| t3a.medium | 27.45 |
| Public IPv4 address | 3.65 |
| 8 GiB root + 50 GiB data disk (gp3) | 4.64 |
| Snapshots, example 50 GB-month | 2.50 |
| Encryption key for Alchemy's state | 1.00 |
| **Total** | **39.24** |

Traffic, extra snapshots and AI usage are separate. The `pi-roam-monthly` budget emails at $40 and $50
spent, and when AWS forecasts more than $50, for the whole account. It doesn't stop spending. Alerts go
to `PI_ROAM_ALERT_EMAIL`, or to the address of the account's existing budget alerts.

Prices differ by region. Alchemy is pinned to `2.0.0-beta.88`. npm warns that its AWS SDK wants an older Effect; recheck both
when upgrading. State is in a private, versioned, encrypted S3 bucket that Alchemy creates.

## License

[MIT](LICENSE)
