# Twiggy API: builds one bundled file, runs it on a slim Node image.
# Build context is the repository root:  docker build -t twiggy-api .
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
# install dependencies first so this layer is cached until package files change
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY apps/api apps/api
COPY packages/shared packages/shared
RUN pnpm --filter @twiggy/api build

FROM node:22-slim
# NODE_OPTIONS keeps Node under the 512 MB of a free instance, so it garbage-collects instead of being OOM-killed
ENV NODE_ENV=production \
    PORT=8080 \
    MIGRATIONS_DIR=/app/drizzle \
    NODE_OPTIONS=--max-old-space-size=384
WORKDIR /app
# tells Node the bundle is an ES module (avoids a startup re-parse warning)
RUN echo '{"type":"module"}' > package.json
COPY --from=build /app/apps/api/dist ./dist
COPY --from=build /app/apps/api/drizzle ./drizzle
USER node
EXPOSE 8080
CMD ["node", "--enable-source-maps", "dist/server.js"]
