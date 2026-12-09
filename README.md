# brainroot-control

A LAN-only page that lifts AdGuard Home's **Blocked Services** (TikTok,
YouTube, …) for **20 minutes**, at most **3 times a day**. The daily quota
resets at midnight (America/Sao_Paulo).

## How it works
- **Unlock**: reads AdGuard's global blocked services list, saves it to
  `state.json`, then empties it. AdGuard's schedule is left untouched. The DNS
  blocklists named in `UNLOCK_FILTERS` (e.g. *DoH/VPN/TOR/Proxy Bypass*) are
  turned off too, if they are on.
- **After 20 min**: turns those blocklists back on and puts the saved list
  back, merged with anything added in the AdGuard UI in the meantime. If AdGuard doesn't answer, it retries every 2 s.
  If the service restarts during an unlock, the block comes back as soon as it
  is up again.
- It refuses to unlock when nothing is blocked, when already unlocked, or when
  AdGuard's schedule is already pausing the block right now (so no unlock is
  wasted).
- **LAN only**: the firewall opens the port only to `192.168.15.0/24` and
  `fd00::/64`, and the app itself refuses (403) any IP outside `ALLOWED_NETS`.
- The quota is **per household**, not per device (the unlock also applies to
  the whole network). The page shows the time and IP of each unlock of the day.

What gets blocked is chosen in AdGuard: **Filters > Blocked services**.

## Run locally
```bash
export ADGUARD_USER=admin ADGUARD_PASS='...'
export ADGUARD_URL=http://127.0.0.1:3080   # e.g. ssh tunnel -L 3080:127.0.0.1:3080
node server.js                             # http://localhost:3090
```

| Variable            | Default                                                       |
|---------------------|---------------------------------------------------------------|
| `PORT` / `HOST`     | `3090` / `0.0.0.0`                                            |
| `ADGUARD_URL`       | `http://127.0.0.1:3080`                                       |
| `ADGUARD_USER/PASS` | required                                                      |
| `UNLOCK_MINUTES`    | `20`                                                          |
| `UNLOCKS_PER_DAY`   | `3`                                                           |
| `TIME_ZONE`         | `America/Sao_Paulo` (when the quota resets at midnight)       |
| `ALLOWED_NETS`      | `192.168.15.0/24,fd00::/64,127.0.0.1/32,::1/128`              |
| `STATE_FILE`        | `$STATE_DIRECTORY/state.json`, or `./state/state.json`        |
| `UNLOCK_FILTERS`    | empty; DNS blocklists (name or URL, comma-separated) also turned off during an unlock |
| `DNS_REWRITE`       | empty; `name=answer` creates/fixes that DNS rewrite in AdGuard on start |

## Install on a NixOS server
The server fetches this repository (branch `main`) with `builtins.fetchGit`
in `services/brainroot-control/default.nix` and imports this repo's
`default.nix` (systemd service + firewall). To update: push here, then on the
server run `sudo nixos-rebuild switch --option tarball-ttl 0`.

The unlock length and the daily quota are options, set in the server's
config (no change to this repo needed, then `nixos-rebuild switch`):

```nix
services.brainroot-control.unlockMinutes = 30;  # default 20
services.brainroot-control.unlocksPerDay = 2;   # default 3
```

The page is served at **http://brainroot.lan** (port 80): the app keeps the
rewrite `brainroot.lan -> server.lan` in AdGuard.

It uses the existing `/etc/adguardhome-credentials.env` (the same one
`dnslan-update` reads). Logs: `logservice brainroot-control`.

## Limitations
- Only the **global** list is changed. A persistent AdGuard client with its own
  list ("use global blocked services" turned off) is not unlocked.
- When the block comes back, apps already connected may keep working for a
  while: the device's DNS cache and open connections don't drop right away.
