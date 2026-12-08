# brainroot-control

Página só da rede local que libera os **Serviços Bloqueados** do AdGuard Home
(TikTok, YouTube, …) por **20 minutos**, no máximo **3 vezes por dia**. As
liberações voltam à meia-noite (America/Sao_Paulo).

## Como funciona
- **Liberar**: lê a lista global de serviços bloqueados do AdGuard, salva essa
  lista em `state.json` e deixa a lista vazia. O horário (schedule) do AdGuard
  não é mexido.
- **Fim dos 20 min**: devolve a lista salva, somando com o que tiver sido
  adicionado na UI do AdGuard nesse meio-tempo. Se o AdGuard não responder,
  tenta de novo a cada 2 s. Se o serviço reiniciar durante a liberação, o
  bloqueio volta assim que ele subir de novo.
- Não libera se nada estiver bloqueado, se já estiver liberado, ou se o
  horário do AdGuard já estiver liberando agora (assim não gasta uma vez à toa).
- **Só LAN**: o firewall abre a porta só para `192.168.15.0/24` e `fd00::/64`,
  e o próprio app recusa (403) qualquer IP fora de `ALLOWED_NETS`.
- A cota é **da casa toda**, não por aparelho (o desbloqueio também é para a
  rede toda). A página mostra a hora e o IP de cada liberação do dia.

O que fica bloqueado é escolhido no AdGuard: **Filtros > Serviços bloqueados**.

## Rodar local
```bash
export ADGUARD_USER=admin ADGUARD_PASS='...'
export ADGUARD_URL=http://127.0.0.1:3080   # ex.: tunnel ssh -L 3080:127.0.0.1:3080
node server.js                             # http://localhost:3090
```

| Variável          | Padrão                                              |
|-------------------|-----------------------------------------------------|
| `PORT` / `HOST`   | `3090` / `0.0.0.0`                                  |
| `ADGUARD_URL`     | `http://127.0.0.1:3080`                             |
| `ADGUARD_USER/PASS` | obrigatórias                                      |
| `UNLOCK_MINUTES`  | `20`                                                |
| `UNLOCKS_PER_DAY` | `3`                                                 |
| `TIME_ZONE`       | `America/Sao_Paulo` (meia-noite da cota)            |
| `ALLOWED_NETS`    | `192.168.15.0/24,fd00::/64,127.0.0.1/32,::1/128`    |
| `STATE_FILE`      | `$STATE_DIRECTORY/state.json`, ou `./state/state.json` |

## Instalar num servidor NixOS
1. Copie esta pasta (`default.nix`, `server.js`, `public/`) para
   `<server-config>/services/brainroot-control/`.
2. Em `configuration.nix`, adicione `./services/brainroot-control` aos imports.
3. `sudo nixos-rebuild switch`. A página fica em `http://192.168.15.11:3090`.

Usa o `/etc/adguardhome-credentials.env` que já existe (o mesmo do
`dnslan-update`). Logs: `logservice brainroot-control`.

## Limites
- Só mexe na lista **global**. Um cliente persistente do AdGuard com lista
  própria ("usar serviços bloqueados globais" desligado) não é liberado.
- Quando o bloqueio volta, apps já conectados podem continuar funcionando por
  um tempo: o cache de DNS do aparelho e as conexões abertas não caem na hora.
