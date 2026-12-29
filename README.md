# Tessellate backend

The API server for Tessellate, an open source point-of-sale platform. It keeps
the catalog, orders, customers, users and devices, takes payments through
Square or a built-in cash-only provider, and runs plugins.

It is one part of a running store. The
[frontend](https://github.com/tessellatepos/frontend) is the till and admin
site, and the [mobile app](https://github.com/tessellatepos/mobile-app) runs the
till on a tablet with a card reader.

Tessellate is in alpha. Any release can change the API or the database.

## Run it with Docker

Images are published to `ghcr.io/tessellatepos/backend`.

| Tag                           | What it is                        |
| ----------------------------- | --------------------------------- |
| A version, e.g. `0.0.3-alpha` | One release. Use this for a store |
| `latest`                      | The newest release                |
| `nightly`                     | The newest build of `main`        |

This `compose.yml` runs a whole store with the local provider, so it needs no
Square account:

```yaml
name: tessellate

services:
    postgres:
        image: postgres:15-alpine
        environment:
            POSTGRES_USER: tessellate
            POSTGRES_PASSWORD: tessellate
        volumes:
            - postgres:/var/lib/postgresql/data
        healthcheck:
            test: ["CMD-SHELL", "pg_isready -U tessellate"]
            interval: 5s

    redis:
        image: redis:7-alpine

    backend:
        image: ghcr.io/tessellatepos/backend:latest
        depends_on:
            postgres: { condition: service_healthy }
            redis: { condition: service_started }
        environment:
            PROVIDER: local
            DATABASE_URL: postgresql://tessellate:tessellate@postgres:5432/tessellate
            REDIS_URL: redis://redis:6379
            TOKEN_ENCRYPTION_KEY: ${TOKEN_ENCRYPTION_KEY:?}
            BETTER_AUTH_SECRET: ${BETTER_AUTH_SECRET:?}
            SETUP_TOKEN: ${SETUP_TOKEN:?}

    frontend:
        image: ghcr.io/tessellatepos/frontend:latest
        depends_on: [backend]
        ports:
            - "8080:80"

volumes:
    postgres:
```

Create the secrets once and keep them. Without the same `TOKEN_ENCRYPTION_KEY`,
the backend can't read the credentials it stored.

```sh
cat > .env <<EOF
TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
SETUP_TOKEN=$(openssl rand -hex 16)
EOF
docker compose up -d
```

Open <http://localhost:8080/setup>, enter the `SETUP_TOKEN` from `.env`, and
follow the wizard to create the owner account and the store.

The backend updates its database tables each time it starts. Back up the
database before you change versions.

## Settings

All settings are environment variables. In development they can also go in a
`.env` file.

### Required

| Variable               | What it is                                                                       |
| ---------------------- | -------------------------------------------------------------------------------- |
| `DATABASE_URL`         | PostgreSQL connection string                                                     |
| `REDIS_URL`            | Redis connection string                                                          |
| `TOKEN_ENCRYPTION_KEY` | 32 bytes, as hex or base64. Encrypts stored credentials, such as Square's tokens |
| `BETTER_AUTH_SECRET`   | A long random string that signs sessions                                         |

### Store and setup

| Variable                         | Default  | What it does                                                                                                                                                                                              |
| -------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROVIDER`                       | `square` | `square` or `local`. Only the starting choice: once one is picked in setup or Settings, that one is used                                                                                                  |
| `SETUP_TOKEN`                    | none     | A code the setup wizard asks for before it creates the owner. Without it, anyone who reaches a new store first can claim it                                                                               |
| `DEV_SEED`                       | `false`  | `true` creates the owner `admin` / `password`, a "Test Store" and a demo catalog. Needs `NODE_ENV=development`, and is refused when `SETUP_TOKEN` or `PUBLIC_URL` is set. Does nothing once a user exists |
| `INVOICE_OVERDUE_DAYS`           | `7`      | Days after its due date before an unpaid invoice counts as overdue                                                                                                                                        |
| `ORDER_EXPIRY_MINUTES`           | `30`     | How long an unpaid gateway order stays open                                                                                                                                                               |
| `MAX_OPEN_ORDERS_PER_CREDENTIAL` | `50`     | Open orders one gateway credential may have at once                                                                                                                                                       |
| `TENDER_TIMEOUT_MS`              | `10000`  | How long a plugin tender may take to answer                                                                                                                                                               |

### Address and network

| Variable                     | Default                                   | What it does                                                                                                                                     |
| ---------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`                   | `production` in the image, otherwise none | `development` trusts browsers on localhost and allows `DEV_SEED`                                                                                 |
| `PORT`                       | `3000`                                    | Port the server listens on                                                                                                                       |
| `PUBLIC_URL`                 | none                                      | The store's public address. Online payments need it to be `https`. Unset means a local network, with no host restrictions                        |
| `EXPOSE_ADMIN_ON_PUBLIC_URL` | `false`                                   | `true` also serves the till and admin site on `PUBLIC_URL`. Otherwise that address only answers `/gateway`, `/webhooks`, `/member` and `/health` |
| `ALLOWED_HOSTS`              | any                                       | Comma-separated host names the server answers to                                                                                                 |
| `TRUST_PROXY`                | from the URL                              | Proxies in front of the server, as a number or a list of addresses. `1` if `PUBLIC_URL` is `https`, otherwise `0`                                |
| `MEMBER_ORIGINS`             | none                                      | Comma-separated origins of plugin member sites that may call `/member`                                                                           |
| `FRONTEND_URL`               | `PUBLIC_URL`, if it serves the till       | Address of the till. The mobile app asks the backend for it, so on a local network set it to an address your tablets can open                    |
| `FRONTEND_DIR`               | none                                      | Folder with a built frontend, for serving the till from this server instead of from its own container                                            |

`FRONTEND_URL`, `BETTER_AUTH_URL` (the address sign-in links use) and
`SQUARE_REDIRECT_URL` (see below) override what the backend works out from
`PUBLIC_URL`. The backend logs a deprecation warning when they are set.

### Square

| Variable                       | What it is                                                              |
| ------------------------------ | ----------------------------------------------------------------------- |
| `SQUARE_APPLICATION_ID`        | The application's id, from the Square developer dashboard               |
| `SQUARE_APPLICATION_SECRET`    | Its OAuth secret                                                        |
| `SQUARE_ENVIRONMENT`           | `sandbox` for Square's test environment. Anything else is production    |
| `SQUARE_WEBHOOK_SIGNATURE_KEY` | Checks that webhooks come from Square                                   |
| `SQUARE_TOKEN`                 | An access token to use when no store is connected. For development only |

In the Square developer dashboard, set two addresses:

- **Redirect URL:** `/api/v1/square/oauth/callback` on the address staff use for
  the admin site. If that is not `PUBLIC_URL`, set `SQUARE_REDIRECT_URL` to the
  same full address.
- **Webhook URL:** `<PUBLIC_URL>/webhooks/square`.

Then connect the store from **Settings** in the admin site.

Card details never pass through this server. Square's terminal or the mobile
app takes the card, and the backend checks the resulting payment with Square.

## Plugins

Put each plugin in its own folder under `plugins/`, named after the `name` in
its `package.json`, and restart. In the Docker image that is
`/app/plugins/<name>/`. An owner can also install one from its GitHub release
in Settings.

To write one, see
[`@tessellatepos/plugin-sdk`](https://github.com/tessellatepos/plugin-sdk) and
[plugin-example](https://github.com/tessellatepos/plugin-example).

## Develop

You need Node.js 26, pnpm, PostgreSQL and Redis.

```sh
pnpm install --ignore-scripts

export DATABASE_URL=postgresql://user:password@localhost:5432/tessellate
export REDIS_URL=redis://localhost:6379
export TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)
export BETTER_AUTH_SECRET=$(openssl rand -base64 32)
export NODE_ENV=development PROVIDER=local DEV_SEED=true
pnpm dev
```

The server listens on <http://localhost:3000>. Start the frontend next to it and
sign in as `admin` / `password`.

Between releases, `main` can use SDK features that are not on npm yet. Type
checking then fails and parts of the API don't work. Check out the newest release
tag to avoid that, or install the SDK nightlies from GitHub Packages, as CI does.

| Command      | What it does                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------- |
| `pnpm build` | Compiles to `dist/`                                                                               |
| `pnpm start` | Runs the compiled server                                                                          |
| `pnpm test`  | Runs the tests. `DATABASE_URL` must name a database ending in `_test`, because the tests clear it |
| `pnpm lint`  | Checks formatting and lint rules                                                                  |

| Folder              | What is in it                                                         |
| ------------------- | --------------------------------------------------------------------- |
| `src/endpoints/v1/` | API routes, loaded from the files in the folder                       |
| `src/services/`     | Everything the routes call: orders, catalog, Square, database, Redis  |
| `src/gateway/`      | The API for online stores and other outside systems, and its webhooks |
| `src/members/`      | Routes plugins serve to their own members                             |
| `src/plugin/`       | Installing, loading and running plugins                               |
| `drizzle/`          | Database migrations                                                   |

## License

[AGPL-3.0-only](LICENSE)
