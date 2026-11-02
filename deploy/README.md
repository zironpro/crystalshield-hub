# Hosting on Crystal Shield's own VPS

Docker runs two containers: the hub, and Caddy in front of it for automatic HTTPS. The hub's data — database,
photos, signatures and nightly backups — lives in the Docker volume `crystalshield_hub-data`. Updates rebuild the
app and keep the volume.

## One-time

1. Get SSH access. Add the ZironPro key to `/root/.ssh/authorized_keys`:
   `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILN0FFKU7431dsosdfnasV0AluCAOOOLmsGAHOJu8uZ0 zironpro -> crystalshield vps`
2. DNS (Microsoft 365 for crystalshield.ae): A record `hub` → the VPS IP.
3. `CS_HOST=<ip> deploy/server.sh setup`
4. Create `/opt/crystalshield-hub/.env` on the server:
   ```
   DOMAIN=hub.crystalshield.ae
   APP_URL=https://hub.crystalshield.ae
   ADMIN_EMAIL=admin@crystalshield.ae
   ADMIN_PASSWORD=<chosen by the client, 8+ characters>
   ```
5. `CS_HOST=<ip> deploy/server.sh push`, then open https://hub.crystalshield.ae.

## Everyday

- Update after a code change: `CS_HOST=<ip> deploy/server.sh push`
- Download a copy of the live database: `CS_HOST=<ip> deploy/server.sh backup`
- Bring data in from another server (e.g. the old Dokploy app): `CS_HOST=<ip> deploy/server.sh restore old-hub.db`
- Logs: `CS_HOST=<ip> deploy/server.sh logs`

Never run `docker compose down -v` or `docker volume rm`: that deletes the hub's data.
