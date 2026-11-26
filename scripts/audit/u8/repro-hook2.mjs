import { createRequire } from 'node:module'
const require = createRequire('/Users/sergeKOUAME/DEV/EDUTRACK_CI/edutrack-api/package.json')
const Fastify = require('fastify')
async function run(label, { onSend, guard }) {
  let acquired = 0, released = 0
  const app = Fastify()
  if (onSend) app.addHook('onSend', onSend)
  app.addHook('onResponse', async (req) => { if (req.rel) { req.rel(); req.rel = null; released++ } })
  const attach = async (req) => { await new Promise((r) => setTimeout(r, 3)); acquired++; req.rel = () => {} }
  app.get('/x', { preHandler: [guard, attach] }, async () => ({ ok: true }))
  for (let i = 0; i < 20; i++) await app.inject('/x')
  await new Promise((r) => setTimeout(r, 50))
  console.log(`${label}: acquis=${acquired} liberes=${released} fuite=${acquired - released}`)
  await app.close()
}
const guardVoid = async (_req, reply) => { reply.code(403).send({ e: 1 }) }
const guardRet = async (_req, reply) => reply.code(403).send({ e: 1 })
const guardSentCheck = async (_req, reply) => { reply.code(403).send({ e: 1 }); }
const micro = async (_r, _p, payload) => payload
const defer = async (_r, _p, payload) => { await new Promise((r) => setImmediate(r)); return payload }
await run('onSend microtask, guard sans return', { onSend: micro, guard: guardVoid })
await run('onSend microtask, guard avec return reply', { onSend: micro, guard: guardRet })
await run('onSend differé, guard sans return', { onSend: defer, guard: guardVoid })
await run('onSend differé, guard avec return reply', { onSend: defer, guard: guardRet })
