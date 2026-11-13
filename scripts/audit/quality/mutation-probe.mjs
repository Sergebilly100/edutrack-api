#!/usr/bin/env node
// Audit T12 : test de mutation ciblé, sans dépendance (équivalent réduit de Stryker).
// Applique une à une des mutations simples au fichier cible (comparaisons, opérateurs
// logiques et arithmétiques, booléens, bornes), relance les tests unitaires indiqués et
// compte les mutants « tués » (un test échoue) ou « survivants » (tous les tests passent :
// la règle n'est pas réellement vérifiée). Le fichier est TOUJOURS restauré.
// Usage : node scripts/audit/quality/mutation-probe.mjs <fichier source> <lignes début-fin|all> <test>...
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const [file, range, ...tests] = process.argv.slice(2);
if (!file || !range || tests.length === 0) {
  console.error('usage : mutation-probe.mjs <fichier> <début-fin|all> <test>...');
  process.exit(1);
}
const original = readFileSync(file, 'utf8');
const backup = `${file}.mutation-backup`;
copyFileSync(file, backup);
const restore = () => { writeFileSync(file, original); rmSync(backup, { force: true }); };
process.on('SIGINT', () => { restore(); process.exit(130); });

const [from, to] = range === 'all' ? [1, Infinity] : range.split('-').map(Number);
const MUTATIONS = [
  [/ <= /g, ' < '], [/ >= /g, ' > '], [/ < /g, ' <= '], [/ > /g, ' >= '],
  [/ === /g, ' !== '], [/ !== /g, ' === '], [/ && /g, ' || '], [/ \|\| /g, ' && '],
  [/ \+ /g, ' - '], [/ - /g, ' + '], [/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true'],
  [/Math\.max\(/g, 'Math.min('], [/Math\.min\(/g, 'Math.max('], [/Math\.floor\(/g, 'Math.ceil('],
  [/Math\.round\(/g, 'Math.floor('], [/ \?\? 0\b/g, ' ?? 1'],
];

const lines = original.split('\n');
const mutants = [];
lines.forEach((line, index) => {
  const n = index + 1;
  const code = line.trim();
  if (n < from || n > to || code.startsWith('//') || code.startsWith('*') || code.startsWith('import ') || code.startsWith('type ')) return;
  for (const [pattern, replacement] of MUTATIONS) {
    for (const match of line.matchAll(pattern)) {
      const mutated = line.slice(0, match.index) + match[0].replace(pattern, replacement) + line.slice(match.index + match[0].length);
      mutants.push({ line: n, before: code, after: mutated.trim(), source: [...lines.slice(0, index), mutated, ...lines.slice(index + 1)].join('\n') });
    }
  }
});

const run = () => {
  try {
    execFileSync('npx', ['vitest', 'run', '--project=unit', ...tests], { stdio: 'pipe', timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
};

try {
  if (!run()) throw new Error('Les tests échouent déjà sans mutation : mesure impossible.');
  const survivors = [];
  let killed = 0;
  for (const mutant of mutants) {
    writeFileSync(file, mutant.source);
    if (run()) survivors.push(mutant); else killed += 1;
  }
  const score = mutants.length ? Math.round((100 * killed) / mutants.length) : 0;
  console.log(`${file} (lignes ${range}) : ${mutants.length} mutants, ${killed} tués, ${survivors.length} survivants → score ${score} %`);
  for (const s of survivors) console.log(`  survivant l.${s.line} : ${s.before}  →  ${s.after}`);
} finally {
  restore();
}
