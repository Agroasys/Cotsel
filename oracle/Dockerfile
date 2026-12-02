FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS builder
WORKDIR /app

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

RUN for attempt in 1 2 3; do \
    apk add --no-cache --virtual .build-deps python3 make g++ && break; \
    if [ "$attempt" -eq 3 ]; then exit 1; fi; \
    sleep $((attempt * 10)); \
  done

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY notifications notifications
COPY oracle oracle
COPY sdk sdk
COPY shared-db shared-db
COPY shared-edge shared-edge
COPY shared-http shared-http
COPY shared-telemetry shared-telemetry

RUN pnpm --filter @agroasys/sdk run build \
  && pnpm --filter @agroasys/notifications run build \
  && pnpm --filter oracle run build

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

COPY --from=builder /app/notifications/dist /app/notifications/dist
COPY --from=builder /app/sdk/dist /app/sdk/dist
COPY --from=builder /app/shared-db /app/shared-db
COPY --from=builder /app/shared-edge /app/shared-edge
COPY --from=builder /app/shared-http /app/shared-http
COPY --from=builder /app/shared-telemetry /app/shared-telemetry
COPY --from=builder /app/oracle/dist /app/oracle/dist
COPY --from=builder /app/oracle/src/database/schema.sql /app/oracle/src/database/schema.sql
COPY --from=builder /app/oracle/src/database/migrations.json /app/oracle/src/database/migrations.json

RUN addgroup -S agro && adduser -S agro -G agro \
  && chown -R agro:agro /app

ARG COTSEL_COMMIT_SHA
ENV COTSEL_COMMIT_SHA=${COTSEL_COMMIT_SHA}

USER agro

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.PORT||3001;fetch('http://127.0.0.1:'+p+'/api/oracle/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1));"

CMD ["node", "oracle/dist/server.js"]
