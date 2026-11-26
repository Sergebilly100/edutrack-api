// U9 : après un 403 posé par une garde async SANS `return reply`, quand un hook onSend différé existe
// (compression, etag...), la suite de la chaîne et le HANDLER s'exécutent-ils ? (extension de F2-U8-01)
import compress from '@fastify/compress';
import Fastify, { type FastifyReply } from 'fastify';

type Mode = 'setImmediate' | 'compress';
const run = async (label: string, mode: Mode, chain: 'guard' | 'guard+sync' | 'guard+io', guardReturnsReply: boolean) => {
  const app = Fastify({ logger: false });
  if (mode === 'setImmediate') app.addHook('onSend', async (_r, _p, payload) => { await new Promise((r) => setImmediate(r)); return payload; });
  else await app.register(compress, { threshold: 0 });
  let second = 0; let handler = 0;
  const guard = async (_req: unknown, reply: FastifyReply) => {
    const r = reply.code(403).send({ e: 'no' });
    if (guardReturnsReply) return r;
    return;
  };
  const sync = async () => { second += 1; };
  const io = async () => { second += 1; await new Promise((r) => setTimeout(r, 3)); };
  const pre = chain === 'guard' ? [guard] : chain === 'guard+sync' ? [guard, sync] : [guard, io];
  app.post('/x', { preHandler: pre }, async (_r, reply) => { handler += 1; return reply.send({ ok: true }); });
  const res = await app.inject({ method: 'POST', url: '/x', headers: { 'accept-encoding': 'gzip' } });
  await new Promise((r) => setTimeout(r, 100));
  console.log(JSON.stringify({ label, status: res.statusCode, nextHooksRan: second, handlerRan: handler }));
  await app.close();
};
for (const mode of ['setImmediate', 'compress'] as const) {
  for (const chain of ['guard', 'guard+sync', 'guard+io'] as const) {
    await run(`${mode} / ${chain} / sans return reply`, mode, chain, false);
  }
  await run(`${mode} / guard+sync / avec return reply`, mode, 'guard+sync', true);
}
