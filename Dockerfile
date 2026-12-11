FROM node:22-alpine AS build
RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN corepack install && pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY contracts ./contracts
COPY controllers ./controllers
COPY errors ./errors
COPY lib ./lib
COPY routes ./routes
COPY security ./security
COPY utils ./utils
COPY zodSchemas ./zodSchemas
COPY server.ts ./

RUN pnpm run build

FROM node:22-alpine AS prod-deps
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack install && pnpm install --prod --frozen-lockfile

FROM node:22-alpine AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./

COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node certs ./certs

USER node
EXPOSE 3000

CMD ["node", "dist/server.js"]
