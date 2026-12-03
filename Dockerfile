# Étape 1 : Build de l'application
# Sécurité (03/12/2026) : Node 24 (LTS maintenue) au lieu de 23.9 (version sans correctifs de sécurité).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# npm ci : installe exactement les versions du package-lock (build reproductible, échoue si le lock est désynchronisé).
RUN npm ci --legacy-peer-deps
COPY . .
RUN npm run build
# Les dépendances de développement (tsx, drizzle-kit, vitest…) ne partent pas en production.
RUN npm prune --omit=dev --legacy-peer-deps

# --- Étape de Production ---
FROM node:24-alpine
# zlib : dernière version corrigée du dépôt Alpine (une version figée disparaît des dépôts et casse le build)
RUN apk add --no-cache --upgrade zlib

WORKDIR /app

# Sécurité (03/12/2026) : le processus ne tourne plus en root ; /app reste inscriptible par lui (exports, fichiers locaux).
COPY --chown=node:node --from=build /app/dist .
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/package.json ./package.json
COPY --chown=node:node --from=build /app/templates ./templates
RUN chown node:node /app

ENV NODE_OPTIONS="--max-old-space-size=5120"
ENV PORT=3000
# Audit F-T7-07 : les horaires de cours sont stockés et calculés en UTC (Abidjan = UTC+0).
ENV TZ=UTC
# Sécurité (03/12/2026) : production par défaut. Hors production (Swagger, CORS ouvert, cookie sans Secure…) seulement si
# le fichier d'environnement le demande explicitement (recette, développement).
ENV NODE_ENV=production

USER node

EXPOSE 3000

CMD ["node", "server.js"] 
