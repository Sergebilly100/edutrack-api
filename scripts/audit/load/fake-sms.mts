// Audit T8 : faux fournisseur SMS (format Infobip) pour les tirs de charge et de panne.
// - POST /sms/2/text/advanced : enregistre chaque message (destinataire + texte) ;
// - GET  /__mode?m=ok|500|429|timeout|slow-accept : change le comportement à chaud
//   (slow-accept : le message est délivré mais la réponse n'arrive jamais → risque de doublon) ;
// - GET  /__stats : total reçu, messages distincts, doublons (même destinataire et même texte).
import { createServer } from 'node:http';

const port = Number(process.env.FAKE_SMS_PORT ?? 7999);
let mode: 'ok' | '500' | '429' | 'timeout' | 'slow-accept' = 'ok';
let received = 0;
let refused = 0;
const seen = new Map<string, number>();

const readBody = (req: import('node:http').IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
  });

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/__mode') {
    mode = (url.searchParams.get('m') as typeof mode) ?? 'ok';
    res.end(JSON.stringify({ mode }));
    return;
  }
  if (url.pathname === '/__stats') {
    const duplicates = [...seen.values()].filter((count) => count > 1).length;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ mode, received, refused, distinct: seen.size, duplicates }));
    return;
  }
  if (url.pathname === '/__reset') {
    received = 0; refused = 0; seen.clear();
    res.end('{}');
    return;
  }
  const body = await readBody(req);
  if (mode === 'timeout') return; // ne répond jamais : le client doit abandonner seul
  if (mode === '500' || mode === '429') {
    refused += 1;
    res.statusCode = Number(mode);
    res.end(JSON.stringify({ requestError: { serviceException: { text: `simulated ${mode}` } } }));
    return;
  }
  received += 1;
  try {
    const payload = JSON.parse(body) as { messages?: Array<{ destinations?: Array<{ to: string }>; text?: string }> };
    for (const message of payload.messages ?? []) {
      for (const destination of message.destinations ?? []) {
        const key = `${destination.to}|${message.text ?? ''}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }
  } catch { /* corps non JSON : compté comme reçu */ }
  if (mode === 'slow-accept') return; // délivré, mais l'appelant ne le saura jamais
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ messages: [{ messageId: `fake-${received}`, status: { groupName: 'PENDING' } }] }));
}).listen(port, '127.0.0.1', () => console.log(`[fake-sms] écoute sur ${port}`));
