// Audit T10 : fonctions longues et complexité cyclomatique (approximation : 1 + branches).
// Usage : node scripts/audit/quality/functions-report.mjs [seuilLignes=80] [seuilComplexité=15]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const [maxLines = 80, maxComplexity = 15] = process.argv.slice(2).map(Number);
const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) { if (!/migrations|demo/.test(entry)) walk(full); }
    else if (full.endsWith('.ts') && !/seed|diagnose/.test(entry)) files.push(full);
  }
};
walk('src');
const BRANCHES = new Set([ts.SyntaxKind.IfStatement, ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.ForInStatement, ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement, ts.SyntaxKind.CatchClause]);
const rows = [];
for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = (node, owner) => {
    const isFn = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
    if (isFn && node.body) {
      const start = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const end = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      let complexity = 1;
      const count = (n) => {
        if (n !== node && (ts.isFunctionLike(n))) return; // fonctions imbriquées comptées à part
        if (BRANCHES.has(n.kind)) complexity += 1;
        if (ts.isBinaryExpression(n) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind)) complexity += 1;
        ts.forEachChild(n, count);
      };
      ts.forEachChild(node.body, count);
      const name = node.name?.getText(source) ?? owner ?? '(anonyme)';
      rows.push({ file, name, start, lines: end - start + 1, complexity });
    }
    let nextOwner = owner;
    if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) nextOwner = node.name.getText(source);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) nextOwner = `${node.expression.name.getText(source)} ${node.arguments[0].text}`;
    ts.forEachChild(node, (child) => visit(child, nextOwner));
  };
  visit(source, undefined);
}
const long = rows.filter((row) => row.lines > maxLines);
const complex = rows.filter((row) => row.complexity > maxComplexity);
console.log(JSON.stringify({ fonctions: rows.length, plusDe: { lignes: maxLines, nombre: long.length }, complexiteSup: { seuil: maxComplexity, nombre: complex.length } }));
const top = [...rows].sort((a, b) => b.complexity - a.complexity).slice(0, 15);
for (const row of top) console.log(`${String(row.complexity).padStart(4)} complexité  ${String(row.lines).padStart(4)} l.  ${row.file}:${row.start}  ${row.name.slice(0, 60)}`);
