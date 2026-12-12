# Fabula & Sujet in the cloud

Fabula's workbench and authenticated story endpoint run on a Vercel project.
The dedicated PostgreSQL database holds one SQLite workbench snapshot and
its project archive. Wayline uses the story endpoint over HTTPS with a
separate service key. The server calls Fabula's existing domain services
and history. The browser uses its own owner login.

PostgreSQL locks the workspace row during each edit, whether the request
comes from the workbench or Wayline. It commits the SQLite snapshot and,
when changed, the archive before returning a receipt. Each call stages its
own SQLite file in a temporary directory and removes it afterward. The
database and archive survive process replacement. The workbench's regular
heartbeat reads a small PostgreSQL field. See [Vercel's filesystem
documentation](https://vercel.com/docs/functions/runtimes#file-system-support)
and [PostgreSQL row locks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS).

## Prepare the deployment

- Create a Fabula Vercel project in the owner's team. Use Node.js **22.x**,
  the Vite preset and the checked-in build settings. Choose a stable HTTPS
  origin. Keep Preview isolated from Production, each with a separate
  Fabula database and separate keys. The Vercel functions use Frankfurt
  (`fra1`).
- With the existing Neon integration, use a dedicated database for Fabula.
  Keep the database near the functions and use the pooled connection for
  the app. A schema owner can use the direct connection to initialize and
  import. The runtime role needs `CONNECT`, `USAGE` on `fabula_cloud`,
  and `SELECT, UPDATE` on `fabula_cloud.workspace`. Use a separate role
  for schema and import operations. Fabula requires a valid TLS
  certificate for remote PostgreSQL.
  In the dedicated database, the schema owner can grant the runtime role
  these permissions once that role and schema exist.

  ```sql
  GRANT USAGE ON SCHEMA fabula_cloud TO fabula_runtime;
  GRANT SELECT, UPDATE ON fabula_cloud.workspace TO fabula_runtime;
  ```

- In Fabula's environment configure `FABULA_ORIGIN` for the exact stable
  HTTPS origin, `FABULA_DATABASE_URL` for its dedicated runtime role,
  `FABULA_OWNER_KEY` for the author and `FABULA_WAYLINE_KEY` for
  Wayline. Generate each key separately with `openssl rand -hex 32`.
  Keep the keys in a password manager and the server's environment settings.
  Login at `/login` uses the owner key and sets a twelve-hour session.
  Rotating that key invalidates existing sessions.
- Set `WAYLINE_FABULA_ORIGIN` and `WAYLINE_FABULA_SECRET` on Wayline.
  The latter matches Fabula's service key. The service key has access to
  scoped story reads and explicit structural creations. It grants no
  workbench or attachment access. If the deployment uses Vercel protection
  for automated requests, Wayline can send the separately configured
  `WAYLINE_FABULA_VERCEL_BYPASS_SECRET` to the exact Fabula Vercel origin.
  The Fabula service key is still required.

Verify first with a dedicated fixture deployment. Use the preview URL for
that environment, confirm unauthenticated API requests are denied, and sign
in before checking the workbench and an attachment. Open Wayline with the
same fixture configuration and ask which book and branch are selected.
Make a direct fixture creation, repeat its tool call, and watch for one
History entry. Then create a new deployment against the same fixture
database and read that entry from it.

## Copy the existing project

Confirm the database path from the author's running installation. A
worktree can contain a default database of sample stories.

1. Pause edits during the cutover. Make a local package and verify it before
   routing production traffic to Fabula. The source SQLite file is opened
   read-only and its backup includes committed WAL data. The package carries
   all database rows and physically present archive files, including
   unreferenced files. Verification checks the file manifest, SQLite
   integrity, foreign keys, and attachment sizes and hashes. The tool
   prints aggregate counts.
2. Run `schema` using migration credentials, then `import` into the
   empty, approved Fabula database. The importer refuses to replace an
   existing workspace. It compares the bytes read back from PostgreSQL
   with the local package before committing.
3. Check the browser and the connected Wayline first with read-only
   requests. Compare the selected book and branch, an earlier History
   entry, and an attachment. Keep the original desktop database and the
   transfer package for rollback. To bring later cloud work back, export
   the current workspace and extract it to a new directory.

```bash
npm run cloud:data -- pack /absolute/path/fabula.db /private/path/fabula-before-cloud.zip
npm run cloud:data -- verify /private/path/fabula-before-cloud.zip

# Use the approved dedicated FABULA_DATABASE_URL in this terminal.
npm run cloud:data -- schema
npm run cloud:data -- import /private/path/fabula-before-cloud.zip
npm run cloud:data -- export /private/path/fabula-from-cloud.zip

npm run cloud:data -- extract /private/path/fabula-from-cloud.zip /private/path/fabula-restore
```

The snapshot implementation is for one author's workspace. It caps the
SQLite file and archive at 32 MiB each and the archive at 1,000 files.
Regular browser uploads use JSON and support files up to about 3 MB.
Larger existing files within the archive limit can be imported with the
transfer tool and downloaded from the authenticated workbench. Use the
transfer tool for full backups and restores into a fresh workspace. The ordinary
desktop installer still supports its local backup and restore workflow.
[Vercel Function body limits](https://vercel.com/docs/functions/limitations#request-body-size)

A direct Danish request saves one named item. Scenes are appended in the
named chapter, plot threads start in the selected book, and events start
with an open time. Wayline reads the saved book and branch and receives an
idempotent change-log receipt. The service allowlist excludes prose writes.
The owner writes in the hosted editor and the local MCP continues to ask
the author before writing proposed prose.
