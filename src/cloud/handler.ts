import { z } from 'zod';
import { readAttachment } from '../core/attachments';
import { Workbench } from '../core/workbench';
import { createApi } from '../server/api';
import { attachmentResponse, streamBytes } from '../server/file-response';
import { commandSchema } from '../wayline/protocol';
import { executeStoryCommand } from '../wayline/story';
import { equals, sessionCookie, signedIn } from './auth';
import { type CloudStorage, MissingWorkspace, WorkspaceLimit, type ArchiveAccess } from './storage';

const requestLimit = 4_000_000;
const storyLimit = 20_000;
const storyRequest = z.strictObject({
  version: z.literal(1),
  command: commandSchema,
  expiresAt: z.number().int().positive(),
});

const archiveRead = new Set(['continuity.get', 'source.shelf', 'source.check', 'export.backup', 'review.run']);
const archiveWrite = new Set(['source.attach', 'source.detach']);
const unavailable = new Set(['source.attachPath', 'backup.inspect', 'backup.restore']);
const readOnly = new Set([
  'context.get', 'list.entities', 'list.events', 'list.facts', 'list.laws', 'reference.list', 'reference.backlinks',
  'continuity.get', 'list.chapters', 'entity.get', 'event.get', 'timeline.get', 'reader.knows', 'knows.get', 'search',
  'history.list', 'branch.workspace', 'branch.compare', 'row.delete.preview', 'source.shelf', 'source.check',
  'export.reading', 'export.backup', 'desk.get', 'suggestion.list', 'review.scope', 'review.runs', 'review.gaps',
  'scene.list', 'band.get', 'knows.track', 'review.list', 'review.rules', 'series.overview', 'twist.list', 'twist.compare',
  'changes.list',
]);

type Configuration = { origin: URL; ownerKey: string; waylineKey?: string };

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const privateHeaders = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};

function json(data: unknown, status = 200) {
  const serialized = JSON.stringify(data);
  const bytes = new TextEncoder().encode(serialized);
  const body = bytes.byteLength > requestLimit ? streamBytes(bytes) : bytes;
  return new Response(body, { status, headers: { ...privateHeaders, 'content-type': 'application/json; charset=utf-8' } });
}

async function requestText(request: Request, type: string, limit: number) {
  if (request.headers.get('content-type')?.split(';')[0]?.trim() !== type) {
    throw new RequestError(415, 'Anmodningen har et ukendt format.');
  }
  if (Number(request.headers.get('content-length')) > limit) throw new RequestError(413, 'Anmodningen er for stor.');
  const stream = request.body?.getReader();
  if (!stream) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await stream.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await stream.cancel();
      throw new RequestError(413, 'Anmodningen er for stor.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function requestJson(request: Request, limit: number) {
  const text = await requestText(request, 'application/json', limit);
  try { return text ? JSON.parse(text) as unknown : undefined; }
  catch { throw new RequestError(400, 'Anmodningen kunne ikke læses.'); }
}

function loginPage(failed = false) {
  const message = failed ? '<p role="alert">Adgangsnøglen blev afvist.</p>' : '';
  return new Response(`<!doctype html><html lang="da"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Log ind · Fabula &amp; Sujet</title><style>
body{font:1rem/1.5 system-ui;background:#f9f6ef;color:#25251e;margin:0;padding:12vh 1.5rem}
main{width:min(100%,25rem);margin:auto}h1{font:2rem Georgia,serif}label,input,button{box-sizing:border-box;display:block;width:100%}
input,button{font:inherit;margin:.5rem 0 1rem;padding:.7rem;border:1px solid #6c6d5f;border-radius:.35rem}
button{color:white;background:#2c4b38}input:focus-visible,button:focus-visible{outline:2px solid #2c4b38;outline-offset:3px}
</style><main><h1>Fabula &amp; Sujet</h1>${message}
<form method="post" action="/login"><label for="key">Adgangsnøgle</label>
<input id="key" name="key" type="password" maxlength="64" autocomplete="current-password" required>
<button type="submit">Log ind</button></form></main></html>`, {
    status: failed ? 401 : 200,
    headers: {
      ...privateHeaders,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    },
  });
}

function pathFor(url: URL) {
  // Static Vercel rewrites provide the explicit operation, while the
  // standalone handler also accepts the original URL during fixture tests.
  if (url.pathname === '/login') return { route: 'login.v1', attachment: null };
  if (url.pathname.startsWith('/api/fil/')) return { route: 'fil.v1', attachment: url.pathname.slice('/api/fil/'.length) };
  if (url.pathname === '/api/cloud') return { route: url.searchParams.get('operation'), attachment: url.searchParams.get('id') };
  if (url.pathname.startsWith('/api/')) return { route: url.pathname.slice('/api/'.length), attachment: null };
  return { route: null, attachment: null };
}

export function cloudHandler(config: Configuration, storage: CloudStorage) {
  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const { route, attachment } = pathFor(url);
      if (url.origin !== config.origin.origin) throw new RequestError(404, 'Denne adresse er ikke sat op til Fabula.');
      if (route === 'release-revision' && request.method === 'GET') {
        const sha = process.env.VERCEL_GIT_COMMIT_SHA ?? '';
        return json({ revision: /^[a-f0-9]{40}$/.test(sha) ? sha : null, environment: process.env.VERCEL_ENV ?? null });
      }
      if (route === 'wayline') {
        if (request.method !== 'POST') throw new RequestError(405, 'Send en anmodning til Fabula.');
        if (!config.waylineKey || !equals(request.headers.get('authorization') ?? '', `Bearer ${config.waylineKey}`)) {
          throw new RequestError(401, 'Wayline har ikke adgang til Fabula.');
        }
        const parsed = storyRequest.safeParse(await requestJson(request, 5_000));
        const now = Date.now();
        if (!parsed.success || parsed.data.expiresAt <= now || parsed.data.expiresAt > now + 30_000) {
          throw new RequestError(400, 'Fabula-anmodningen er ugyldig eller udløbet.');
        }
        const { command, expiresAt } = parsed.data;
        const run = (store: Parameters<typeof executeStoryCommand>[0]) => executeStoryCommand(store, command, expiresAt);
        const output = 'requestId' in command ? await storage.write('none', run) : await storage.read(false, run);
        const result = Buffer.byteLength(JSON.stringify(output)) <= storyLimit ? output : { error: 'Svaret fra Fabula er for stort. Afgræns opslaget.' };
        return json({ version: 1, result });
      }
      if (route === 'login.v1') {
        if (request.method === 'GET') return loginPage();
        if (request.method !== 'POST') throw new RequestError(405, 'Brug loginsiden til at åbne Fabula.');
        requireOrigin(request, config.origin);
        const fields = new URLSearchParams(await requestText(request, 'application/x-www-form-urlencoded', 1024));
        if (!equals(fields.get('key') ?? '', config.ownerKey)) return loginPage(true);
        return new Response(null, { status: 303, headers: { ...privateHeaders, location: '/', 'set-cookie': sessionCookie(config.origin, config.ownerKey) } });
      }
      if (!signedIn(request, config.origin, config.ownerKey)) return json({ error: 'Log ind for at åbne Fabula.', login: true }, 401);
      if (route === 'fil.v1' && request.method === 'GET') {
        if (!attachment || !/^[a-zA-Z0-9_-]{1,120}$/u.test(attachment)) throw new RequestError(404, 'Filen findes ikke.');
        const file = await storage.read(true, (store) => {
          try { return readAttachment(store, new Workbench(store).context(), attachment); }
          catch { throw new RequestError(404, 'Filen findes ikke på dette arbejdssted.'); }
        });
        return attachmentResponse(file, file.bytes.byteLength > requestLimit);
      }
      if (request.method !== 'POST') throw new RequestError(405, 'Brug Fabulas skrivebord til denne handling.');
      requireOrigin(request, config.origin);
      if (!route || unavailable.has(route)) throw new RequestError(404, 'Denne handling findes i den lokale Fabula-installation. Brug cloud-backupværktøjet til import.');
      if (route === 'pulse') return json({ data: await storage.pulse() });
      const data = await requestJson(request, requestLimit);
      const archive: ArchiveAccess = archiveWrite.has(route) ? 'write' : archiveRead.has(route) ? 'read' : 'none';
      const run = (store: Parameters<typeof createApi>[0]) => {
        const api = createApi(store) as Record<string, (input: unknown) => unknown>;
        if (!Object.hasOwn(api, route)) throw new RequestError(404, 'Handlingen findes ikke i Fabula.');
        try { return api[route]!(data) ?? null; }
        catch (error) {
          const message = error instanceof Error && error.name === 'Error' ? error.message : 'Fabula kunne ikke fuldføre handlingen.';
          throw new RequestError(400, message);
        }
      };
      const result = readOnly.has(route) ? await storage.read(archive !== 'none', run) : await storage.write(archive, run);
      return json({ data: result });
    } catch (error) {
      if (error instanceof RequestError) return json({ error: error.message }, error.status);
      if (error instanceof MissingWorkspace) return json({ error: 'Fabulas arbejdssted er endnu ikke importeret.' }, 503);
      if (error instanceof WorkspaceLimit) return json({ error: error.message }, 413);
      console.error('Fabula cloud request failed:', error instanceof Error ? error.name : 'UnknownError');
      return json({ error: 'Fabula kunne ikke bekræfte resultatet. Tjek historikken, før du prøver igen.' }, 503);
    }
  };
}

function requireOrigin(request: Request, origin: URL) {
  if (request.headers.get('origin') !== origin.origin) throw new RequestError(403, 'Anmodningen skal komme fra Fabulas eget skrivebord.');
}
