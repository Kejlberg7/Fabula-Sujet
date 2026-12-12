import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { archiveRoot } from '../core/attachments';
import { unzipBytes, zipBytes } from '../core/export/zip';
import { openStore } from '../db/client';
import { databaseBytes, packArchive, sha256, unpackArchive, verifyDatabaseAndFiles } from './archive';
import { capture, withScratch, type CloudStorage } from './storage';

type State = Awaited<ReturnType<CloudStorage['exportState']>>;
const maxBundle = 70 * 1024 * 1024;
const filename = 'fabula.db';

export async function packLocal(database: string) {
  const local = resolve(database);
  const localArchive = join(dirname(local), `${basename(local).replace(/\.[^.]+$/, '')}-filer`);
  if (statSync(local).size > databaseBytes) throw new Error('Databasen overstiger cloud-grænsen.');
  const directory = mkdtempSync(join(tmpdir(), 'fabula-transfer-'));
  const copy = join(directory, filename);
  try {
    const archive = packArchive(localArchive);
    const original = new Database(local, { readonly: true, fileMustExist: true });
    try { await original.backup(copy); }
    finally { original.close(); }
    const store = openStore(copy, { scratch: true });
    try {
      unpackArchive(archiveRoot(store)!, archive);
      if (!packArchive(localArchive).equals(archive)) throw new Error('Arkivet ændrede sig under kopieringen. Luk Fabula, og prøv igen.');
      verifyDatabaseAndFiles(store);
      return capture(store);
    } finally { store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export function inspectState(state: Pick<State, 'data' | 'archive'>) {
  return withScratch(state.data, state.archive, verifyDatabaseAndFiles);
}

export function writeBundle(path: string, state: State) {
  const manifest = { format: 'fabula-cloud-v1', data: sha256(state.data), archive: sha256(state.archive) };
  const bundle = zipBytes([
    { name: 'manifest.json', bytes: Buffer.from(JSON.stringify(manifest)), store: true },
    { name: filename, bytes: state.data, store: true },
    { name: 'archive.zip', bytes: state.archive, store: true },
  ]);
  writeFileSync(path, bundle, { flag: 'wx', mode: 0o600 });
  const result = readBundle(path);
  if (!result.data.equals(state.data) || !result.archive.equals(state.archive)) throw new Error('Backupfilen kunne ikke verificeres.');
}

export function readBundle(path: string): State {
  if (statSync(path).size > maxBundle) throw new Error('Backupfilen er for stor til cloud-import.');
  const files = unzipBytes(readFileSync(path), maxBundle);
  const manifest = JSON.parse((files.get('manifest.json') ?? Buffer.from('{}')).toString()) as Record<string, unknown>;
  const data = files.get(filename);
  const archive = files.get('archive.zip');
  if (manifest['format'] !== 'fabula-cloud-v1' || files.size !== 3 || !data || !archive
      || sha256(data) !== manifest['data'] || sha256(archive) !== manifest['archive']) {
    throw new Error('Backupfilens format eller kontrolsum er forkert.');
  }
  return withScratch(data, archive, (store) => {
    verifyDatabaseAndFiles(store);
    return capture(store);
  });
}

export function extractBundle(path: string, destination: string) {
  const state = readBundle(path);
  if (existsSync(destination)) throw new Error('Vælg en mappe, som ikke findes endnu.');
  mkdirSync(destination, { mode: 0o700 });
  const database = join(destination, filename);
  try {
    unpackArchive(join(destination, 'fabula-filer'), state.archive);
    writeFileSync(database, state.data, { flag: 'wx', mode: 0o600 });
    const store = openStore(database, { scratch: true });
    try { return verifyDatabaseAndFiles(store); }
    finally { store.close(); }
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}
