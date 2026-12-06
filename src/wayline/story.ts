import { and, eq, getTableName } from 'drizzle-orm';
import type { Store } from '../db/client';
import type { Session } from '../core/changelog';
import { type Context, Workbench } from '../core/workbench';
import { createEntity } from '../core/services/entities';
import { createEvent } from '../core/services/events';
import { createScene, createThread } from '../core/services/narrative';
import { rootRealmOf } from '../core/services/world';
import { sceneDesk } from '../core/queries/desk';
import { readingOrder } from '../core/queries/order';
import { referenceByCode } from '../core/queries/references';
import { chapter, change, branch, entity, event, realm, scene, thread, turn, work } from '../db/schema';
import { commandSchema, type Command } from './protocol';

type Selected = Context & { workId: string };
type Creation = Extract<Command, { requestId: string }>;
type StoryItem = { kind: 'person' | 'thread' | 'scene' | 'event'; id: string; name: string; summary: string | null; description?: string | null };
const kinds = { create_person: 'Person', create_thread: 'Plottråd', create_scene: 'Scene', create_event: 'Event' };
const pageSize = 10;

class StoryError extends Error {}

const fold = (text: string) => text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('da-DK');
// Keep cuts between complete UTF-16 characters so the relay can store JSON.
function textBoundary(text: string, offset: number) {
  const previous = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? offset + 1 : offset;
}

const short = (text: string | null, length = 400) =>
  text != null && text.length > length ? `${text.slice(0, textBoundary(text, length))}…` : text;

function page<T>(items: T[], offset: number) {
  return { items: items.slice(offset, offset + pageSize), nextOffset: items.length > offset + pageSize ? offset + pageSize : null };
}

function chaptersIn(store: Store, ctx: Selected) {
  return store.db.select().from(chapter).where(and(eq(chapter.workId, ctx.workId), eq(chapter.branchId, ctx.branchId)))
    .orderBy(chapter.position, chapter.id).all();
}

function scenesIn(store: Store, ctx: Selected) {
  return store.db.select({ id: scene.id, name: scene.title, summary: scene.summary, position: scene.position, chapterId: chapter.id, chapterName: chapter.title })
    .from(scene).innerJoin(chapter, eq(scene.chapterId, chapter.id))
    .where(and(eq(chapter.workId, ctx.workId), eq(chapter.branchId, ctx.branchId), eq(scene.branchId, ctx.branchId)))
    .orderBy(chapter.position, chapter.id, scene.position, scene.id).all();
}

function selectedStory(bench: Workbench) {
  const ctx = bench.peek();
  if (!ctx?.workId) throw new StoryError('Vælg en bog og en gren i Fabula & Sujet først.');
  const book = bench.db.select().from(work).where(and(eq(work.id, ctx.workId), eq(work.worldId, ctx.worldId), eq(work.branchId, ctx.branchId))).get();
  const selectedBranch = bench.db.select().from(branch).where(and(eq(branch.id, ctx.branchId), eq(branch.worldId, ctx.worldId))).get();
  if (!book || !selectedBranch || selectedBranch.archivedAt) throw new StoryError('Vælg en bog på en åben gren i Fabula & Sujet.');
  const context = {
    key: [ctx.worldId, ctx.workId, ctx.branchId].join(':'),
    world: { id: ctx.worldId, name: short(bench.worldName(ctx.worldId), 160) },
    book: { id: book.id, name: short(book.title, 160) },
    branch: { id: selectedBranch.id, name: short(selectedBranch.name, 160) },
  };
  return { ctx: { ...ctx, workId: ctx.workId }, context, summary: short(book.summary) };
}

function search(store: Store, ctx: Selected, command: Extract<Command, { action: 'search' }>) {
  const needle = fold(command.query);
  const items: StoryItem[] = [];
  if (!command.kind || command.kind === 'person') {
    const people = store.db.select().from(entity).where(and(eq(entity.branchId, ctx.branchId), eq(entity.kind, 'person'))).orderBy(entity.name, entity.id).all();
    items.push(...people.map((item) => ({ kind: 'person' as const, id: item.id, name: item.name, summary: item.summary, description: item.description })));
  }
  if (!command.kind || command.kind === 'thread') {
    const order = readingOrder(store, ctx);
    items.push(...store.db.select().from(thread).where(eq(thread.branchId, ctx.branchId)).orderBy(thread.name, thread.id).all()
      .filter((item) => order.covers(item, ctx.workId))
      .map((item) => ({ kind: 'thread' as const, id: item.id, name: item.name, summary: item.summary })));
  }
  if (!command.kind || command.kind === 'scene') {
    items.push(...scenesIn(store, ctx).map((item) => ({ ...item, kind: 'scene' as const, name: item.name ?? '(uden titel)' })));
  }
  if (!command.kind || command.kind === 'event') {
    items.push(...store.db.select({
      id: event.id, title: event.title, summary: event.summary, earliest: event.earliest, latest: event.latest, realm: realm.name,
    }).from(event).innerJoin(realm, eq(event.realmId, realm.id)).where(eq(event.branchId, ctx.branchId)).orderBy(event.title, event.id).all()
      .map(({ title, ...item }) => ({ ...item, kind: 'event' as const, name: title, realm: short(item.realm, 160) })));
  }
  const addressed = referenceByCode(store, ctx, command.query, ['entity', 'thread', 'scene', 'event']);
  const hits = items.filter((item) => item.id === command.query || item.id === addressed?.targetId
    || [item.name, item.summary, item.description].some((text) => text && fold(text).includes(needle)));
  return page(hits.map(({ description, ...item }) => ({ ...item, name: short(item.name, 160), summary: short(item.summary ?? description ?? null, 300) })), command.offset);
}

function desk(store: Store, ctx: Selected, command: Extract<Command, { action: 'desk' }>) {
  const rows = scenesIn(store, ctx);
  const code = referenceByCode(store, ctx, command.scene, ['scene']);
  const exact = rows.filter((item) => item.id === (code?.targetId ?? command.scene));
  const matches = exact.length ? exact : code ? [] : rows.filter((item) => item.name && fold(item.name) === fold(command.scene));
  if (matches.length !== 1) throw new StoryError('Find den entydige scene i den valgte bog med bogens struktur eller en søgning først.');
  const result = sceneDesk(store, ctx, { sceneId: matches[0]!.id });
  const prose = result.prose.markdown ?? '';
  const start = textBoundary(prose, command.offset);
  const end = textBoundary(prose, start + 2500);
  return {
    scene: { id: result.scene.id, name: short(result.scene.title, 160), chapter: short(result.scene.chapterTitle, 160), summary: short(result.scene.summary) },
    pointOfView: result.pov && short(result.pov.name, 160),
    events: result.tells.slice(0, 4).map((item) => ({ name: short(item.title, 160), mode: item.mode })),
    reveals: result.reveals.slice(0, 4).map((item) => ({ summary: short(item.summary, 240), strength: item.strength })),
    pointOfViewKnows: result.pov?.knows.slice(0, 4).map((item) => ({ summary: short(item.summary, 240), strength: item.strength })) ?? [],
    readerKnows: result.readerKnows.slice(0, 4).map((item) => ({ summary: short(item.summary, 240), strength: item.strength })),
    contextShortened: [result.tells, result.reveals, result.readerKnows, result.pov?.knows ?? []].some((list) => list.length > 4),
    ...(command.includeProse ? { prose: { text: prose.slice(start, end), nextOffset: end < prose.length ? end : null, version: result.prose.textId } } : {}),
  };
}

const chapterNumbers = ['et', 'to', 'tre', 'fire', 'fem', 'seks', 'syv', 'otte', 'ni', 'ti',
  'elleve', 'tolv', 'tretten', 'fjorten', 'femten', 'seksten', 'sytten', 'atten', 'nitten', 'tyve'];

function chapterFor(store: Store, ctx: Selected, target: string) {
  const rows = chaptersIn(store, ctx);
  const exact = rows.filter((item) => item.id === target || fold(item.title) === fold(target));
  const number = /^kapitel (\S+)$/u.exec(fold(target))?.[1];
  const position = number === 'ét' || number === 'en' ? 1
    : number && /^\d+$/u.test(number) ? Number(number) : chapterNumbers.indexOf(number ?? '') + 1;
  const matches = exact.length || !position ? exact : rows.filter((item) => item.position === position);
  if (matches.length !== 1) throw new StoryError('Angiv et entydigt kapitel i den valgte bog.');
  return matches[0]!;
}

function create(bench: Workbench, ctx: Selected, command: Creation) {
  const { store, db } = bench;
  const { name, summary } = command;
  const targetChapter = command.action === 'create_scene' ? chapterFor(store, ctx, command.chapter) : null;
  const table = { create_person: entity, create_thread: thread, create_event: event, create_scene: scene }[command.action];
  const tableName = getTableName(table);
  // One owner instruction gets one durable turn. The turn and every change
  // commit in the same SQLite transaction, including references and the receipt.
  const turnId = `wayline_${command.requestId}`;
  const prior = db.select().from(turn).where(eq(turn.id, turnId)).get();
  const nameColumn = tableName === 'entity' || tableName === 'thread' ? 'name' : 'title';
  if (prior) {
    const entry = db.select().from(change).where(and(eq(change.turnId, turnId), eq(change.tableName, tableName), eq(change.op, 'insert'))).get();
    const saved = entry?.after as Record<string, unknown> | undefined;
    if (!entry || prior.branchId !== ctx.branchId || !saved || fold(String(saved[nameColumn])) !== fold(name)
        || saved['summary'] !== summary || (targetChapter && saved['chapter_id'] !== targetChapter.id)
        || (command.action === 'create_thread' && saved['work_id'] !== ctx.workId)) {
      throw new StoryError('Den samme anmodning kan kun oprette ét element på ét arbejdssted.');
    }
    const current = store.sqlite.prepare(`select ${nameColumn} as name from "${tableName}" where id = ?`).get(entry.rowId) as { name: string | null } | undefined;
    if (!current) throw new StoryError('Handlingen blev tidligere gemt, men elementet findes ikke længere. Jeg oprettede det ikke igen.');
    return { status: 'already_created', id: entry.rowId, name: short(current.name ?? '(uden titel)', 160), kind: kinds[command.action], chapter: short(targetChapter?.title ?? null, 160) };
  }

  const exists = (() => {
    switch (command.action) {
      case 'create_person': return db.select({ name: entity.name }).from(entity)
        .where(and(eq(entity.branchId, ctx.branchId), eq(entity.kind, 'person'))).all();
      case 'create_thread': {
        const order = readingOrder(store, ctx);
        return db.select().from(thread).where(eq(thread.branchId, ctx.branchId)).all().filter((item) => order.covers(item, ctx.workId));
      }
      case 'create_event': return db.select({ name: event.title }).from(event).where(eq(event.branchId, ctx.branchId)).all();
      case 'create_scene': return db.select({ name: scene.title }).from(scene)
        .where(and(eq(scene.branchId, ctx.branchId), eq(scene.chapterId, targetChapter!.id))).all();
    }
  })().some((item) => item.name && fold(item.name) === fold(name));
  if (exists) throw new StoryError(`Der findes allerede et element med navnet «${name}» på arbejdsstedet. Der blev ikke oprettet en dublet.`);

  const save = (session: Session, active: Context) => {
    const detail = summary ?? undefined;
    switch (command.action) {
      case 'create_person': return createEntity(session, active, { name, kind: 'person', summary: detail });
      case 'create_thread': return createThread(session, active, { name, workId: ctx.workId, summary: detail });
      case 'create_event': return createEvent(session, active, { title: name, realmId: rootRealmOf(store, active), summary: detail });
      case 'create_scene': return createScene(session, active, store, { title: name, chapterId: targetChapter!.id, summary: detail });
    }
  };
  const id = bench.run({ id: turnId, actor: { kind: 'assistant' }, summary: `Wayline · ${kinds[command.action]}: ${name}` }, save);
  return { status: 'created', id, name, kind: kinds[command.action], chapter: short(targetChapter?.title ?? null, 160) };
}

export function executeStoryCommand(store: Store, raw: unknown, expiresAt: number): Record<string, unknown> {
  const parsed = commandSchema.safeParse(raw);
  if (!parsed.success) return { error: 'Fabula-handlingen er ikke tilgængelig eller mangler gyldige oplysninger.' };
  const command = parsed.data;
  const bench = new Workbench(store);
  function run() {
    if (Date.now() >= expiresAt) throw new StoryError('Anmodningen udløb. Bed om et nyt opslag.');
    const { ctx, context, summary } = selectedStory(bench);
    if (command.action === 'context') return { context, summary };
    if (command.context !== context.key) throw new StoryError('Bogen eller grenen er skiftet i Fabula & Sujet. Afklar arbejdsstedet, før du fortsætter.');
    switch (command.action) {
      case 'structure': {
        const chapters = chaptersIn(store, ctx).map((item) => ({ kind: 'kapitel', id: item.id, name: short(item.title, 160), position: item.position, summary: short(item.summary) }));
        const scenes = scenesIn(store, ctx).map((item) => ({ kind: 'scene', id: item.id, name: short(item.name, 160), position: item.position, chapterId: item.chapterId, summary: short(item.summary) }));
        const scenesByChapter = new Map<string, typeof scenes>();
        for (const item of scenes) {
          const siblings = scenesByChapter.get(item.chapterId) ?? [];
          siblings.push(item);
          scenesByChapter.set(item.chapterId, siblings);
        }
        const rows = chapters.flatMap((item) => [item, ...(scenesByChapter.get(item.id) ?? [])]);
        return { context, ...page(rows, command.offset) };
      }
      case 'search': return { context, ...search(store, ctx, command) };
      case 'desk': return { context, ...desk(store, ctx, command) };
      default: return { context, ...create(bench, ctx, command) };
    }
  }
  try {
    const transaction = store.sqlite.transaction(run);
    return 'requestId' in command ? transaction.immediate() : transaction();
  } catch (error) {
    return { error: error instanceof StoryError ? error.message : 'Fabula & Sujet kunne ikke fuldføre handlingen. Tjek historikken, før du prøver igen.' };
  }
}
