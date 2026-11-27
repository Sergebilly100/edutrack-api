/**
 * Arrondi décimal « demi vers le haut » (F2-U3-01, Q2-U3-5) : la même règle que `ROUND(numeric, n)` en SQL
 * et que `Intl.NumberFormat` du portail parent. `Number.prototype.toFixed` arrondit la valeur binaire
 * (9,995 → « 9,99 ») : il ne doit plus servir à une moyenne affichée ou classée.
 *
 * Le décalage passe par la notation exponentielle de la représentation décimale la plus courte
 * (« 9.995e2 »), qui évite l'erreur de multiplication binaire.
 */
export const roundHalfUp = (value: number, digits = 2): number => {
  if (!Number.isFinite(value)) return value;
  const sign = value < 0 ? -1 : 1;
  const shifted = Number(`${Math.abs(value)}e${digits}`);
  // `Math.abs(value)` très grand ou très petit peut s'écrire en notation exponentielle : repli arithmétique.
  if (!Number.isFinite(shifted)) return sign * Math.round(Math.abs(value) * 10 ** digits) / 10 ** digits;
  return sign * Number(`${Math.round(shifted)}e-${digits}`);
};
