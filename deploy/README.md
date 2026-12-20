# Hosted deployment: runtime + console + Caddy (TLS)

Expected layout (sibling checkouts, as in this workspace):

```
hela-mcp-ecosystem/   # mounted read-only at /ecosystem
hela-runtime/         # includes deploy/
hela-console/         # console UI + API
```

## Run

```sh
cd hela-runtime/deploy
cp .env.example .env
# edit DOMAIN and set HELA_ADMIN_TOKEN=$(openssl rand -hex 32)
docker compose up -d --build
docker compose logs -f console   # first run prints the bootstrap token
```

Open `https://$DOMAIN/`, enter the bootstrap token from the console logs (or
`docker compose exec console cat /data/console/bootstrap.token`), choose the
admin password, optionally enable TOTP, then create client tokens under
**Clients** and point MCP clients at `https://$DOMAIN/mcp` with
`Authorization: Bearer hlk_…`.

## What is exposed

- Caddy: ports 80/443 only.
- Runtime HTTP 8787 and admin API 8091: internal Docker network only.
- Console 8092: internal Docker network only.
- The runtime admin token is shared through `HELA_ADMIN_TOKEN`; the runtime also
  writes `/data/admin.token` (0600) inside the `hela-data` volume.

## Local without Docker

```sh
# runtime (state in ~/.local/state/hela-runtime)
HELA_PROFILE=dev-workspace node ../hela-runtime/dist/index.js --transport http --port 8090 --admin-port 8091

# console (reads ~/.local/state/hela-runtime/admin.token)
node ../hela-console/dist/index.js --port 8092
```

For a local domain, put Caddy/nginx in front with the same `/mcp*` + everything
else split, and set `HELA_CONSOLE_COOKIE_SECURE=1` once TLS is in front.
