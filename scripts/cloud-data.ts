import { readFileSync } from 'node:fs';
import { CloudStorage, connectDatabase } from '../src/cloud/storage';
import { extractBundle, inspectState, packLocal, readBundle, writeBundle } from '../src/cloud/transfer';

async function main() {
  const [, , action, input, output] = process.argv;
  if (action === 'pack' && input && output) {
    const state = await packLocal(input);
    writeBundle(output, state);
    console.log(JSON.stringify(inspectState(state)));
    return;
  }
  if (action === 'verify' && input && !output) {
    console.log(JSON.stringify(inspectState(readBundle(input))));
    return;
  }
  if (action === 'extract' && input && output) {
    console.log(JSON.stringify(extractBundle(input, output)));
    return;
  }
  if (!['schema', 'import', 'export'].includes(action ?? '') || (action === 'schema' ? input : !input || output)) {
    throw new Error('Brug cloud:data med pack <database> <backup>, verify <backup>, extract <backup> <ny mappe>, schema, import <backup> eller export <backup>.');
  }
  const database = process.env['FABULA_DATABASE_URL'];
  if (!database) throw new Error('Angiv FABULA_DATABASE_URL for den dedikerede Fabula-clouddatabase.');
  const sql = connectDatabase(database);
  const storage = new CloudStorage(sql);
  try {
    if (action === 'schema') {
      await sql.unsafe(readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8'));
      console.log('Fabulas cloudskema er klar.');
    } else if (action === 'import') {
      const state = readBundle(input!);
      await storage.importEmpty(state);
      console.log(JSON.stringify(inspectState(state)));
    } else {
      const state = await storage.exportState();
      writeBundle(input!, state);
      console.log(JSON.stringify(inspectState(state)));
    }
  } finally { await sql.end(); }
}

main().catch((error: unknown) => {
  // Secrets, connection details, SQL diagnostics and file names stay out of logs.
  const message = error instanceof Error && error.name === 'Error' && !('code' in error) ? error.message
    : 'Handlingen kunne ikke fuldføres. Tjek den dedikerede database, backupfilen og adgangen.';
  console.error(message);
  process.exitCode = 1;
});
