// Audit T8 : reprise mi-année de N élèves (super-admin) dans une école de charge, à lancer
// pendant un tir de pointage pour mesurer l'interférence. Profil → aperçu → confirmation.
// Usage : source load-env.sh && SCHEMA=school_load_10 N=3000 npx tsx scripts/audit/load/import-students.mts
import 'dotenv/config';
import ExcelJS from 'exceljs';
import pg from 'pg';

const BASE = process.env.BASE ?? 'http://127.0.0.1:3998/api/v1';
const SCHEMA = process.env.SCHEMA ?? 'school_load_10';
const N = Number(process.env.N ?? 3000);
const { signAccessToken } = await import('../../../src/modules/auth/auth.service.js');

const pool = new pg.Pool({ connectionString: 'postgres://loadt8@127.0.0.1:5544/edutrack_load', max: 1 });
const tenantId = (await pool.query<{ id: string }>('SELECT id::text FROM public.tenants WHERE schema_name = $1', [SCHEMA])).rows[0]!.id;
const yearId = (await pool.query<{ id: string }>(`SELECT id::text FROM "${SCHEMA}".school_years WHERE status = 'active'`)).rows[0]!.id;
const admin = await pool.query<{ id: string }>(`SELECT id::text FROM "${SCHEMA}".users WHERE role = 'director' LIMIT 1`);
const token = await signAccessToken({ sub: admin.rows[0]!.id, role: 'super_admin', schemaName: SCHEMA, tenantId } as never);
const headers = { authorization: `Bearer ${token}`, 'x-forwarded-for': '10.250.0.1' };
const base = `${BASE}/admin/schools/${tenantId}/midyear-import/students`;

const columns = ['Code école', 'Famille', 'Prénom usuel', 'Cycle', 'Groupe'];
const book = new ExcelJS.Workbook();
const sheet = book.addWorksheet('Élèves');
sheet.addRow(columns);
const run = Date.now().toString(36);
for (let index = 0; index < N; index += 1) {
  sheet.addRow([`IMP-${run}-${index}`, `Famille${index % 997}`, `Prénom${index}`, 'Niveau charge', `Classe import ${Math.floor(index / 40) + 1}`]);
}
const file = Buffer.from(await book.xlsx.writeBuffer());
const form = () => { const data = new FormData(); data.append('file', new Blob([file]), 'ecole.xlsx'); return data; };
const timed = async (label: string, run: () => Promise<Response>) => {
  const t0 = performance.now();
  const response = await run();
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  console.log(`${label}: ${response.status} en ${Math.round(performance.now() - t0)} ms`);
  return body;
};

await timed('profil', () => fetch(`${base}/profile`, {
  method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
  body: JSON.stringify({ fields: columns.map((sourceColumnLabel, index) => ({
    sourceColumnLabel, targetField: ['matricule', 'nom', 'prenom', 'niveau', 'classe'][index], translations: [],
  })) }),
}));
const preview = await timed('aperçu', () => fetch(`${base}/preview?school_year_id=${yearId}`, { method: 'POST', headers, body: form() }));
const confirm = await timed('confirmation', () => fetch(`${base}/confirm?school_year_id=${yearId}&preview_token=${String(preview.previewToken)}`, { method: 'POST', headers, body: form() }));
console.log(JSON.stringify({ fileKb: Math.round(file.length / 1024), impact: preview.impact, errors: (confirm.errors as unknown[] | undefined)?.length, firstErrors: (confirm.errors as unknown[] | undefined)?.slice(0, 2), created: confirm.createdCount }));
await pool.end();
process.exit(0);
