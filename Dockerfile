FROM node:26-alpine AS base
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Installs the pinned version, for example "pnpm@11.15.1".
RUN npm install --global "$(node --print 'require("./package.json").packageManager')"

FROM base AS builder
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM base AS dependencies
RUN pnpm install --frozen-lockfile --prod

FROM node:26-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
