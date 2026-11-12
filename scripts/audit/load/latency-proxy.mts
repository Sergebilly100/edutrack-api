// Audit T8 : proxy TCP qui ajoute une latence à chaque paquet vers PostgreSQL (127.0.0.1:5545 -> 5544).
// Usage : DELAY_MS=20 npx tsx scripts/audit/load/latency-proxy.mts
import net from 'node:net';

const delay = Number(process.env.DELAY_MS ?? 20);
net.createServer((client) => {
  const server = net.connect(5544, '127.0.0.1');
  const relay = (from: net.Socket, to: net.Socket) => from.on('data', (chunk) => setTimeout(() => to.write(chunk), delay));
  relay(client, server); relay(server, client);
  const close = () => { client.destroy(); server.destroy(); };
  client.on('error', close); server.on('error', close); client.on('close', close); server.on('close', close);
}).listen(5545, '127.0.0.1', () => console.log(`[latency-proxy] 5545 -> 5544, +${delay} ms par sens`));
