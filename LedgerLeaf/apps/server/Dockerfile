FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages
COPY tsconfig.json ./
RUN pnpm build

FROM base AS dependencies
RUN pnpm install --frozen-lockfile --prod

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
COPY package.json ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/apps/server/dist ./dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY apps/server/migrations ./apps/server/migrations
RUN mkdir -p /var/lib/ledgerleaf/statements && chown -R node:node /var/lib/ledgerleaf
USER node
EXPOSE 4173
CMD ["node", "dist/main.js"]
