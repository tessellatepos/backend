FROM node:26-alpine AS builder
RUN npm install -g pnpm@11.24.0
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml* ./
# The just-published sdk packages are younger than pnpm's release-age policy; drop these once they are a day old.
ENV pnpm_config_verify_deps_before_run=false
# Validation builds in CI (CI_RESOLVED=1) install the graph that the check job
# resolved, from a store staged beside it, with no network. They carry
# .ci-deps/ (tarballs and store) and the resolved lockfile. The release-age and
# trust policies use the metadata cached by the staging fetch. The check and
# online store fetch enforce them before this offline install. Any other build
# ignores that directory.
ARG CI_RESOLVED=
COPY .ci-dep[s]/ ./.ci-deps/
RUN --network=none if [ -n "$CI_RESOLVED" ]; then \
        XDG_CACHE_HOME=/app/.ci-deps/cache \
            pnpm install --frozen-lockfile --offline --ignore-scripts --store-dir .ci-deps/store \
            '--config.minimumReleaseAgeExclude=@tessellatepos/*'; \
    fi
RUN if [ -z "$CI_RESOLVED" ]; then \
        pnpm install --frozen-lockfile --ignore-scripts '--config.minimumReleaseAgeExclude=@tessellatepos/*'; \
    fi
# Nightly images (PRs, main) swap in exact nightly @tessellatepos builds from
# GitHub Packages; release images keep package.json's pins. The token is a
# build secret and the .npmrc is removed in the same layer.
ARG TESSELLATE_NIGHTLY=
RUN --mount=type=secret,id=npm_token \
    if [ -n "$TESSELLATE_NIGHTLY" ]; then \
        echo '@tessellatepos:registry=https://npm.pkg.github.com' > .npmrc && \
        printf '//npm.pkg.github.com/:_authToken=%s\n' "$(cat /run/secrets/npm_token)" > "$HOME/.npmrc" && \
        pnpm add -E $TESSELLATE_NIGHTLY --ignore-scripts '--config.minimumReleaseAgeExclude=@tessellatepos/*' && \
        rm .npmrc "$HOME/.npmrc"; \
    fi

COPY tsconfig.json ./
COPY src ./src
RUN --network=none pnpm run build
# A validation build keeps using its staged store, or pnpm asks to purge node_modules.
RUN --network=none \
    if [ -n "$CI_RESOLVED" ]; then \
        export pnpm_config_store_dir=/app/.ci-deps/store pnpm_config_offline=true \
            pnpm_config_minimum_release_age=0 pnpm_config_trust_policy=off; \
    fi; \
    pnpm prune --prod --ignore-scripts '--config.minimumReleaseAgeExclude=@tessellatepos/*'

FROM node:26-alpine AS production
ENV NODE_ENV=production
WORKDIR /app

RUN addgroup -g 1001 -S nodejs && adduser -S express -u 1001 -G nodejs

COPY --from=builder --chown=express:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=express:nodejs /app/package.json ./
COPY --from=builder --chown=express:nodejs /app/dist ./dist
# Resolved relative to the working directory at runtime
COPY --chown=express:nodejs drizzle ./drizzle
# Plugins are mounted or copied in here; the server also creates it if missing
RUN mkdir plugins && chown express:nodejs plugins

USER express
EXPOSE 3000

# Any HTTP response means the server is up; only a connection failure is unhealthy
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
