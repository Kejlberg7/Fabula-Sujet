import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CloudStorage, connectDatabase } from '../cloud/storage';
import { extractBundle, inspectState, packLocal, readBundle, writeBundle } from '../cloud/transfer';
import { cloudHandler } from '../cloud/handler';
import { sessionCookie } from '../cloud/auth';
import { Workbench } from '../core/workbench';
import { openStore } from '../db/client';
import { source } from '../db/schema';
import { attachSampleFiles, loadHavnen } from '../fixtures';

function fixture(directory: string) {
  const name = join(directory, 'fabula.db');
  const store = openStore(name);
  try {
    const books = loadHavnen(store);
    const context = new Workbench(store).setActive({ worldId: books.worldId, workId: books.firstWorkId });
    assert.equal(attachSampleFiles(store, context), 2);
    const file = store.db.select().from(source).all().find((item) => item.filePath)!;
    return { name, context, books, file };
  } finally { store.close(); }
}

test('migration bundles capture SQLite and archive bytes, with permissions and restore into a fresh copy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fabula-transfer-test-'));
  try {
    const input = fixture(directory);
    const original = readFileSync(input.name);
    const state = await packLocal(input.name);
    const bundle = join(directory, 'backup.zip');
    writeBundle(bundle, state);
    assert.deepEqual(readFileSync(input.name), original);
    assert.equal(statSync(bundle).mode & 0o777, 0o600);
    const checked = readBundle(bundle);
    assert.deepEqual(inspectState(checked), inspectState(state));
    assert.deepEqual(checked.archive, state.archive);
    assert.ok(checked.pulse.branchId);
    assert.equal(inspectState(checked).attachments, 2);
    const output = join(directory, 'new-copy');
    assert.deepEqual(extractBundle(bundle, output), inspectState(state));
    const restored = openStore(join(output, 'fabula.db'));
    try { assert.deepEqual(new Workbench(restored).context(), input.context); }
    finally { restored.close(); }
    assert.throws(() => extractBundle(bundle, output), /findes endnu/);
    assert.throws(() => writeBundle(bundle, state), /EEXIST/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

const testDatabase = process.env['FABULA_TEST_POSTGRES_URL'];
test('hosted path serializes edits, preserves history across new instances, and authenticates all story access', {
  skip: !testDatabase, timeout: 30_000,
}, async () => {
  const destination = new URL(testDatabase!);
  assert.equal(destination.hostname, '127.0.0.1');
  assert.match(destination.pathname, /^\/fabula_test(?:_\w+)?$/u);
  const directory = mkdtempSync(join(tmpdir(), 'fabula-cloud-suite-'));
  const sql = connectDatabase(testDatabase!);
  let replacement: typeof sql | undefined;
  try {
    const storage = new CloudStorage(sql);
    const input = fixture(directory);
    const state = await packLocal(input.name);
    await sql.unsafe(readFileSync(new URL('../../cloud/schema.sql', import.meta.url), 'utf8'));
    await storage.importEmpty(state);
    await assert.rejects(storage.importEmpty(state), /allerede et arbejdssted/);
    assert.deepEqual((await storage.exportState()).data, state.data);

    const origin = new URL('https://fabula.test');
    const config = { origin, ownerKey: 'ad'.repeat(32), waylineKey: 'ab'.repeat(32) };
    const handler = cloudHandler(config, storage);
    const owner = sessionCookie(origin, config.ownerKey).split(';')[0]!;
    const bearer = `Bearer ${config.waylineKey}`;
    function request(path: string, method: 'GET' | 'POST', payload: unknown, headers: Record<string, string> = {}) {
      return new Request(new URL(path, origin), {
        method, headers: { origin: origin.origin, 'content-type': 'application/json', ...headers },
        body: method === 'POST' ? JSON.stringify(payload ?? null) : undefined,
      });
    }
    function story(command: unknown, target = handler, expiresAt = Date.now() + 15000) {
      return target(request('/api/wayline', 'POST', { version: 1, command, expiresAt }, { authorization: bearer }));
    }
    function desktop(route: string, body?: unknown, target = handler) {
      return target(request(`/api/${route}`, 'POST', body, { cookie: owner }));
    }
    const result = async (response: Promise<Response>) => {
      const actual = await response;
      assert.equal(actual.status, 200);
      return (await actual.json() as { result: Record<string, unknown> }).result;
    };
    assert.equal((await handler(request('/api/context.get', 'POST', null))).status, 401);
    assert.equal((await handler(request('/api/wayline', 'POST', {}, { cookie: owner }))).status, 401);
    assert.equal((await handler(request('/api/context.get', 'POST', {}, { authorization: bearer }))).status, 401);
    assert.equal((await handler(request(`/api/fil/${input.file.id}`, 'GET', null))).status, 401);
    assert.equal((await handler(request('/api/context.set', 'POST', null, { cookie: owner, origin: 'https://other.test' }))).status, 403);
    assert.equal((await desktop('source.attachPath', { path: '/private/path' })).status, 404);
    assert.equal((await desktop('backup.restore', {})).status, 404);
    const login = await handler(new Request(new URL('/login', origin), { method: 'POST',
      headers: { origin: origin.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ key: config.ownerKey }) }));
    assert.equal(login.status, 303);
    assert.match(login.headers.get('set-cookie')!, /^__Host-fabula_owner=.+; Secure$/u);
    const expired = sessionCookie(origin, config.ownerKey, Date.now() - 13 * 60 * 60 * 1000).split(';')[0]!;
    assert.equal((await handler(request('/api/context.get', 'POST', null, { cookie: expired }))).status, 401);

    const context = (await result(story({ action: 'context' })))['context'] as { key: string };
    assert.equal((await story({ action: 'gem_scenetekst', context: context.key })).status, 400);
    assert.equal((await story({ action: 'context' }, handler, Date.now() - 1)).status, 400);
    const mutation = (name: string) => ({ action: 'create_person', name, context: context.key, summary: null,
      requestId: createHash('sha256').update(name).digest('hex') });
    const [first, repeated, second] = await Promise.all([
      result(story(mutation('Runa Havlys'))), result(story(mutation('Runa Havlys'))), result(story(mutation('Mira Sø'))),
    ]);
    assert.deepEqual([first['status'], repeated['status']].sort(), ['already_created', 'created']);
    assert.equal(first['id'], repeated['id']);
    assert.equal(second['status'], 'created');
    const saved = await storage.exportState();
    assert.equal(inspectState(saved)['turn'], Number(inspectState(state)['turn']) + 2);
    assert.equal(inspectState(saved)['scene_text'], inspectState(state)['scene_text']);

    await sql.end();
    replacement = connectDatabase(testDatabase!);
    const restartedStorage = new CloudStorage(replacement);
    const restarted = cloudHandler(config, restartedStorage);
    const row = await (await desktop('entity.get', { id: first['id'] }, restarted)).json() as { data: { name: string } };
    assert.equal(row.data.name, 'Runa Havlys');
    const receipt = await result(story(mutation('Runa Havlys'), restarted));
    assert.equal(receipt['status'], 'already_created');
    const attachment = await restarted(request(`/api/fil/${input.file.id}`, 'GET', null, { cookie: owner }));
    assert.equal(attachment.status, 200);
    assert.equal(attachment.headers.get('cache-control'), 'private, no-store');
    assert.equal(createHash('sha256').update(Buffer.from(await attachment.arrayBuffer())).digest('hex'), input.file.checksum);
    assert.equal((await restarted(request('/api/source.attach', 'POST',
      { sourceId: input.file.id, name: 'ny.txt', base64: Buffer.from('Ny prøvefil').toString('base64') }, { cookie: owner }))).status, 200);
    const newFile = await restarted(request(`/api/fil/${input.file.id}`, 'GET', null, { cookie: owner }));
    assert.equal(await newFile.text(), 'Ny prøvefil');
    assert.equal((await desktop('history.undo', null, restarted)).status, 200);
    const oldFile = await restarted(request(`/api/fil/${input.file.id}`, 'GET', null, { cookie: owner }));
    assert.equal(createHash('sha256').update(Buffer.from(await oldFile.arrayBuffer())).digest('hex'), input.file.checksum);
    assert.equal((await restarted(request('/api/context.set', 'POST', { workId: input.books.secondWorkId, worldId: input.books.worldId },
      { cookie: owner }))).status, 200);
    const stale = await result(story(mutation('Stale title'), restarted));
    assert.match(String(stale['error']), /skiftet/);
  } finally {
    await (replacement ?? sql).end();
    rmSync(directory, { recursive: true, force: true });
  }
});
