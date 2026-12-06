import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { createBranchFromHistory } from '../core/branches';
import { createScene } from '../core/services/narrative';
import { Workbench } from '../core/workbench';
import { openStore } from '../db/client';
import { change, entity, event, sceneText, thread, turn } from '../db/schema';
import { loadHavnen } from '../fixtures/havnen';
import { createApi } from '../server/api';
import { executeStoryCommand } from '../wayline/story';

const request = (id: string) => createHash('sha256').update(id).digest('hex');
const selected = (value: Record<string, unknown>) => value['context'] as { key: string; book: { name: string }; branch: { id: string; name: string } };
const call = (store: ReturnType<typeof openStore>, args: unknown) => executeStoryCommand(store, args, Date.now() + 10_000);

test('Wayline reads the selected book and an explicitly requested writing-desk excerpt', () => {
  const store = openStore(':memory:');
  try {
    assert.match(String(call(store, { action: 'context' })['error']), /Vælg en bog/);
    const books = loadHavnen(store);
    const bench = new Workbench(store);
    bench.setActive({ worldId: books.worldId, workId: books.firstWorkId });
    const target = selected(call(store, { action: 'context' }));
    assert.equal(target.book.name, 'Saltet');
    const outline = call(store, { action: 'structure', context: target.key, offset: 0 });
    const chapters = outline['items'] as { kind: string; id: string; chapterId?: string }[];
    const firstScene = chapters.find((item) => item.kind === 'scene')!;
    assert.equal(firstScene.chapterId, chapters[0]!.id);
    const next = call(store, { action: 'structure', context: target.key, offset: outline['nextOffset'] });
    assert.ok(Array.isArray(next['items']) && next['items'].length);
    const read = { action: 'desk', context: target.key, scene: firstScene.id, offset: 0 };
    const without = call(store, { ...read, includeProse: false });
    assert.ok(without['scene']);
    assert.equal(without['prose'], undefined);
    const withText = call(store, { ...read, includeProse: true });
    assert.match((withText['prose'] as { text: string }).text, /\S/);
    const active = bench.setActive({ worldId: books.worldId, workId: books.secondWorkId });
    bench.run({ actor: { kind: 'user' }, summary: 'Test scene for the other book' }, (session, ctx) => {
      const second = call(store, { action: 'structure', context: selected(call(store, { action: 'context' })).key, offset: 0 });
      const chapterId = (second['items'] as { id: string }[])[0]!.id;
      createScene(session, ctx, store, { chapterId, title: 'Fortrolig markør for andet bind' });
    });
    const other = selected(call(store, { action: 'context' }));
    assert.equal(active.workId, books.secondWorkId);
    assert.deepEqual(call(store, { action: 'desk', context: other.key, scene: firstScene.id, offset: 0, includeProse: true })['prose'], undefined);
    bench.setActive({ worldId: books.worldId, workId: books.firstWorkId });
    const search = call(store, { action: 'search', context: target.key, query: 'Fortrolig markør', kind: null, offset: 0 });
    assert.deepEqual(search['items'], []);
    assert.deepEqual(call(store, { action: 'search', context: target.key, query: '$%^', kind: 'person', offset: 0 })['items'], []);
  } finally { store.close(); }
});

test('each structural creation uses the same desktop history and has an atomic retry receipt', () => {
  const store = openStore(':memory:');
  try {
    const books = loadHavnen(store);
    new Workbench(store).setActive({ worldId: books.worldId, workId: books.firstWorkId });
    const target = selected(call(store, { action: 'context' }));
    const outline = call(store, { action: 'structure', context: target.key, offset: 0 });
    const chapter = (outline['items'] as { id: string; name: string }[])[0]!;
    const make = [
      { action: 'create_person', name: 'Ida Fyr', summary: 'Hun holder vagt.' },
      { action: 'create_thread', name: 'Det skjulte brev', summary: null },
      { action: 'create_event', name: 'Kisten ankommer', summary: null },
      { action: 'create_scene', name: 'Ved daggry', summary: null, chapter: chapter.name },
    ];
    const api = createApi(store);
    const initialTurns = store.db.select().from(turn).all().length;
    const initialProse = store.db.select().from(sceneText).all().length;
    const results = make.map((item, index) => {
      const cmd = { ...item, context: target.key, requestId: request(String(index)) };
      const saved = call(store, cmd);
      assert.equal(saved['status'], 'created', JSON.stringify(saved));
      const replay = call(store, cmd);
      assert.equal(replay['status'], 'already_created');
      assert.equal(replay['id'], saved['id']);
      assert.match(String(call(store, { ...cmd, summary: 'Ændret', name: 'Ændret' })['error']), /samme anmodning/);
      assert.match(String(call(store, { ...cmd, requestId: request(`repeat-${index}`) })['error']), /dublet/);
      return saved;
    });
    const character = api['entity.get']({ id: String(results[0]!['id']) });
    assert.equal(character.name, 'Ida Fyr');
    assert.equal(character.summary, 'Hun holder vagt.');
    assert.equal(character.legs.length, 1);
    const found = call(store, { action: 'search', context: target.key, query: 'Ida Fyr', kind: 'person', offset: 0 });
    assert.ok((found['items'] as { id: string }[]).some((item) => item.id === character.id));
    const savedThread = store.db.select().from(thread).where(eq(thread.id, String(results[1]!['id']))).get();
    assert.equal(savedThread?.workId, books.firstWorkId);
    assert.equal(savedThread?.scope, 'work');
    const savedEvent = store.db.select().from(event).where(eq(event.id, String(results[2]!['id']))).get();
    assert.equal(savedEvent?.earliest, null);
    assert.equal(savedEvent?.branchId, target.branch.id);
    assert.equal(store.db.select().from(sceneText).all().length, initialProse);
    assert.equal(store.db.select().from(turn).all().length, initialTurns + 4);
    assert.equal(api['history.list']({ limit: 4 }).filter((item) => item.summary?.startsWith('Wayline')).length, 4);
    assert.ok(api['history.undo']().turnId);
    const replay = call(store, { ...make[3], context: target.key, requestId: request('3') });
    assert.match(String(replay['error']), /ikke længere/);
    assert.equal(call(store, { action: 'desk', context: target.key, scene: results[3]!['id'], includeProse: false, offset: 0 })['scene'], undefined);
  } finally { store.close(); }
});

test('stale selection, expired requests and operations outside the allowlist leave the story alone', () => {
  const store = openStore(':memory:');
  try {
    const books = loadHavnen(store);
    const bench = new Workbench(store);
    bench.setActive({ worldId: books.worldId, workId: books.firstWorkId });
    const main = selected(call(store, { action: 'context' }));
    bench.setActive({ worldId: books.worldId, workId: books.secondWorkId });
    const active = selected(call(store, { action: 'context' }));
    const requestId = request('stale');
    assert.match(String(call(store, { action: 'create_person', name: 'Ida', summary: null, requestId, context: main.key })['error']), /skiftet/);
    const seq = Math.max(...store.db.select({ seq: change.seq }).from(change).where(eq(change.branchId, main.branch.id)).all().map(({ seq }) => seq));
    const alternative = createBranchFromHistory(store, { sourceBranchId: main.branch.id, sourceWorkId: books.secondWorkId,
      name: 'Alternativ', changeSeq: seq, actor: { kind: 'user' } });
    bench.setActive({ worldId: books.worldId, branchId: alternative.branchId });
    const onBranch = selected(call(store, { action: 'context' }));
    const mutation = { action: 'create_person', name: 'Ida', summary: null, requestId, context: onBranch.key };
    assert.match(String(call(store, { ...mutation, context: active.key })['error']), /skiftet/);
    assert.match(String(executeStoryCommand(store, mutation, Date.now() - 1)['error']), /udløb/);
    assert.match(String(call(store, { ...mutation, action: 'gem_scenetekst' })['error']), /ikke tilgængelig/);
    assert.match(String(call(store, { ...mutation, action: 'create_scene', chapter: 'Ukendt kapitel' })['error']), /entydigt kapitel/);
    assert.match(String(call(store, { ...mutation, markdown: 'Prosa' })['error']), /ikke tilgængelig/);
    assert.equal(store.db.select().from(entity).where(eq(entity.name, 'Ida')).get(), undefined);
  } finally { store.close(); }
});
