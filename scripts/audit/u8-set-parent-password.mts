// Audit U8 : donne un mot de passe connu au parent de charge (base isolée 55440 uniquement).
import argon2 from 'argon2';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: 'postgres://u8@127.0.0.1:55440/edutrack_u8', max: 1 });
const hash = await argon2.hash('PerfAudit2026!');
const first = (await pool.query(`SELECT parent_phone FROM school_perf.students ORDER BY matricule LIMIT 1`)).rows[0] as { parent_phone: string };
await pool.query(`UPDATE school_perf.parents SET password_hash = $1, must_change_password = false WHERE phone = $2`, [hash, first.parent_phone]);
console.log('parent', first.parent_phone);
await pool.end();
