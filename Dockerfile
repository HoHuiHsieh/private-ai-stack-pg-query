FROM node:22-alpine AS base
WORKDIR /app
# Both targets run as the non-root "app" user.
RUN addgroup -S app && adduser -S app -G app

# Dev target: source is bind-mounted by services/pg-query/docker-compose.dev.yml
FROM base AS dev
COPY package*.json ./
RUN npm install && chown -R app:app /app
COPY . .
EXPOSE 3000
USER app
CMD ["npm", "run", "dev"]

# Prod target: tsx runs the TypeScript directly (it is a runtime dependency).
FROM base AS runner
ENV NODE_ENV=production
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force && chown -R app:app /app
COPY --chown=app:app . .
EXPOSE 3000
USER app
CMD ["npm", "start"]
