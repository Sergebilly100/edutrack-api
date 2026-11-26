/**
 * Audit n°2 (U0) - matrice route × garde × permission × tenant, générée depuis l'AST.
 *
 * Lecture seule : parcourt src/**\/*.ts avec l'API du compilateur TypeScript, ne démarre rien.
 * Usage : npx tsx scripts/audit/routes-matrix.mts [sortie.csv]
 *
 * Limites connues (à lire avant d'interpréter) :
 *  - une garde est « résolue » par son nom : on suit les `const`/`function` du dépôt et on cherche,
 *    transitivement (profondeur 6), les appels à verifyAccessToken / getBlockingTenantStatus / getRevokeAt ;
 *  - les hooks `app.addHook(...)` d'un fichier sont attribués à toutes ses routes (portée de plugin) ;
 *  - un handler qui délègue à une fonction nommée n'est analysé que sur son texte local.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT = process.env.AUDIT_API_ROOT ?? path.resolve(import.meta.dirname, '../..');
const SRC = path.join(ROOT, 'src');
const OUT = process.argv[2] ?? path.join(ROOT, '../archives/audit-prod/audit-2/01-routes-matrix-2.csv');
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const GUARD_KEYS = ['preValidation', 'onRequest', 'preHandler'] as const;

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [],
  );

const files = walk(SRC);
const sources = new Map<string, ts.SourceFile>();
for (const f of files) {
  sources.set(f, ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.ES2022, true));
}

// ---------- 1. Définitions nommées (gardes, constantes) ----------
const defs = new Map<string, string[]>(); // nom -> textes de définition (plusieurs fichiers possibles)
const constInit = new Map<string, Map<string, string>>(); // fichier -> nom -> texte initialiseur
const constNode = new Map<string, Map<string, ts.Expression>>(); // fichier -> nom -> noeud initialiseur
const addDef = (name: string, text: string): void => {
  const list = defs.get(name) ?? [];
  list.push(text);
  defs.set(name, list);
};
for (const [file, sf] of sources) {
  const local = new Map<string, string>();
  const localNodes = new Map<string, ts.Expression>();
  constInit.set(file, local);
  constNode.set(file, localNodes);
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const text = n.initializer.getText(sf);
      local.set(n.name.text, text);
      localNodes.set(n.name.text, n.initializer);
      addDef(n.name.text, text);
    } else if (ts.isFunctionDeclaration(n) && n.name) {
      addDef(n.name.text, n.getText(sf));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

const IDENT = /[A-Za-z_$][A-Za-z0-9_$]*/g;
// Seuls les noms ressemblant à une garde (ou une constante locale du fichier) sont suivis : évite
// les collisions de noms communs (`request`, `db`...) qui rendraient la clôture trop large.
const GUARD_NAME = /^(require|authenticate|check|attach|assert|guard|verify|resolve|get(Blocking|Revoke))/i;
const closureCache = new Map<string, string>();
/** Texte de toutes les définitions atteignables depuis `text` (profondeur bornée). */
const closure = (text: string, localNames: Set<string>, depth = 6): string => {
  const seen = new Set<string>();
  let out = text;
  let frontier = [text];
  for (let d = 0; d < depth; d += 1) {
    const next: string[] = [];
    for (const t of frontier) {
      for (const id of new Set(t.match(IDENT) ?? [])) {
        if (seen.has(id) || !defs.has(id) || !(GUARD_NAME.test(id) || localNames.has(id))) continue;
        seen.add(id);
        const cached = closureCache.get(id);
        for (const body of defs.get(id) ?? []) {
          out += `\n${body}`;
          next.push(body);
        }
        void cached;
      }
    }
    frontier = next;
    if (next.length === 0) break;
  }
  return out;
};

// ---------- 2. Routes ----------
type Row = Record<string, string>;
const rows: Row[] = [];
const stringValue = (n: ts.Node, sf: ts.SourceFile, file: string): string | null => {
  if (ts.isStringLiteralLike(n)) return n.text;
  if (ts.isTemplateExpression(n)) {
    let out = n.head.text;
    for (const span of n.templateSpans) {
      const init = constInit.get(file)?.get(span.expression.getText(sf));
      const resolved = init && /^['"`]/.test(init) ? init.slice(1, -1) : `\${${span.expression.getText(sf)}}`;
      out += resolved + span.literal.text;
    }
    return out;
  }
  if (ts.isIdentifier(n)) {
    const init = constInit.get(file)?.get(n.text);
    if (init && /^['"`]/.test(init)) return init.slice(1, -1);
  }
  return null;
};

const permsOf = (text: string): string => {
  const out = new Set<string>();
  for (const m of text.matchAll(/require(?:Any|All)?Permissions?\(([^)]*)\)/g)) {
    for (const s of m[1]!.matchAll(/'([a-z_]+(?:\.[a-z_]+)+)'/g)) out.add(s[1]!);
  }
  return [...out].sort().join(' ');
};

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

for (const [file, sf] of sources) {
  const rel = path.relative(ROOT, file);
  const hooks: string[] = [];
  const collectHooks = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'addHook') {
      const [name, fn] = n.arguments;
      if (name && ts.isStringLiteralLike(name)) {
        hooks.push(`${name.text}:${clean((fn?.getText(sf) ?? '').slice(0, 120))}`);
      }
    }
    ts.forEachChild(n, collectHooks);
  };
  collectHooks(sf);
  const hookText = hooks.join(' | ');

  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      let verb: string | null = null;
      let url: string | null = null;
      let opts: ts.ObjectLiteralExpression | null = null;
      let handlerNodes: ts.Node[] = [];

      if (METHODS.has(method) && n.arguments.length >= 2) {
        const u = stringValue(n.arguments[0]!, sf, file);
        if (u && (u.startsWith('/') || u.startsWith('${'))) {
          verb = method.toUpperCase();
          url = u;
          const second = n.arguments[1]!;
          if (ts.isObjectLiteralExpression(second)) opts = second;
          else if (ts.isIdentifier(second)) {
            const resolved = constNode.get(file)?.get(second.text);
            if (resolved && ts.isObjectLiteralExpression(resolved)) opts = resolved;
          }
          const optsGiven = ts.isObjectLiteralExpression(second) || (ts.isIdentifier(second) && opts !== null);
          handlerNodes = n.arguments.slice(optsGiven ? 2 : 1) as ts.Node[];
        }
      } else if (method === 'route' && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
        opts = n.arguments[0];
        for (const p of opts.properties) {
          if (!ts.isPropertyAssignment(p)) continue;
          const key = p.name.getText(sf);
          if (key === 'method') verb = clean(p.initializer.getText(sf)).replace(/['"[\]]/g, '').toUpperCase();
          if (key === 'url') url = stringValue(p.initializer, sf, file);
          if (key === 'handler') handlerNodes = [p.initializer];
        }
      }

      if (verb && url) {
        const guardTexts: string[] = [];
        const localNames = new Set(constInit.get(file)?.keys() ?? []);
        let rateLimit = 'non';
        let schema = 'non';
        if (opts) {
          for (const p of opts.properties) {
            if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
            const key = p.name.getText(sf);
            const value = ts.isPropertyAssignment(p) ? p.initializer.getText(sf) : key;
            if ((GUARD_KEYS as readonly string[]).includes(key)) guardTexts.push(`${key}=${clean(value)}`);
            if (key === 'config' && /rateLimit/.test(value)) rateLimit = 'config';
            if (key === 'schema') schema = 'schema-fastify';
          }
        }
        const guardRaw = guardTexts.join(' ; ');
        const guardClosure = closure(guardRaw, localNames) + (hooks.length ? `\n${hookText}` : '');
        const handlerText = handlerNodes.map((h) => h.getText(sf)).join('\n');
        const handlerClosure = closure(handlerText, localNames, 2);
        const authInGuard = /verifyAccessToken|authenticateRequest/.test(guardClosure);
        const authInHandler = !authInGuard && /verifyAccessToken|authenticateRequest|require[A-Z][A-Za-z]*\(\s*request/.test(handlerText);
        const signed = !authInGuard && !authInHandler && /verifyDownloadSignature|verifySignature/.test(handlerText);
        const authenticated = authInGuard || authInHandler;
        const scope = authInGuard ? guardClosure : `${guardClosure}\n${handlerClosure}`;
        const suspension = authenticated ? (/getBlockingTenantStatus/.test(scope) ? 'oui' : 'NON') : 'n/a';
        const revocation = authenticated ? (/getRevokeAt/.test(scope) ? 'oui' : 'NON') : 'n/a';
        if (/[Rr]ateLimit|loginIpCeiling/.test(guardClosure) && rateLimit === 'non') rateLimit = 'garde';
        const zod = /\.(safeParse|parse)\(/.test(handlerText) ? 'oui' : schema !== 'non' ? schema : 'non';

        let tenant = '?';
        if (/claims!?\??\.schemaName|auth!?\??\.schemaName|user!?\??\.schemaName/.test(handlerText)) tenant = 'jeton';
        else if (/request\.db|req\.db|attachTenantDb/.test(guardClosure + handlerText)) tenant = 'req.db';
        else if (/attachPublicDb|withPublicDb|public\./.test(handlerText + guardRaw)) tenant = 'public';
        else if (/resolveTenant|tenantHeader|tenant-header|x-tenant|subdomain|schemaFrom/i.test(handlerClosure)) tenant = 'en-tête/sous-domaine';
        else if (/withTenantSchema/.test(handlerText)) tenant = 'withTenantSchema(autre)';
        else if (!authenticated) tenant = 'aucun';

        const inHandler = new Set<string>();
        for (const m of handlerText.matchAll(/permissions\??\.has\(\s*'([^']+)'/g)) inHandler.add(`perm:${m[1]}`);
        for (const m of handlerText.matchAll(/claims!?\??\.role\s*[!=]==?\s*'([^']+)'/g)) inHandler.add(`role:${m[1]}`);
        for (const m of handlerText.matchAll(/checkStudentAccess|assertParentChild|ParentAccessError/g)) inHandler.add(m[0]);

        const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        rows.push({
          method: verb,
          url,
          garde: guardRaw.replace(/^(preHandler|onRequest|preValidation)=/, '') || (hooks.length ? '(hooks de fichier)' : 'AUCUNE'),
          permissions: permsOf(guardClosure),
          authentifie: authInGuard ? 'garde' : authInHandler ? 'handler' : signed ? 'URL signée' : 'NON',
          controle_suspension: suspension,
          controle_revocation_jeton: revocation,
          rate_limit: rateLimit,
          validation_zod: zod,
          tenant,
          controles_dans_handler: [...inHandler].join(' '),
          hooks_fichier: hooks.length ? 'oui' : '',
          source: `${rel}:${line + 1}`,
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

rows.sort((a, b) => (a.url! + a.method!).localeCompare(b.url! + b.method!));
const cols = Object.keys(rows[0]!);
const esc = (v: string): string => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, `${cols.join(',')}\n${rows.map((r) => cols.map((c) => esc(r[c] ?? '')).join(',')).join('\n')}\n`);

const count = (pred: (r: Row) => boolean): number => rows.filter(pred).length;
console.log(`routes: ${rows.length}`);
console.log(`sans authentification : ${count((r) => r.authentifie === 'NON')} ; auth dans le handler : ${count((r) => r.authentifie === 'handler')} ; URL signée : ${count((r) => r.authentifie === 'URL signée')}`);
console.log(`authentifiées sans contrôle de suspension : ${count((r) => r.controle_suspension === 'NON')}`);
console.log(`authentifiées sans contrôle de révocation : ${count((r) => r.controle_revocation_jeton === 'NON')}`);
console.log(`sans validation zod/schema : ${count((r) => r.validation_zod === 'non')}`);
console.log(`tenant non déterminé (?) : ${count((r) => r.tenant === '?')}`);
console.log(`→ ${path.relative(ROOT, OUT)}`);
