# Brainroot Control: LAN page that lifts AdGuard Home's "Blocked Services"
# for UNLOCK_MINUTES, UNLOCKS_PER_DAY times a day (quota renews at midnight).
#
# Meant to live in the server config as services/brainroot-control/ (this whole
# folder: default.nix, server.js, public/), imported from configuration.nix.
#
# Native service like services/adguard (no docker): it's small, and it must
# be able to put the blocks back even when the external disk / docker are
# down. State (today's unlocks + the ids to restore) in
# /var/lib/private/brainroot-control/state.json.
#
# Credentials: reuses /etc/adguardhome-credentials.env (ADGUARD_USER /
# ADGUARD_PASS), the same file services/adguard/dnslan.nix reads.
{ pkgs, ... }:

let
  port = 3090;

  app = pkgs.runCommand "brainroot-control" { } ''
    mkdir -p $out/public
    cp ${./server.js} $out/server.js
    cp ${./public/index.html} $out/public/index.html
  '';
in
{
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
      UNLOCK_MINUTES = "20";
      UNLOCKS_PER_DAY = "3";
      TIME_ZONE = "America/Sao_Paulo";
      # Checked by the app too, not only by the firewall below.
      ALLOWED_NETS = "192.168.15.0/24,fd00::/64,127.0.0.1/32,::1/128";
    };

    serviceConfig = {
      ExecStart = "${pkgs.nodejs}/bin/node ${app}/server.js";
      EnvironmentFile = "/etc/adguardhome-credentials.env";
      DynamicUser = true;
      StateDirectory = "brainroot-control";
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
}
