/** Audit n°2 U6 : la rotation de clé JWT (JWT_PUBLIC_KEY_PREVIOUS) accepte-t-elle un jeton signé avec l'ancienne paire ? Clés générées à la volée, rien lu sur disque. */
import { generateKeyPairSync } from 'node:crypto';

import { signJwtRs256, verifyJwtRs256WithAnyKey } from '../../src/shared/auth/jwt.js';

const pem = (k: ReturnType<typeof generateKeyPairSync>) => ({
  pub: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
});
const rsa = () => pem(generateKeyPairSync('rsa', { modulusLength: 2048 }) as never);
const oldPair = rsa(); const newPair = rsa(); const strangerPair = rsa();
const sign = (priv: string, expiresIn = '15m') => signJwtRs256({ payload: { sub: 'u', role: 'teacher', schemaName: 's' }, privateKeyPem: priv, expiresIn });
const check = (label: string, token: string, keys: string[]) => {
  try { verifyJwtRs256WithAnyKey({ token, publicKeysPem: keys }); console.log(`${label} : ACCEPTÉ`); }
  catch (e) { console.log(`${label} : REFUSÉ (${(e as Error).message})`); }
};
const tokOld = sign(oldPair.priv); const tokNew = sign(newPair.priv); const tokStranger = sign(strangerPair.priv);
check('ancien jeton, clés [nouvelle, précédente]', tokOld, [newPair.pub, oldPair.pub]);
check('ancien jeton, clés [nouvelle] seule (après retrait)', tokOld, [newPair.pub]);
check('nouveau jeton, clés [nouvelle, précédente]', tokNew, [newPair.pub, oldPair.pub]);
check('jeton d\'une clé inconnue', tokStranger, [newPair.pub, oldPair.pub]);
