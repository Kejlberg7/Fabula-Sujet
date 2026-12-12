import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { archiveRoot } from '../core/attachments';
import { openStore, type Store } from '../db/client';
import { createApi } from '../server/api';
import { databaseBytes, packArchive, unpackArchive } from './archive';

type Pulse = ReturnType<ReturnType<typeof createApi>['pulse']>;
type Workspace = { data: Buffer; archive: Buffer; pulse: Pulse };
export type CloudDatabase = ReturnType<typeof connectDatabase>;
export type ArchiveAccess = 'none' | 'read' | 'write';

export function connectDatabase(url: string) {
  const destination = new URL(url);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(destination.hostname);
  return postgres(url, { prepare: false, ssl: local ? false : 'verify-full', max: 3, connect_timeout: 6, idle_timeout: 20 });
}

export class MissingWorkspace extends Error {}
export class WorkspaceLimit extends Error {}

export function withScratch<T>(data: Buffer, archive: Buffer | null, run: (store: Store) => T): T {
  if (data.byteLength > databaseBytes) throw new WorkspaceLimit('Databasen overstiger cloud-grænsen.');
  const directory = mkdtempSync(join(tmpdir(), 'fabula-cloud-'));
  const filename = join(directory, 'fabula.db');
  try {
    writeFileSync(filename, data, { mode: 0o600 });
    const store = openStore(filename, { scratch: true });
    try {
      if (archive) unpackArchive(archiveRoot(store)!, archive);
      return run(store);
    } finally { store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export function snapshot(store: Store) {
  const data = store.sqlite.serialize();
  if (data.byteLength > databaseBytes) throw new WorkspaceLimit('Databasen overstiger cloud-grænsen.');
  return data;
}

export function capture(store: Store): Workspace {
  return { data: snapshot(store), archive: packArchive(archiveRoot(store)!), pulse: createApi(store).pulse() };
}

export class CloudStorage {
  constructor(readonly sql: CloudDatabase) {}

  async pulse() {
    const [row] = await this.sql<{ pulse: Pulse }[]>`select pulse from fabula_cloud.workspace where id = 1`;
    if (!row) throw new MissingWorkspace();
    return row.pulse;
  }

  async read<T>(archive: boolean, run: (store: Store) => T): Promise<T> {
    const [row] = await this.sql<{ data: Buffer; archive: Buffer | null }[]>`
      select data, case when ${archive}::boolean then archive else null end as archive
      from fabula_cloud.workspace where id = 1`;
    if (!row) throw new MissingWorkspace();
    return withScratch(row.data, row.archive, run);
  }

  async write<T>(archive: ArchiveAccess, run: (store: Store) => T): Promise<T> {
    return this.sql.begin(async (tx) => {
      await tx`set local lock_timeout = '4s'`;
      const [row] = await tx<{ data: Buffer; archive: Buffer | null }[]>`
        select data, case when ${archive !== 'none'}::boolean then archive else null end as archive
        from fabula_cloud.workspace where id = 1 for update`;
      if (!row) throw new MissingWorkspace();
      const completed = withScratch(row.data, row.archive, (store) => {
        const before = changeCount(store);
        const result = run(store);
        const data = before === changeCount(store) ? null : snapshot(store);
        const packed = archive === 'write' ? packArchive(archiveRoot(store)!) : null;
        return { result, data, archive: packed?.equals(row.archive!) ? null : packed,
          pulse: data ? createApi(store).pulse() : null };
      });
      if (completed.data || completed.archive) {
        await tx`update fabula_cloud.workspace
          set data = coalesce(${completed.data}, data), archive = coalesce(${completed.archive}, archive),
          pulse = coalesce(${completed.pulse ? tx.json(completed.pulse) : null}, pulse),
          revision = revision + 1, updated_at = clock_timestamp() where id = 1`;
      }
      return completed.result;
    }) as Promise<T>;
  }

  async importEmpty(state: Workspace) {
    const result = await this.sql.begin(async (tx) => {
      const [row] = await tx<{ id: number }[]>`insert into fabula_cloud.workspace (id, data, archive, pulse)
        values (1, ${state.data}, ${state.archive}, ${tx.json(state.pulse)}) on conflict (id) do nothing returning id`;
      if (!row) throw new Error('Clouddatabasen har allerede et arbejdssted. Importen har ikke erstattet det.');
      const [stored] = await tx<Workspace[]>`select data, archive, pulse from fabula_cloud.workspace where id = 1`;
      if (!stored?.data.equals(state.data) || !stored.archive.equals(state.archive)) {
        throw new Error('Cloudkopien kunne ikke verificeres. Importen blev rullet tilbage.');
      }
      return stored.pulse;
    });
    return result;
  }

  async exportState(): Promise<Workspace> {
    const [row] = await this.sql<Workspace[]>`select data, archive, pulse from fabula_cloud.workspace where id = 1`;
    if (!row) throw new MissingWorkspace();
    return row;
  }
}

function changeCount(store: Store) {
  return (store.sqlite.prepare('select total_changes() as count').get() as { count: number }).count;
}
