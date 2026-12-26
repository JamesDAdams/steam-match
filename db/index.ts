import { Pool } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema.ts';

/**
 * Client Drizzle — Postgres standard (driver `pg`).
 *
 * POURQUOI PLUS LE DRIVER HTTP DE NEON : il ne parle qu'à Neon, et Neon
 * facture le temps de calcul (100 CU-h/mois en gratuit) jusqu'à suspendre la
 * base — HTTP 402 « exceeded the quota » — quand le quota est atteint. Un
 * client Postgres classique fonctionne avec n'importe quel hébergeur
 * (Supabase, Neon, Postgres local…), donc changer d'hébergeur ne demande plus
 * que de changer `DATABASE_URL`.
 *
 * EN SERVERLESS : un `Pool` par instance de fonction, réutilisé entre les
 * invocations (module mis en cache). `max: 3` garde la consommation de
 * connexions basse ; sur Supabase, passer par l'URL du *pooler* (port 6543)
 * pour ne pas saturer les connexions.
 */

type Db = NodePgDatabase<typeof schema>;

const globalForDb = globalThis as unknown as {
  __lbdgDb?: Db;
  __lbdgPool?: Pool;
};

/** SSL activé pour tout hôte distant (Supabase, Neon, Render…), pas pour localhost. */
function sslFor(url: URL) {
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode === 'disable') return undefined;

  const host = url.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (local) return undefined;

  // Supabase/Neon présentent un certificat valide, mais on ne veut pas qu'un
  // renouvellement casse la connexion : on chiffre sans vérifier la chaîne.
  return { rejectUnauthorized: false };
}

export function getDb(): Db {
  if (globalForDb.__lbdgDb) return globalForDb.__lbdgDb;

  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_URL manquant. Copie .env.example en .env.local et remplis-le.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('DATABASE_URL n’est pas une URL Postgres valide.');
  }

  const pool = new Pool({
    connectionString: url,
    ssl: sslFor(parsed),
    max: 3,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });

  // Un pool qui émet « error » sans écouteur fait planter le processus.
  pool.on('error', (err) => {
    console.warn('[db] connexion inactive perdue', err.message);
  });

  const db = drizzle(pool, { schema });
  globalForDb.__lbdgPool = pool;
  globalForDb.__lbdgDb = db;
  return db;
}

export { schema };
