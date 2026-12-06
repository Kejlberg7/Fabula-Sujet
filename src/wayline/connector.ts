import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore } from '../db/client';
import { executeStoryCommand } from './story';
import { pollReply } from './protocol';

function configuration() {
  const origin = new URL(process.env['WAYLINE_FABULA_ORIGIN'] ?? '');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  if (!(origin.protocol === 'https:' || (loopback && origin.protocol === 'http:'))
      || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Invalid origin');
  }
  const secret = process.env['WAYLINE_FABULA_SECRET'];
  if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid secret');
  const database = process.env['FS_DATABASE_URL'];
  if (!database || !isAbsolute(database) || !statSync(database).isFile()) throw new Error('Invalid database path');
  return { endpoint: new URL('/api/fabula/bridge', origin).href, secret, database };
}

async function main() {
  let config: ReturnType<typeof configuration>;
  try {
    config = configuration();
  } catch {
    process.stderr.write('Angiv Waylines HTTPS-adresse, forbindelsens nøgle og den absolutte sti til den eksisterende Fabula-database.\n');
    process.exitCode = 1;
    return;
  }
  const { endpoint, secret, database } = config;
  const store = openStore(database);
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  let online = false;
  const post = (body: Record<string, unknown>, timeout: number) => fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, ...body }, (_, value: unknown) => typeof value === 'string' ? value.replaceAll('\0', '�') : value),
    redirect: 'error',
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]),
  });
  try {
    while (!stop.signal.aborted) {
      let wait = 2500;
      try {
        const response = await post({ action: 'poll' }, 6000);
        if (!response.ok) throw new Error('poll');
        const { job } = pollReply.parse(await response.json());
        if (!online) process.stdout.write('Fabula & Sujet er forbundet til Wayline.\n');
        online = true;
        if (job && !stop.signal.aborted) {
          const expiresAt = Date.parse(job.expiresAt);
          const output = executeStoryCommand(store, job.command, expiresAt);
          const result = Buffer.byteLength(JSON.stringify(output)) <= 20000
            ? output : { error: 'Svaret fra Fabula er for stort. Afgræns opslaget.' };
          const remaining = expiresAt - Date.now();
          if (remaining > 0) {
            const receipt = await post({ action: 'complete', id: job.id, lease: job.lease, result }, Math.min(remaining, 5000));
            if (!receipt.ok && receipt.status !== 409) throw new Error('complete');
            await receipt.body?.cancel();
          }
          wait = 50;
        }
      } catch {
        if (online && !stop.signal.aborted) process.stderr.write('Forbindelsen til Wayline blev afbrudt. Prøver igen.\n');
        online = false;
        wait = 5000;
      }
      await delay(wait, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  } finally {
    store.close();
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}

main().catch(() => {
  process.stderr.write('Fabula & Sujet kunne ikke starte forbindelsen. Tjek den lokale database.\n');
  process.exitCode = 1;
});
