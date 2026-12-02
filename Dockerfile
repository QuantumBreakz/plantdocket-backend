# One build, one image per deployable: --build-arg ENTRY=services/library/src/main.js
# (or services/transfer/src/main.js, services/transfer/src/worker-main.js, cmd/migrator/main.js).
# ponytail: shared Dockerfile with an ENTRY arg; split per service if images need different system packages.
FROM node:24-alpine AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY cmd cmd
COPY internal internal
COPY services services
RUN pnpm build && pnpm prune --prod

FROM node:24-alpine
ARG ENTRY
ENV NODE_ENV=production ENTRY=${ENTRY}
WORKDIR /app
COPY --from=build /src/node_modules node_modules
COPY --from=build /src/dist .
COPY --from=build /src/package.json .
COPY services/library/migrations services/library/migrations
COPY services/transfer/migrations services/transfer/migrations
USER node
CMD ["sh", "-c", "exec node \"$ENTRY\""]
