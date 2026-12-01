import { getDb } from '../db/index.ts';
import { sql } from 'drizzle-orm';

/**
 * Totaux d'une ludothèque, TOUTES plateformes confondues.
 *
 * POURQUOI CE MODULE : le profil affiche la ludothèque fusionnée Steam + GOG +
 * Epic (« Ma ludothèque : 1 281 »), alors que la page Membres ne comptait que
 * les lignes `owned_games`, donc Steam seul (1 133). Deux pages, deux chiffres
 * pour la même personne : c'était perçu — à raison — comme un bug.
 *
 * Le rapprochement se fait par titre normalisé, exactement comme côté client
 * (`src/lib/library.ts`, fonction `mergeLibraries`) : un jeu présent sur Steam
 * ET sur Epic ne compte qu'une fois, et un jeuabsent de Steam mais présent
 * ailleurs compte pour un.
 */

/** Mots d'édition retirés avant comparaison (« GOTY », « Deluxe »…). */
const EDITION_WORDS = [
  'definitive edition',
  'game of the year edition',
  'goty edition',
  'ultimate edition',
  'deluxe edition',
  'complete edition',
  'enhanced edition',
  'remastered',
  'director s cut',
  'special edition',
  'legendary edition',
  'gold edition',
  'classic edition',
];

/**
 * Clé de rapprochement d'un titre.
 *
 * DOIT rester identique à `titleKey` de `src/lib/library.ts` : la moindre
 * divergence ferait apparaître un jeu sur une page et pas sur l'autre.
 */
export function titleKey(name: string): string {
  let key = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[™®©]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  for (const suffix of EDITION_WORDS) {
    key = key.replace(new RegExp(`\\b${suffix}\\b`, 'g'), ' ');
  }
  return key.replace(/\s+/g, ' ').trim();
}

export interface LibrarySummary {
  /** Jeux Steam (achat, compte secondaire ou famille). */
  steamGames: number;
  gogGames: number;
  epicGames: number;
  /** Total fusionné : un jeu multi-plateformes ne compte qu'une fois. */
  totalGames: number;
  totalMinutes: number;
  playedGames: number;
  family: number;
  secondary: number;
}

interface SteamRow {
  steamid: string;
  name: string;
  minutes: number;
  source: string;
}

interface ExternalRow {
  steamid: string;
  platform: string;
  name: string;
  minutes: number;
}

/**
 * Fusionne les deux listes d'un membre.
 *
 * Règles (identiques au client) :
 *   - un jeu Steam ouvre la clé de son titre normalisé ;
 *   - un jeu GOG/Epic qui tombe sur la même clé ne s'ajoute pas, mais complète
 *     les heures si Steam n'en a pas (Epic est la seule à en publier) ;
 *   - sinon il compte comme un jeu de plus.
 */
export function summarize(steam: SteamRow[], external: ExternalRow[]): LibrarySummary {
  const byKey = new Map<string, { minutes: number }>();
  let totalMinutes = 0;
  let playedGames = 0;

  // Les compteurs d'origine portent sur les LIGNES, pas sur les titres : le
  // profil affiche « 853 famille · 107 secondaire » en comptant chaque jeu,
  // même si deux lignes partagent un titre.
  const family = steam.filter((game) => game.source === 'family').length;
  const secondary = steam.filter((game) => game.source === 'secondary').length;

  for (const game of steam) {
    const key = titleKey(game.name || `app-${game.steamid}`);
    if (byKey.has(key)) continue; // doublon de titre au sein de Steam
    byKey.set(key, { minutes: game.minutes });
    totalMinutes += game.minutes;
    if (game.minutes > 0) playedGames += 1;
  }

  const gogGames = external.filter((g) => g.platform === 'gog').length;
  const epicGames = external.filter((g) => g.platform === 'epic').length;

  for (const game of external) {
    const key = titleKey(game.name);
    const existing = byKey.get(key);

    if (existing) {
      // Déjà possédé sur Steam : mêmes règles que le client — les heures
      // d'Epic ne complètent que si Steam n'en donne aucune.
      if (existing.minutes === 0 && game.minutes > 0) {
        existing.minutes = game.minutes;
        totalMinutes += game.minutes;
        playedGames += 1;
      }
      continue;
    }

    byKey.set(key, { minutes: game.minutes });
    totalMinutes += game.minutes;
    if (game.minutes > 0) playedGames += 1;
  }

  return {
    steamGames: steam.length,
    gogGames,
    epicGames,
    totalGames: byKey.size,
    totalMinutes,
    playedGames,
    family,
    secondary,
  };
}

/**
 * Totaux de plusieurs membres en trois requêtes (pas une par personne).
 *
 * `steamids` : les comptes Steam à résumer. Les jeux GOG/Epic sont retrouvés
 * via le Discord relié à ce même membre.
 */
export async function getLibrarySummaries(
  steamids: string[],
): Promise<Map<string, LibrarySummary>> {
  const out = new Map<string, LibrarySummary>();
  const ids = [...new Set(steamids.filter((id) => /^\d{17}$/.test(id)))];
  if (ids.length === 0) return out;

  const db = getDb();
  const list = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

  // Les utilitaires Steam ne sont pas des jeux : ils ne comptent pas.
  const steamRows = await db.execute(sql`
    SELECT og.steamid AS steamid,
           COALESCE(gc.name, 'app-' || og.appid) AS name,
           og.playtime_forever AS minutes,
           og.source AS source
    FROM owned_games og
    LEFT JOIN game_cache gc ON gc.appid = og.appid
    WHERE og.steamid IN (${list})
      AND COALESCE(gc.is_software, false) = false
  `);

  const links = await db.execute(sql`
    SELECT steamid, discord_id FROM steam_links WHERE steamid IN (${list})
  `);

  const discordBySteam = new Map<string, string>();
  for (const row of (links.rows ?? links) as { steamid: string; discord_id: string }[]) {
    discordBySteam.set(String(row.steamid), String(row.discord_id));
  }

  const steamByDiscord = new Map<string, string>();
  for (const [steamid, discordId] of discordBySteam) steamByDiscord.set(discordId, steamid);

  const externalRows: ExternalRow[] = [];
  const discordIds = [...new Set([...discordBySteam.values()])];
  if (discordIds.length > 0) {
    const ext = await db.execute(sql`
      SELECT ea.discord_id AS discord_id,
             ea.platform AS platform,
             eg.name AS name,
             eg.minutes AS minutes
      FROM external_games eg
      JOIN external_accounts ea ON ea.id = eg.account_row_id
      WHERE ea.discord_id IN (${sql.join(
        discordIds.map((id) => sql`${id}`),
        sql`, `,
      )})
    `);

    for (const row of (ext.rows ?? ext) as {
      discord_id: string;
      platform: string;
      name: string;
      minutes: number;
    }[]) {
      const steamid = steamByDiscord.get(String(row.discord_id));
      if (!steamid) continue;
      externalRows.push({
        steamid,
        platform: String(row.platform),
        name: String(row.name ?? ''),
        minutes: Number(row.minutes ?? 0),
      });
    }
  }

  const steamByMember = new Map<string, SteamRow[]>();
  for (const row of (steamRows.rows ?? steamRows) as {
    steamid: string;
    name: string;
    minutes: number;
    source: string;
  }[]) {
    const steamid = String(row.steamid);
    const bucket = steamByMember.get(steamid) ?? [];
    bucket.push({
      steamid,
      name: String(row.name ?? ''),
      minutes: Number(row.minutes ?? 0),
      source: String(row.source ?? 'owned'),
    });
    steamByMember.set(steamid, bucket);
  }

  for (const steamid of ids) {
    out.set(
      steamid,
      summarize(
        steamByMember.get(steamid) ?? [],
        externalRows.filter((row) => row.steamid === steamid),
      ),
    );
  }

  return out;
}
