import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { deriveRoomManualCode, normalizeRoomManualCode, ROOM_MANUAL_CODE_LENGTH } from '../../src/shared/utils/room-manual-code.js';

describe('code de secours d\'une salle', () => {
  it('est stable, de 8 caractères lisibles (sans 0, O, 1, I, L)', () => {
    const token = randomBytes(32).toString('hex');
    const code = deriveRoomManualCode(token);
    expect(code).toHaveLength(ROOM_MANUAL_CODE_LENGTH);
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    expect(deriveRoomManualCode(token)).toBe(code);
  });

  it('change quand le QR est régénéré, et reste distinct d\'une salle à l\'autre', () => {
    const codes = new Set(Array.from({ length: 500 }, () => deriveRoomManualCode(randomBytes(32).toString('hex'))));
    expect(codes.size).toBe(500);
  });

  it('accepte la saisie avec espaces, tirets et minuscules', () => {
    expect(normalizeRoomManualCode('k7m2 9qxp')).toBe('K7M29QXP');
    expect(normalizeRoomManualCode('K7M2-9QXP')).toBe('K7M29QXP');
  });

  it('refuse un code trop court, trop long, ou avec des caractères ambigus', () => {
    expect(normalizeRoomManualCode('K7M2')).toBeNull();
    expect(normalizeRoomManualCode('K7M29QXPA')).toBeNull();
    expect(normalizeRoomManualCode('K7M2-9QX0')).toBeNull();
    expect(normalizeRoomManualCode('a'.repeat(64))).toBeNull();
  });
});
