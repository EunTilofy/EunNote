# EunNote on pacw

These templates serve EunNote directly on the Aliyun host reached by the
user's `ssh pacw` session. The chosen deployment hostname is
`note.euntilofy.top`; replace `YOUR_NOTE_DOMAIN` with that hostname in the
reusable configuration templates.

```text
DNS → Aliyun:443 (Nginx + TLS)
    → 127.0.0.1:6357 (gateway)
    → 127.0.0.1:6358 (private Shuji service)
```

The local SSH alias has `RemoteCommand=ssh aliyun`: its initial SSH hop is not
the website's deployment host. Confirm the final host before maintenance.
EunNote uses local upstream ports on Aliyun and requires no FRP proxy changes.
Keep existing sites, including TodoBoard, and certificate renewal in place.
Do not run the older IP-only `deploy/install-https.sh` for this deployment.

## Files and ownership

| Path on pacw | Purpose / access |
| --- | --- |
| `/srv/eunnote/current` | Git checkout owned by `litrehinn`, readable by `eunnote` |
| `/opt/eunnote-node/bin/node` | Root-managed Node.js 24+ runtime with `node:sqlite` |
| `current/clipboard/data`, `current/shuji/data` | Only these two directory roots: `eunnote:litrehinn` 0750 |
| `current/clipboard/data/.gitkeep`, `current/shuji/data/.gitkeep` | Tracked empty placeholders: `eunnote:litrehinn` 0640 |
| All other data files and descendant directories | Owned by `eunnote`; files 0600, directories 0700 |
| `/etc/eunnote/site.env` | Public origin settings; root-owned 0644 |
| `/etc/eunnote/credentials` | root:`eunnote` 0750; credential files root:`eunnote` 0640 |

Use a dedicated system account `eunnote` with no login shell. Maintain the
checkout as `litrehinn`, retaining origin `git@github.com:EunTilofy/EunNote.git`.
Reuse the existing Git SSH command from `/home/litrehinn/TodoBoard`; this
references the installed key without copying it. After cloning, run as
`litrehinn`:

```bash
repo_ssh_command=$(git -C /home/litrehinn/TodoBoard config --get core.sshCommand)
test -n "$repo_ssh_command"
git -C /srv/eunnote/current config core.sshCommand "$repo_ssh_command"
git -C /srv/eunnote/current ls-remote origin HEAD
```

Use the same `-c core.sshCommand="$repo_ssh_command"` setting when initially
cloning the private repository. Keep the key at its existing protected path;
do not commit it or place it in the application tree. The web services cannot
access home directories or the Copilot credentials directory, and can write
only their data directories. Do not make the runtime account own the source
tree or Git configuration.

Copy the source site's complete `clipboard/data/` and `shuji/data/` into the
checkout, including media, access keys, GPU state, sessions and history. Keep
the existing website access code. Place the two Copilot configs separately:

- Source `~/.copilot-minghuisong/config.json` → `/etc/eunnote/credentials/copilot-minghuisong.json`.
- Source `~/.copilot/config.json` → `/etc/eunnote/credentials/copilot-current.json`.

This avoids replacing the operator's own Copilot login. The collector reads
these explicit paths, connects directly to GitHub and writes only the sanitized
quota cache. Create `clipboard/data/copilot/` before starting its service.

The two data roots allow the maintenance account to inspect the tracked
`.gitkeep` files so `git status` and updates work. Real data remains private;
do not apply the 0750/0640 exceptions recursively. After restoring a backup,
set these four paths explicitly, retaining 0600 files and 0700 subdirectories
for the actual state:

```bash
sudo chown eunnote:litrehinn /srv/eunnote/current/{clipboard,shuji}/data
sudo chmod 0750 /srv/eunnote/current/{clipboard,shuji}/data
sudo chown eunnote:litrehinn /srv/eunnote/current/{clipboard,shuji}/data/.gitkeep
sudo chmod 0640 /srv/eunnote/current/{clipboard,shuji}/data/.gitkeep
```

## Install and connect

1. On the final Aliyun host, create the account/directories, install the checkout
   and runtime, and set the ownership above. Install Shuji dependencies as
   `litrehinn` with
   `/opt/eunnote-node/bin` on `PATH`: `cd shuji && npm ci`. Run the repository's
   tests before starting the services.
2. Copy `site.env.example` to `/etc/eunnote/site.env` and replace
   `YOUR_NOTE_DOMAIN` with the actual hostname. Keep `PUBLIC_BASE_PATH=` empty.
   Install these four `*.service` / `*.timer` files under `/etc/systemd/system/`.
   Validate with `systemd-analyze verify`, then `systemctl daemon-reload` and
   enable/start `eunnote-shuji.service`, `eunnote-gateway.service` and
   `eunnote-copilot-usage.timer`. Start the collector once to check both accounts.
3. Point DNS to Aliyun's public IP. Issue a certificate for the actual hostname
   using the host's existing ACME system. If HTTP-01 is used, initially
   install only the HTTP server block and create `/var/lib/eunnote-acme`.
   Certificate/key paths in `nginx.conf` are examples; use the actual paths.
4. Replace `YOUR_NOTE_DOMAIN` in both Nginx templates. Install
   `eunnote-proxy.conf` as `/etc/nginx/snippets/eunnote-proxy.conf` and enable
   `nginx.conf` as a new site. Run `nginx -t` before reloading. Connect the
   certificate to the host's renewal mechanism, including Nginx reload on
   successful renewal; check the served certificate and expiry.

The proxy preserves WebSockets, uploads up to 8 MiB, and authenticated media.
Old `/eunnote/...` links on the new hostname redirect to root paths. Backend
ports bind only to Aliyun loopback. Do not copy the old host's public port filter
or make this Nginx site the default server.

## Snapshot, switch and restore

All persisted application state is in the two data directories. JSON updates
use atomic rename, but a live recursive copy can still mix states or miss a
concurrent image upload. Before the final snapshot, stop the source gateway,
Shuji, Copilot timer and any active collector job; record the Git revision and
preserve uncommitted source changes. Archive both data directories together,
with relative paths `clipboard/data` and `shuji/data`, using `umask 077`.
Keep archives outside the Git checkout and calculate a SHA-256 manifest.
Back up the two credential files separately to private storage.

Restore into a stopped destination, preserving all files, and correct data
ownership/modes. Compare the manifest before starting. Rotate only the
destination GPU token, then start the destination services and validate them.
Sessions may be pruned at startup; quota caches change on collection. These and
the deliberate GPU token rotation are expected differences. Avoid accepting
writes at both sites after cutover; keep the source snapshot for rollback.

For routine backups, pause the same destination services briefly, archive both
data directories and record `git rev-parse HEAD`, then resume them. Back up
`/etc/eunnote`, the deployed unit files, and Nginx/ACME configuration privately.
Keep a pre-update backup before pulling new source or changing dependencies.
Run Git operations as `litrehinn` in `/srv/eunnote/current`. Use a clean checkout
and `git pull --ff-only`; inspect changes, install pinned dependencies, run
tests, and restart the services. Commit reviewed source changes and push to
origin through the repository's configured SSH command. Runtime data and credentials
must remain ignored by Git. Never run `git clean -fdx` in a deployment checkout.

To restore, stop the timer, collector and both web services; preserve the
current data as another private backup; restore the matching code revision and
the complete two-directory snapshot; reset data permissions; start and verify.
Restoring a snapshot replaces changes made after that snapshot, so reconcile
any newer records before returning traffic. In-progress Shuji rooms live only
in memory; saved profiles and finished-game histories persist.

## GPU credential handoff and checks

Generate a fresh 32-byte hexadecimal token directly into
`clipboard/data/gpu-monitor-token` with mode 0600 and owner `eunnote`, without
printing it or placing it in Git, logs or URLs. Restart the gateway after a
rotation. The website access code is a separate file and remains unchanged.

The new reporter settings are:

```text
report_url: https://YOUR_NOTE_DOMAIN/notion/api/gpu/report
Authorization: Bearer <contents of the new gpu-monitor-token file>
```

Retrieve the file over an authenticated SSH connection into a local mode-0600
file. The GPU installer accepts it through standard input:

```bash
./gpu-tools/install.sh --machine-name YOUR_MACHINE \
  --report-url https://YOUR_NOTE_DOMAIN --token-stdin < /secure/path/gpu-monitor-token
```

For an existing installation, update only `report_url` and `token` in
`~/.config/eunnote-gpu/config.json`, retaining its hosts and other settings.
Enable reporting and its timer when that GPU host is ready. Each machine
should appear after its first report; migrated reports are historical until
then.

Verify HTTPS `/healthz`, unauthenticated page redirects, authenticated launcher,
clipboard, Note and media reads, and Shuji WebSocket access. Check data counts
against the snapshot. A nonmutating GPU probe posts `{}` with JSON content
type: the new GPU token must reach validation (400); an invalid token must get
401. Confirm `gpu-machines.json` remains unchanged. Test a successful 202 report
against a separate temporary `CLIPBOARD_STATE_DIR`, not production history.
Inspect service status/journal, collector freshness and certificate renewal.

## Shuji accounts

Public links point to `https://note.euntilofy.top/shuji/`. Check that a new
visitor gets the game login with no Note redirect and that the private Note API
still returns 401. Shuji verifies its own session on the socket and game actions.
On first installation, create the owner's single-use registration token over
SSH. Run the following commands in a private shell on the server.

```bash
cd /srv/eunnote/current
umask 077
owner_file=$(mktemp /srv/eunnote/backups/owner-activation.XXXXXXXX)
sudo -n -u eunnote /opt/eunnote-node/bin/node shuji/bootstrap-owner.js EunTilofy > "$owner_file"
```

Deliver `https://note.euntilofy.top/shuji/#invite=TOKEN` privately to the owner
with TOKEN replaced by the file contents. Discard the temporary file after use.
The owner can regenerate an unused activation this way until registration.
Once registered, the owner manages invitations and legacy imports in the game.
Keep `shuji/data/pair.json` as the original archive. Include
`shuji/data/accounts.sqlite` in every stopped-service backup. See
[数迹](../../shuji/README.md) for game data and session lifetimes.
