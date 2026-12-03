FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS builder
WORKDIR /app

RUN for attempt in 1 2 3; do \
    apk add --no-cache --virtual .build-deps python3 make g++ && break; \
    if [ "$attempt" -eq 3 ]; then exit 1; fi; \
    sleep $((attempt * 10)); \
  done

RUN corepack enable && corepack prepare pnpm@10.34.4 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches patches
COPY auth/package.json auth/package.json
COPY contracts/package.json contracts/package.json
COPY gateway/package.json gateway/package.json
COPY indexer/package.json indexer/package.json
COPY notifications/package.json notifications/package.json
COPY oracle/package.json oracle/package.json
COPY reconciliation/package.json reconciliation/package.json
COPY relayer/package.json relayer/package.json
COPY ricardian/package.json ricardian/package.json
COPY sdk/package.json sdk/package.json
COPY shared-auth/package.json shared-auth/package.json
COPY shared-db/package.json shared-db/package.json
COPY shared-edge/package.json shared-edge/package.json
COPY shared-http/package.json shared-http/package.json
COPY shared-telemetry/package.json shared-telemetry/package.json
COPY treasury/package.json treasury/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY indexer indexer
COPY notifications notifications
COPY shared-db shared-db
COPY shared-edge shared-edge
COPY shared-telemetry shared-telemetry

RUN pnpm --filter @agroasys/notifications run build \
  && pnpm --filter indexer run build

FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS runtime
ENV NODE_ENV=production
WORKDIR /app

ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
  https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
  /app/aws-rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/app/aws-rds-global-bundle.pem

RUN for attempt in 1 2 3; do \
    apk upgrade --no-cache && break; \
    if [ "$attempt" -eq 3 ]; then exit 1; fi; \
    sleep $((attempt * 10)); \
  done \
  && corepack enable \
  && corepack prepare pnpm@10.34.4 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches patches
COPY auth/package.json auth/package.json
COPY contracts/package.json contracts/package.json
COPY gateway/package.json gateway/package.json
COPY indexer/package.json indexer/package.json
COPY notifications/package.json notifications/package.json
COPY oracle/package.json oracle/package.json
COPY reconciliation/package.json reconciliation/package.json
COPY relayer/package.json relayer/package.json
COPY ricardian/package.json ricardian/package.json
COPY sdk/package.json sdk/package.json
COPY shared-auth/package.json shared-auth/package.json
COPY shared-db/package.json shared-db/package.json
COPY shared-edge/package.json shared-edge/package.json
COPY shared-http/package.json shared-http/package.json
COPY shared-telemetry/package.json shared-telemetry/package.json
COPY treasury/package.json treasury/package.json
RUN for attempt in 1 2 3; do \
    apk add --no-cache --virtual .build-deps python3 make g++ && break; \
    if [ "$attempt" -eq 3 ]; then exit 1; fi; \
    sleep $((attempt * 10)); \
  done \
  && pnpm install --frozen-lockfile --prod --ignore-scripts \
  && pnpm store prune \
  && corepack disable \
  && rm -rf /root/.cache/node/corepack \
    /opt/yarn-v* \
    /usr/local/lib/node_modules/corepack \
    /usr/local/lib/node_modules/npm \
  && rm -f /usr/local/bin/corepack /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/pnpm /usr/local/bin/pnpx \
  && apk del .build-deps

COPY --from=builder /app/indexer/package.json /app/indexer/package.json
COPY --from=builder /app/indexer/lib /app/indexer/lib
COPY --from=builder /app/indexer/db /app/indexer/db
COPY --from=builder /app/indexer/migrate.js /app/indexer/migrate.js
COPY --from=builder /app/indexer/adopt-staging-history.js /app/indexer/adopt-staging-history.js
COPY --from=builder /app/indexer/quarantine.js /app/indexer/quarantine.js
COPY --from=builder /app/indexer/schema.graphql /app/indexer/schema.graphql
COPY --from=builder /app/notifications/dist /app/notifications/dist
COPY --from=builder /app/shared-db /app/shared-db
COPY --from=builder /app/shared-edge /app/shared-edge
COPY --from=builder /app/shared-telemetry /app/shared-telemetry

RUN addgroup -S agro && adduser -S agro -G agro \
  && chown -R agro:agro /app

ARG COTSEL_COMMIT_SHA
ENV COTSEL_COMMIT_SHA=${COTSEL_COMMIT_SHA}

USER agro

WORKDIR /app/indexer

CMD ["node", "-r", "dotenv/config", "lib/main.js"]
