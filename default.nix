# Brainroot Control: LAN page that lifts AdGuard Home's "Blocked Services"
# for UNLOCK_MINUTES, UNLOCKS_PER_DAY times a day (quota renews at midnight).
#
# Imported by the server config (services/brainroot-control/default.nix), which
# fetches this repository with builtins.fetchGit and imports this file.
#
# Native service like services/adguard (no docker): it's small, and it must
# be able to put the blocks back even when the external disk / docker are
# down. State (today's unlocks + the ids to restore) in
# /var/lib/private/brainroot-control/state.json.
#
# Credentials: reuses /etc/adguardhome-credentials.env (ADGUARD_USER /
# ADGUARD_PASS), the same file services/adguard/dnslan.nix reads.
#
# Tunable from the importing host, e.g.:
#   services.brainroot-control.unlockMinutes = 30;
#   services.brainroot-control.unlocksPerDay = 2;
{ config, lib, pkgs, ... }:

let
  cfg = config.services.brainroot-control;

  # Port 80, so the page is just http://brainroot.lan (nothing else on this
  # host uses 80: nginx listens on 8000-8082 and 9000 only).
  port = 80;

  app = pkgs.runCommand "brainroot-control" { } ''
    mkdir -p $out/public
    cp ${./server.js} $out/server.js
    cp ${./public/index.html} $out/public/index.html
  '';
in
{
  options.services.brainroot-control = {
    unlockMinutes = lib.mkOption {
      type = lib.types.ints.positive;
      default = 20;
      description = "How long each unlock lasts, in minutes.";
    };
    unlocksPerDay = lib.mkOption {
      type = lib.types.ints.positive;
      default = 3;
      description = "How many unlocks the household gets per day (renewed at midnight, TIME_ZONE).";
    };
  };

  config = {
    systemd.services.brainroot-control = {
      description = "Brainroot Control: unlock blocked services for a few minutes";
      after = [ "network-online.target" "adguardhome.service" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];

      environment = {
        PORT = toString port;
        HOST = "0.0.0.0";
        # AdGuard Home on this same host (services/adguard).
        ADGUARD_URL = "http://127.0.0.1:3080";
        UNLOCK_MINUTES = toString cfg.unlockMinutes;
        UNLOCKS_PER_DAY = toString cfg.unlocksPerDay;
        TIME_ZONE = "America/Sao_Paulo";
        # Checked by the app too, not only by the firewall below.
        ALLOWED_NETS = "192.168.15.0/24,fd00::/64,127.0.0.1/32,::1/128";
        # brainroot.lan -> this host, kept in AdGuard by the app on each start.
        # A CNAME to the name dnslan-update maintains (services/adguard), so it
        # follows this host's IP.
        DNS_REWRITE = "brainroot.lan=${config.networking.hostName}.lan";
        # DNS blocklists also turned off during an unlock (by name or URL,
        # comma-separated). Left alone while they're off in AdGuard.
        UNLOCK_FILTERS = "DoH/VPN/TOR/Proxy Bypass";
      };

      serviceConfig = {
        ExecStart = "${pkgs.nodejs}/bin/node ${app}/server.js";
        EnvironmentFile = "/etc/adguardhome-credentials.env";
        DynamicUser = true;
        StateDirectory = "brainroot-control";
        # Port 80 without root.
        AmbientCapabilities = [ "CAP_NET_BIND_SERVICE" ];
        CapabilityBoundingSet = [ "CAP_NET_BIND_SERVICE" ];
        Restart = "always";
        RestartSec = 5;

        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        RestrictAddressFamilies = [ "AF_INET" "AF_INET6" ];
        RestrictNamespaces = true;
        LockPersonality = true;
      };
    };

    # Listed by startservice/stopservice/logservice/startall/stopall
    # (system/service-tools.nix).
    host.services.brainroot-control = {
      description = "Brainroot Control: unlock page for the AdGuard blocks (native, not docker)";
    };

    # Web page: local network only.
    networking.firewall.extraCommands = ''
      iptables -A nixos-fw -p tcp -s 192.168.15.0/24 --dport ${toString port} -j ACCEPT
      ip6tables -A nixos-fw -p tcp -s fd00::/64 --dport ${toString port} -j ACCEPT
    '';
  };
}
