/**
 * Confiance dans le reverse proxy (`trustProxy` de Fastify).
 *
 * Fastify 5.12 a désactivé la confiance « par nombre de sauts » (`trustProxy: 1`) : un
 * nombre échoue désormais « fermé », donc `request.ip` devient l'adresse du proxy pour tous
 * les clients (rate-limit, journal d'audit, documents) et `request.protocol` reste `http`
 * derrière TLS. On désigne donc les proxys de confiance par ADRESSE : seuls les pairs de
 * ces réseaux peuvent fournir `X-Forwarded-*` ; un client direct ne peut pas les usurper.
 *
 * `TRUST_PROXY` (liste d'IP / CIDR / noms proxy-addr séparés par des virgules, ou `true` /
 * `false`) l'emporte. Par défaut : boucle locale et réseaux privés (conteneur nginx voisin,
 * réseau Docker, VPS) ainsi que le CGNAT 100.64.0.0/10 (réseaux internes d'hébergeurs).
 */
export const DEFAULT_TRUST_PROXY = 'loopback,linklocal,uniquelocal,100.64.0.0/10';

export const resolveTrustProxy = (
  raw: string | undefined = process.env.TRUST_PROXY
): boolean | string => {
  const value = raw?.trim();
  if (!value) return DEFAULT_TRUST_PROXY;
  if (value.toLowerCase() === 'true') return true;
  if (value.toLowerCase() === 'false') return false;
  return value;
};
