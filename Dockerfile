FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY src/ ./src/
COPY worker/ ./worker/
RUN pnpm run worker:build

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/build/worker/index.mjs ./build/worker/
COPY worker/node.mjs ./worker/
USER node
EXPOSE 8080
CMD ["node", "worker/node.mjs"]
