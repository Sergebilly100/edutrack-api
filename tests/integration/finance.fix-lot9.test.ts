/**
 * Audit Fix-Lot 9, F-T2-07 : le numéro de reçu REC-AAAAMMJJ-NNNN était formaté par
 * LPAD(n, 4) : au-delà de 9 999 reçus dans la journée, PostgreSQL TRONQUE (10000 → « 1000 »),
 * d'où un numéro déjà émis et un paiement refusé par UNIQUE(receipt_number).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import { FinanceRepository } from '../../src/modules/finance/finance.repository.js';
import { TEST_SCHEMA_NAME, queryTenant, tenantTable } from './setup.js';

const today = async (): Promise<string> => {
  const [row] = await queryTenant<{ day: string }>(
    `SELECT to_char((NOW() AT TIME ZONE 'Africa/Abidjan')::date, 'YYYY-MM-DD') AS day`
  );
  return row!.day;
};

const withRepository = async <T>(run: (repository: FinanceRepository) => Promise<T>): Promise<T> => {
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    return await run(new FinanceRepository(drizzle(client) as never));
  } finally {
    await client.end();
  }
};

let previous: number | null = null;
let day = '';

const setCounter = async (value: number) => {
  day = await today();
  const [row] = await queryTenant<{ last_number: number }>(
    `SELECT last_number FROM ${tenantTable('payment_receipt_counters')} WHERE day = $1::date`,
    [day]
  );
  previous = row?.last_number ?? null;
  await queryTenant(
    `INSERT INTO ${tenantTable('payment_receipt_counters')} (day, last_number) VALUES ($1::date, $2)
     ON CONFLICT (day) DO UPDATE SET last_number = EXCLUDED.last_number`,
    [day, value]
  );
};

afterEach(async () => {
  if (!day) return;
  if (previous === null) {
    await queryTenant(`DELETE FROM ${tenantTable('payment_receipt_counters')} WHERE day = $1::date`, [day]);
  } else {
    await queryTenant(`UPDATE ${tenantTable('payment_receipt_counters')} SET last_number = $2 WHERE day = $1::date`, [day, previous]);
  }
});

describe('F-T2-07 : numéro de reçu au-delà de 9 999 par jour', () => {
  it('le 10 000e reçu du jour reçoit un numéro unique, non tronqué', async () => {
    await setCounter(9998);
    const numbers = await withRepository(async (repository) => [
      await repository.nextReceiptNumber(),
      await repository.nextReceiptNumber(),
      await repository.nextReceiptNumber(),
    ]);
    const compact = day.replaceAll('-', '');
    expect(numbers).toEqual([`REC-${compact}-9999`, `REC-${compact}-10000`, `REC-${compact}-10001`]);
    expect(new Set(numbers).size).toBe(3);
  });

  it('les premiers reçus du jour gardent 4 chiffres', async () => {
    await setCounter(0 + 1);
    const number = await withRepository((repository) => repository.nextReceiptNumber());
    expect(number).toMatch(/^REC-\d{8}-0002$/);
  });
});
