FROM node:26.13.1-slim AS dependencies

ENV PNPM_HOME="/pnpm"

WORKDIR /app

COPY package.json ./

RUN PNPM_VERSION=$(node -p "require('./package.json').packageManager.match(/pnpm@([\d.]+)/)[1]") \
  && npm --global install "pnpm@${PNPM_VERSION}"

COPY pnpm-lock.yaml pnpm-workspace.yaml ./

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --prod --frozen-lockfile

FROM node:26.13.1-slim

WORKDIR /app

# The bot updates this file whenever Discord confirms the gateway connection, which is about every 41 seconds.
# Noticing and replacing a dead connection can take it two minutes.
ENV HEALTH_FILE="/tmp/healthy"

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=1 \
  CMD test -n "$(find "$HEALTH_FILE" -mmin -3)"

COPY --from=dependencies /app/node_modules ./node_modules
# The checkout may not let other users read its files.
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src

USER node

CMD ["node", "src/index.ts"]
