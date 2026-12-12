FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY dist/*.js dist/
COPY dist/sdk/*.js dist/sdk/
COPY scripts/*.mjs scripts/

USER node
