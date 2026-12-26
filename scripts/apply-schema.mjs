/**
 * Applique le schéma d'identité Discord.
 *
 * POURQUOI CE SCRIPT PLUTÔT QUE `drizzle-kit push` :
 * drizzle-kit pose une question interactive (« renommer ou créer ? ») quand
 * une colonne change de nom, ce qui bloque en mode non interactif. Comme la
 * base ne contient encore aucune donnée métier, on applique le SQL directement,
 * de façon idempotente et rejouable.
 *
 * Usage : node scripts/apply-schema.mjs
 */
import fs from 'node:fs';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql as sqlTag } from 'drizzle-orm';

const envFile = '.env.local';
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL manquant.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? undefined : { rejectUnauthorized: false },
});
const db = drizzle(pool);

import { schemaStatements } from './schema-statements.mjs';


for (const [i, stmt] of schemaStatements.entries()) {
  const label = stmt.trim().split('\n')[0].slice(0, 70);
  try {
    // sql.raw : SQL dynamique déjà construit, donc pas d'interpolation ici.
    await db.execute(sqlTag.raw(stmt));
    console.log(`  ✓ ${i + 1}/${schemaStatements.length} ${label}`);
  } catch (err) {
    console.error(`  ✗ ${i + 1}/${schemaStatements.length} ${label}`);
    console.error('    ' + err.message);
    process.exit(1);
  }
}

console.log('\n[apply-schema] schéma Discord appliqué.');
