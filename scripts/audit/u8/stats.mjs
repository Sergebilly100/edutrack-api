import { readFileSync } from 'node:fs'
const html = readFileSync('dist/bundle-stats.html','utf8')
const line = html.split("\n").find((l)=>l.trim().startsWith("const data = {")); const m = line && [null, line.trim().replace(/^const data = /,"").replace(/;$/,"")];
let data
if (m) data = JSON.parse(m[1]); else { console.log('no match', html.slice(html.indexOf('const data'), html.indexOf('const data')+200)); process.exit(1) }
const { nodeParts, nodeMetas, tree } = data
// collect per-chunk (top-level children of tree) per module renderedLength, gzipLength
const out = []
const walk = (n, chunk, acc) => {
  if (n.children) for (const c of n.children) walk(c, chunk, acc)
  else if (n.uid) { const p = nodeParts[n.uid]; if (p) acc.push({ name: n.name, id: nodeMetas[p.metaUid]?.id, r: p.renderedLength, g: p.gzipLength, b: p.brotliLength }) }
}
const want = process.argv.slice(2)
for (const ch of tree.children) {
  if (!want.some((w) => ch.name.startsWith(w))) continue
  const acc = []; walk(ch, ch.name, acc)
  const byPkg = new Map()
  for (const a of acc) {
    const id = a.id ?? a.name
    const mm = id.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)
    const key = mm ? 'pkg:' + mm[1] : id.replace(/^.*\/(edutrack-web\/)?src\//, 'src/').split('/').slice(0, 3).join('/')
    const cur = byPkg.get(key) ?? { r: 0, g: 0 }
    cur.r += a.r; cur.g += a.g; byPkg.set(key, cur)
  }
  console.log('==', ch.name, 'modules', acc.length)
  for (const [k, v] of [...byPkg].sort((a, b) => b[1].r - a[1].r).slice(0, 14)) console.log(String(v.r).padStart(8), String(v.g).padStart(7), k)
}
