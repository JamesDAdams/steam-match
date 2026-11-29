import { getDb } from '../db/index.ts';
import { gameCache } from '../db/schema.ts';
import { eq, sql } from 'drizzle-orm';
import { getDemoAppid } from './steam.ts';

/**
 * Renseigne « ce jeu a-t-il une démo ? » pour les jeux de la page « Sorties ».
 *
 * POURQUOI PAS PENDANT L'ENRICHISSEMENT : `appdetails` est limité en débit
 * (~200 requêtes / 5 min) et la base compte plus de 1 200 jeux. Seuls ceux que
 * des membres attendent (wishlists) méritent cet appel — soit quelques dizaines
 * d'appids, pas un millier.
 *
 * Le worker traite les jeux par lots, dans un budget de temps, et laisse la
 * suite au passage suivant (même principe que la synchronisation Steam).
 */

/** Une démo est recherchée au plus une fois par période pour un jeu. */
const RECHECK_DAYS = 14;

export interface DemoReport {
  checked: number;
  demos: number;
  remaining: number;
  durationMs: number;
}

export async function fillDemoInfo(
  opts: { limit?: number; budgetMs?: number } = {},
): Promise<DemoReport> {
  const limit = Math.max(1, Math.min(40, opts.limit ?? 12));
  const budgetMs = opts.budgetMs ?? 6_000;
  const started = Date.now();

  const db = getDb();

  // Candidats : jeux de wishlist, dont la démo n'a jamais été cherchée (ou
  // date de plus de deux semaines). Les plus attendus d'abord.
  const candidates = (await db.execute(sql`
    SELECT c.appid AS appid, count(DISTINCT w.steamid)::int AS wishers
    FROM game_cache c
    JOIN wishlist_items w ON w.appid = c.appid
    WHERE c.is_software = false
      AND (c.demo_checked_at IS NULL
           OR c.demo_checked_at < now() - interval '${sql.raw(String(RECHECK_DAYS))} days')
    GROUP BY c.appid
    -- Les jeux qui ONT une date de sortie passent d'abord : ce sont eux que la
    -- page « Sorties » affiche, donc eux dont le badge est visible.
    ORDER BY (max(c.release_date) IS NOT NULL) DESC, wishers DESC, c.appid
    LIMIT ${limit}
  `)) as unknown as { rows?: { appid: number }[] };

  const appids = (candidates.rows ?? []).map((r) => Number(r.appid));
  let checked = 0;
  let demos = 0;

  for (const appid of appids) {
    if (Date.now() - started > budgetMs) break;

    const result = await getDemoAppid(appid);
    // Échec (réseau, 429) : on ne marque rien, ce sera retenté.
    if (!result) continue;

    await db
      .update(gameCache)
      .set({
        demoAppid: result.demoAppid,
        demoCheckedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(gameCache.appid, appid));

    checked += 1;
    if (result.demoAppid) demos += 1;
  }

  return {
    checked,
    demos,
    remaining: Math.max(0, appids.length - checked),
    durationMs: Date.now() - started,
  };
}
