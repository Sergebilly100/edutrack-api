# Étape 1 : Build de l'application
FROM node:23.9.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install --legacy-peer-deps
COPY . .
RUN npm run build

# --- Étape de Production ---
FROM node:23.9.0-alpine
# zlib : dernière version corrigée du dépôt Alpine (une version figée disparaît des dépôts et casse le build)
RUN apk add --no-cache --upgrade zlib

WORKDIR /app

COPY --from=build /app/dist .
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/templates ./templates

ENV NODE_OPTIONS="--max-old-space-size=5120"
ENV PORT=3000
# Audit F-T7-07 : les horaires de cours sont stockés et calculés en UTC (Abidjan = UTC+0).
ENV TZ=UTC

EXPOSE 3000

CMD ["node", "server.js"] 
