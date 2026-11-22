/**
 * Suivi des scans du QR d'une salle (nov. 2026) : chaque scan d'un QR reconnu incrémente
 * rooms.qr_scan_count ; « Salles & QR » alerte dès 2500 scans ; la régénération remet à 0.
 */
import { describe, expect, it } from 'vitest';

import { getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

// Un scan doit tomber dans la fenêtre de synchronisation (7 j) : date du jour.
const TODAY = new Date().toISOString().slice(0, 10);

type RoomStats = { scansCount: number; scansAlertThreshold: number; scansAlert: boolean };

// Mis en cache : le test de régénération change le token de la salle de départ.
let seedRoomId: string | null = null;

const roomIdOfSeedToken = async (): Promise<string> => {
  if (seedRoomId) return seedRoomId;
  const [row] = await queryTenant<{ id: string }>(
    `SELECT id FROM ${tenantTable('rooms')} WHERE qr_token = $1`,
    [getSeedContext().validRoomToken]
  );
  if (!row) throw new Error('[test] salle de test introuvable');
  seedRoomId = row.id;
  return seedRoomId;
};

const listedStats = async (roomId: string): Promise<RoomStats> => {
  const response = await request().get('/api/v1/rooms').set(await getAuthHeaders('director'));
  expect(response.status).toBe(200);
  const room = (response.body.rooms as Array<{ id: string; stats: RoomStats }>).find((item) => item.id === roomId);
  if (!room) throw new Error('[test] salle absente de la liste');
  return room.stats;
};

const scan = async (token: string, scanType: 'start' | 'end') => {
  const teacherHeaders = await getAuthHeaders('teacher');
  return request().post('/api/v1/attendance/qr-scan').set(teacherHeaders).send({
    qr_token: token,
    scan_type: scanType,
    schedule_id: getSeedContext().scheduleId,
    date: TODAY,
  });
};

describe('rooms : suivi des scans du QR (base réelle)', () => {
  it('compte chaque scan reconnu (début + fin), pas les QR inconnus', async () => {
    const roomId = await roomIdOfSeedToken();
    const before = (await listedStats(roomId)).scansCount;

    expect((await scan(getSeedContext().validRoomToken, 'start')).status).toBe(200);
    expect((await scan(getSeedContext().validRoomToken, 'end')).status).toBe(200);
    expect((await scan('0'.repeat(64), 'start')).status).toBe(400);

    const stats = await listedStats(roomId);
    expect(stats.scansCount).toBe(before + 2);
    expect(stats.scansAlertThreshold).toBe(2500);
    expect(stats.scansAlert).toBe(false);
  });

  it('signale la régénération conseillée au seuil, puis remet le compteur à 0 après régénération', async () => {
    const roomId = await roomIdOfSeedToken();
    await queryTenant(`UPDATE ${tenantTable('rooms')} SET qr_scan_count = 2500 WHERE id = $1`, [roomId]);

    expect(await listedStats(roomId)).toMatchObject({ scansCount: 2500, scansAlert: true });

    const headers = await getAuthHeaders('director');
    const regenerated = await request().post(`/api/v1/rooms/${roomId}/regenerate-token`).set(headers);
    expect(regenerated.status).toBe(200);

    expect(await listedStats(roomId)).toMatchObject({ scansCount: 0, scansAlert: false });
  });

  it('2499 scans : pas d\'alerte', async () => {
    const roomId = await roomIdOfSeedToken();
    await queryTenant(`UPDATE ${tenantTable('rooms')} SET qr_scan_count = 2499 WHERE id = $1`, [roomId]);

    expect(await listedStats(roomId)).toMatchObject({ scansCount: 2499, scansAlert: false });
  });
});
