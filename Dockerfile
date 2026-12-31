# Multi-stage build for production
# Imagem fixada por digest (o Dependabot atualiza): uma tag pode ser
# republicada com outro conteúdo.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN mkdir -p public
# Commit e hora do build, mostrados em /health e /configure. O commit sai do .git
# do contexto; GIT_SHA serve para quando ele não vem junto.
ARG GIT_SHA=
RUN GIT_SHA="$GIT_SHA" npm run build

# ── Production ─────────────────────────────────────────────
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS production

# Com NODE_ENV=production o servidor exige BASE_URL (ver src/server.ts)
ENV NODE_ENV=production

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public

RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001 && \
    chown -R nodejs:nodejs /app

USER nodejs

EXPOSE 7000

# Healthcheck usa a própria instância local
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:' + (process.env.PORT || 7000) + '/health', (res) => { process.exit(res.statusCode === 200 ? 0 : 1) }).on('error', () => process.exit(1))"

# node direto (sem npm) para o SIGTERM do docker stop chegar ao processo
CMD ["node", "dist/server.js"]
