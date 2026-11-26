/**
 * Audit n°2 - Fix-Lot 1 (F2-U6-16, contrôle vert devenu test) : la rotation des clés JWT.
 * Avec `JWT_PUBLIC_KEY_PREVIOUS`, un jeton signé par l'ancienne clé reste accepté pendant la rotation ;
 * une fois la variable retirée, il est refusé. Clés générées à la volée, rien n'est lu sur disque.
 */
import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { signJwtRs256, verifyJwtRs256WithAnyKey } from '../../src/shared/auth/jwt.js';

const pair = () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pub: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    priv: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
};
const oldPair = pair();
const newPair = pair();
const strangerPair = pair();
const sign = (privateKeyPem: string) => signJwtRs256({
  payload: { sub: 'u', role: 'teacher', schemaName: 's' },
  privateKeyPem,
  expiresIn: '15m',
});
const verify = (token: string, publicKeysPem: string[]) => verifyJwtRs256WithAnyKey({ token, publicKeysPem });

describe('rotation des clés JWT', () => {
  it('pendant la rotation [nouvelle, précédente] : ancien et nouveau jetons sont acceptés', () => {
    expect(verify(sign(oldPair.priv), [newPair.pub, oldPair.pub])).toMatchObject({ sub: 'u' });
    expect(verify(sign(newPair.priv), [newPair.pub, oldPair.pub])).toMatchObject({ sub: 'u' });
  });

  it('après retrait de JWT_PUBLIC_KEY_PREVIOUS : l\'ancien jeton est refusé, le nouveau reste valide', () => {
    expect(() => verify(sign(oldPair.priv), [newPair.pub])).toThrow();
    expect(verify(sign(newPair.priv), [newPair.pub])).toMatchObject({ sub: 'u' });
  });

  it('un jeton signé par une clé inconnue est refusé', () => {
    expect(() => verify(sign(strangerPair.priv), [newPair.pub, oldPair.pub])).toThrow();
  });
});
