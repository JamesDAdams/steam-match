/**
 * Migration de la base d'un hébergeur à un autre (ex. Neon → Supabase).
 *
 * Ce script :
 *   1. recrée le schéma chez la cible (les ~90 instructions idempotentes de
 *      `schema-statements.mjs`, les mêmes que `apply-schema.mjs`) ;
 *   2. liste les tables et calcule l'ordre de copie d'après les clés
 *      étrangères (les parents d'abord) ;
 *   3. copie les lignes par lots avec `ON CONFLICT DO NOTHING` — relançable
 *      sans risque, et rien n'est écrasé ;
 *   4. remet les séquences (si une table a un `serial`) à leur valeur haute ;
 *   5. compare le nombre de lignes de chaque table et signale les écarts.
 *
 * Usage :
 *   SOURCE_DATABASE_URL='postgresql://…neon…' \
 *   TARGET_DATABASE_URL='postgresql://…supabase…' \
 *   node scripts/migrate-db.mjs
 *
 * Les deux URL viennent de l'environnement ; si `SOURCE_DATABASE_URL` est
 * absent, on utilise `DATABASE_URL` comme source (le cas courant : la base en
 * service qu'on veut copier).
 */
import fs from 'node:fs';
import { Pool } from 'pg';
import { schemaStatements } from './schema-statements.mjs';

if (fs.existsSync('.env.local')) process.loadEnvFile('.env.local');

const sourceUrl = (process.env.SOURCE_DATABASE_URL ?? process.env.DATABASE_URL ?? '').trim();
const targetUrl = (process.env.TARGET_DATABASE_URL ?? '').trim();

if (!sourceUrl || !targetUrl) {
  console.error(
    'Il faut SOURCE_DATABASE_URL (ou DATABASE_URL) et TARGET_DATABASE_URL.\n' +
      'Exemple :\n' +
      '  SOURCE_DATABASE_URL="postgresql://…neon…" TARGET_DATABASE_URL="postgresql://…supabase…" \\\n' +
      '  node scripts/migrate-db.mjs',
  );
  process.exit(1);
}

function poolFor(url, label) {
  const local = /localhost|127\.0\.0\.1/.test(url);
  const pool = new Pool({
    connectionString: url,
    ssl: local ? undefined : { rejectUnauthorized: false },
    max: 2,
    connectionTimeoutMillis: 15_000,
  });
  pool.on('error', (err) => console.warn(`[${label}] pool`, err.message));
  return pool;
}

const source = poolFor(sourceUrl, 'source');
const target = poolFor(targetUrl, 'cible');

/** Tables et vues du schéma public. */
async function listTables(pool) {
  const { rows } = await pool.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  return rows.map((r) => r.table_name);
}

/** Dépendances FK : [enfant, parent]. */
async function foreignKeys(pool) {
  const { rows } = await pool.query(`
    SELECT tc.table_name AS child, ccu.table_name AS parent
    FROM information_schema.table_constraints tc
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name
     AND ccu.table_schema = tc.table_schema
    WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
  `);
  return rows;
}

/** Tri topologique simple ; en cas de cycle on garde l'ordre alphabétique. */
function sortByDependencies(tables, fks) {
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const { child, parent } of fks) {
    if (deps.has(child) && deps.has(parent) && child !== parent) deps.get(child).add(parent);
  }

  const sorted = [];
  const state = new Map(); // 0 = pas vu, 1 = en cours, 2 = fait
  let cycle = false;

  const visit = (t) => {
    if (state.get(t) === 2) return;
    if (state.get(t) === 1) {
      cycle = true;
      return;
    }
    state.set(t, 1);
    for (const dep of deps.get(t) ?? []) visit(dep);
    state.set(t, 2);
    sorted.push(t);
  };

  for (const t of tables) visit(t);
  return { sorted, cycle };
}

const quote = (ident) => `"${String(ident).replace(/"/g, '""')}"`;

/** Colonnes d'une table, dans l'ordre du schéma. */
async function columnsOf(pool, table) {
  const { rows } = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  );
  return rows;
}

const BATCH = 400;

async function copyTable(table) {
  const srcCols = await columnsOf(source, table);
  const dstCols = await columnsOf(target, table);
  const dstSet = new Set(dstCols.map((c) => c.column_name));
  const cols = srcCols.map((c) => c.column_name).filter((c) => dstSet.has(c));
  const missing = srcCols.map((c) => c.column_name).filter((c) => !dstSet.has(c));
  const typeByCol = new Map(srcCols.map((c) => [c.column_name, c.data_type]));

  if (missing.length) {
    console.warn(`  ! ${table} : colonnes absentes de la cible : ${missing.join(', ')}`);
  }
  if (cols.length === 0) { console.log(`  - ${table} : rien à copier`); return 0; }

  const { rows } = await source.query(`SELECT ${cols.map(quote).join(', ')} FROM ${quote(table)}`);
  if (rows.length === 0) { console.log(`  · ${table} : 0 ligne`); return 0; }

  const colList = cols.map(quote).join(', ');
  let copied = 0;

  for (let i = 0; i < rows.length; i += BATCH) {
    const slice = rows.slice(i, i + BATCH);
    const params = [];
    const values = slice.map((row) => {
      const placeholders = cols.map((col) => {
        // `pg` sérialise un OBJET en JSON, mais un TABLEAU en littéral Postgres
        // (`{a,b}`) — ce qui casse une colonne jsonb qui contient un tableau
        // (genres, tags, play_modes…). D'où le JSON.stringify explicite pour
        // json/jsonb. Les vrais tableaux Postgres (ARRAY) restent tels quels.
        const value = row[col];
        const type = typeByCol.get(col);
        let param = value === undefined ? null : value;
        if (value !== null && (type === 'json' || type === 'jsonb')) {
          param = JSON.stringify(value);
        }
        params.push(param);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });

    await target.query(
      `INSERT INTO ${quote(table)} (${colList}) VALUES ${values.join(', ')}
       ON CONFLICT DO NOTHING`,
      params,
    );
    copied += slice.length;
  }

  console.log(`  ✓ ${table} : ${rows.length} ligne(s) copiée(s)`);
  return copied;
}

/** Remet les séquences (colonnes `serial`) à leur valeur haute. */
async function resetSequences() {
  const { rows } = await target.query(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND column_default LIKE 'nextval(%'
  `);
  for (const { table_name, column_name } of rows) {
    await target.query(
      `SELECT setval(pg_get_serial_sequence($1, $2),
                     COALESCE((SELECT max(${quote(column_name)}) FROM ${quote(table_name)}), 0) + 1,
                     false)`,
      [`public.${table_name}`, column_name],
    );
  }
  if (rows.length) console.log(`séquences remises à jour : ${rows.length}`);
}

async function counts(pool) {
  const tables = await listTables(pool);
  const out = new Map();
  for (const t of tables) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${quote(t)}`);
    out.set(t, rows[0].n);
  }
  return out;
}

try {
  console.log('\n1) schéma chez la cible…');
  for (const stmt of schemaStatements) await target.query(stmt);
  console.log(`   ${schemaStatements.length} instruction(s) appliquée(s).`);

  console.log('\n2) ordre de copie…');
  const tables = await listTables(source);
  const fks = await foreignKeys(source);
  const { sorted, cycle } = sortByDependencies(tables, fks);
  if (cycle) console.warn('   ! cycle de clés étrangères détecté, ordre alphabétique conservé');
  console.log('   ' + sorted.join(' → '));

  console.log('\n3) copie des données…');
  for (const t of sorted) await copyTable(t);

  console.log('\n4) séquences…');
  await resetSequences();

  console.log('\n5) contrôle des comptes…');
  const srcCounts = await counts(source);
  const dstCounts = await counts(target);
  let bad = 0;
  for (const [t, n] of srcCounts) {
    const m = dstCounts.get(t);
    const ok = m === n;
    if (!ok) bad++;
    console.log(`   ${ok ? '✓' : '✗'} ${t.padEnd(28)} source ${String(n).padStart(6)} · cible ${String(m ?? '—').padStart(6)}`);
  }

  if (bad) {
    console.log(`\n${bad} table(s) avec un écart : la migration n'est pas complète.`);
    process.exitCode = 1;
  } else {
    console.log('\nMigration terminée : toutes les tables ont le même nombre de lignes.');
  }
} catch (err) {
  console.error('\nÉCHEC :', err.message);
  process.exitCode = 1;
} finally {
  await source.end().catch(() => {});
  await target.end().catch(() => {});
}
