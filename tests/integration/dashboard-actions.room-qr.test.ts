/**
 * Alerte « QR de salle à régénérer » (nov. 2026) : une action prioritaire (et une notification dans la
 * cloche) par salle dont le QR a atteint le seuil de scans ; réservée à la direction ; elle disparaît
 * quand le QR est régénéré.
 */
import { describe, expect, it } from 'vitest';

import { getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

type ActionItem = { type: string; referenceId: string | null; priority: string; message: string | null };

const listItems = async (): Promise<ActionItem[]> => {
  const response = await request().get('/api/v1/dashboard/action-items?fresh=1').set(await getAuthHeaders('director'));
  expect(response.status).toBe(200);
  return (response.body.items as ActionItem[]).filter((item) => item.type === 'room_qr_regenerate');
};

describe('dashboard actions : QR de salle à régénérer (base réelle)', () => {
  it('apparaît au seuil, disparaît après régénération', async () => {
    const [room] = await queryTenant<{ id: string; name: string }>(
      `SELECT id, name FROM ${tenantTable('rooms')} WHERE qr_token = $1`,
      [getSeedContext().validRoomToken]
    );
    if (!room) throw new Error('[test] salle de test introuvable');

    // Sous le seuil : pas d'alerte.
    await queryTenant(`UPDATE ${tenantTable('rooms')} SET qr_scan_count = 2499 WHERE id = $1`, [room.id]);
    expect(await listItems()).toEqual([]);

    // Au seuil : une action pour cette salle, visible du directeur.
    await queryTenant(`UPDATE ${tenantTable('rooms')} SET qr_scan_count = 2500 WHERE id = $1`, [room.id]);
    const items = await listItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ referenceId: room.id, priority: 'medium' });
    expect(items[0]?.message).toContain(room.name);
    expect(items[0]?.message).toMatch(/2.500 fois/);

    // Régénération : le compteur repart à 0, l'alerte est clôturée.
    const regenerated = await request()
      .post(`/api/v1/rooms/${room.id}/regenerate-token`)
      .set(await getAuthHeaders('director'));
    expect(regenerated.status).toBe(200);
    expect(await listItems()).toEqual([]);
  });
});
