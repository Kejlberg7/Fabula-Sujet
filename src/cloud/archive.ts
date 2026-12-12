import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { archiveLocation, archiveRoot, attachedPath } from '../core/attachments';
import { unzipBytes, zipBytes, type ZipEntry } from '../core/export/zip';
import type { Store } from '../db/client';
import { source } from '../db/schema';

const MiB = 1024 * 1024;
export const databaseBytes = 32 * MiB;
const archiveBytes = 32 * MiB;
const archiveFiles = 1000;

export function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeEntries(entries: Iterable<[string, Buffer]>) {
  const valid: ZipEntry[] = [];
  let size = 0;
  for (const [name, bytes] of entries) {
    if (!archiveLocation('.', name)) {
      throw new Error('Ugyldig sti i projektarkivet.');
    }
    size += bytes.byteLength;
    if (size > archiveBytes || valid.length >= archiveFiles) throw new Error('Projektarkivet overstiger cloud-grænsen.');
    valid.push({ name, bytes, store: true });
  }
  return valid;
}

function readArchive(root: string) {
  const files = new Map<string, Buffer>();
  let total = 0;
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const meta = lstatSync(path);
      if (meta.isDirectory()) visit(path);
      else {
        if (!meta.isFile()) throw new Error('Projektarkivet indeholder en filtype, som ikke kan kopieres sikkert.');
        total += meta.size;
        if (total > archiveBytes || files.size >= archiveFiles) throw new Error('Projektarkivet overstiger cloud-grænsen.');
        files.set(relative(root, path).split(sep).join('/'), readFileSync(path));
      }
    }
  };
  if (existsSync(root)) {
    if (!lstatSync(root).isDirectory()) throw new Error('Projektarkivet skal være en mappe.');
    visit(root);
  }
  return files;
}

export function packArchive(root: string) {
  // Fixed timestamp gives the same bytes across backup checks and restarts.
  return zipBytes(safeEntries(readArchive(root)), new Date(2000, 0, 1));
}

export function unpackArchive(root: string, archive: Buffer) {
  if (archive.byteLength > archiveBytes + 1024 * 1024) throw new Error('Projektarkivet overstiger cloud-grænsen.');
  const entries = safeEntries(unzipBytes(archive, archiveBytes));
  for (const { name, bytes } of entries) {
    const path = join(root, ...name.split('/'));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
  }
  return entries.length;
}

export function verifyDatabaseAndFiles(store: Store) {
  const integrity = store.sqlite.pragma('integrity_check', { simple: true });
  if (integrity !== 'ok' || (store.sqlite.pragma('foreign_key_check') as unknown[]).length) {
    throw new Error('Databasens integritetskontrol mislykkedes.');
  }
  const root = archiveRoot(store);
  if (!root) throw new Error('Databasen skal have et projektarkiv.');
  const files = readArchive(root);
  let attached = 0;
  const paths = new Set<string>();
  for (const row of store.db.select().from(source).all()) {
    if (!row.filePath) continue;
    const valid = attachedPath(store, row.filePath);
    const bytes = files.get(row.filePath.split(sep).join('/'));
    if (!valid || !bytes || (row.byteSize != null && bytes.byteLength !== row.byteSize) || (row.checksum && sha256(bytes) !== row.checksum)) {
      throw new Error('En vedhæftet fil mangler, har en ugyldig sti eller afviger fra det registrerede filindhold.');
    }
    paths.add(row.filePath.split(sep).join('/'));
    attached++;
  }
  const tables = ['world', 'work', 'branch', 'turn', 'change', 'scene', 'scene_text', 'story_reference'] as const;
  const counts = Object.fromEntries(tables.map((table) => [table,
    (store.sqlite.prepare(`select count(*) as count from "${table}"`).get() as { count: number }).count,
  ])) as Record<typeof tables[number], number>;
  return { ...counts, attachments: attached, archiveFiles: files.size, orphans: files.size - paths.size };
}
