FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/package.json
COPY ui/package.json ui/package.json
RUN npm ci --workspace api --no-audit --no-fund
COPY api/tsconfig.json api/tsconfig.json
COPY api/src api/src
RUN npm run build --workspace api

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=4000 SAMANTHA_BIND_HOST=0.0.0.0 SAMANTHA_DATA_DIR=/tmp/samantha
COPY package.json package-lock.json ./
COPY api/package.json api/package.json
COPY ui/package.json ui/package.json
RUN npm ci --workspace api --omit=dev --no-audit --no-fund
WORKDIR /app/api
COPY --from=build /app/api/dist ./dist
COPY supabase/migrations/ /app/supabase/migrations/
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
