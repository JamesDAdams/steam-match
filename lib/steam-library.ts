import { getDb } from '../db/index.ts';
import {
  users,
  ownedGames,
  gameCache,
  enrichQueue,
  wishlistItems,
  playtimeDaily,
  recentPlaytime,
} from '../db/schema.ts';
import { and, eq, sql } from 'drizzle-orm';
import { getOwnedGames, getPlayerSummaries, getRecentlyPlayed, getWishlist } from './steam.ts';
import { todayInParis } from './dates.ts';

/**
 * Synchronisation des ludothèques Steam, partagée par trois appelants :
 *   - POST /api/sync (bouton « Synchroniser » du profil) ;
 *   - POST /api/steam-accounts (ajout ou resynchronisation d'un compte lié) ;
 *   - la tâche planifiée horaire, qui rafraîchit tous les comptes.
 *
 * Centraliser évite que ces trois chemins divergent : c'est exactement le genre
 * d'écart qui produit des jeux manquants ou, à l'inverse, comptés deux fois.
 */

/** Taille des lots d'écriture : une requête par jeu expirerait la fonction. */
const BATCH = 200;

export type GameSource = 'owned' | 'secondary' | 'family';

/**
 * Condition SQL d'UPSERT : garder la ligne existante seulement si son origine
 * est plus fiable que celle qu'on insère.
 *
 * Hiérarchie : `owned` (3) > `secondary` (2) > `family` (1).
 *
 * POURQUOI : le même jeu peut venir de plusieurs comptes à la fois. Un jeu
 * acheté sur le compte SECONDAIRE du membre est aussi souvent présent dans la
 * bibliothèque familiale — et l'import famille, qui arrivait après, écrasait
 * alors la ligne : origine « famille » et temps de jeu remis à 0, parce que les
 * heures d'un compte famille ne sont pas les nôtres. Résultat visible : PEAK
 * affiché « 0 h » et étiqueté « Famille » alors que le joueur y avait passé
 * 97 h sur son second compte.
 *
 * Utilisée par `absorbLibrary` (comptes liés) et par l'import de la
 * bibliothèque familiale complète (`lib/steam-family.ts`).
 */
export function keepExistingSource() {
  const existing = sql`CASE owned_games.source WHEN 'owned' THEN 3 WHEN 'secondary' THEN 2 ELSE 1 END`;
  const incoming = sql`CASE excluded.source WHEN 'owned' THEN 3 WHEN 'secondary' THEN 2 ELSE 1 END`;
  return sql`${existing} > ${incoming}`;
}

export interface LibrarySyncResult {
  gamesCount: number;
  gamesVisible: boolean;
  profileVisible: boolean;
  /** true si Steam n'a rien renvoyé (profil privé, le plus souvent). */
  empty: boolean;
}

/**
 * Synchronise le compte PRINCIPAL d'un membre.
 *
 * GetOwnedGames ne renvoie que les jeux réellement achetés : les jeux déjà
 * marqués « secondaire » ou « famille » ne sont donc jamais touchés par la
 * purge (`source = 'owned'`), sinon ils disparaîtraient à chaque passage.
 */
export async function syncOwnedLibrary(
  steamid: string,
  opts: { withWishlist?: boolean } = {},
): Promise<LibrarySyncResult> {
  const db = getDb();

  const summaries = await getPlayerSummaries([steamid]);
  const profile = summaries.get(steamid);
  const profileVisible = (profile?.visibility ?? 1) === 3;

  const { games, gamesVisible } = await getOwnedGames(steamid);
  const now = new Date();

  if (games.length === 0) {
    await db
      .update(users)
      .set({
        profileVisible,
        gamesVisible: false,
        lastSyncAt: now,
        lastSyncError:
          'Aucun jeu renvoyé. Le profil est probablement privé — passe-le en public.',
      })
      .where(eq(users.steamid, steamid));

    return { gamesCount: 0, gamesVisible: false, profileVisible, empty: true };
  }

  const valid = games.filter((g) => Number.isInteger(g.appid) && g.appid > 0);

  for (let i = 0; i < valid.length; i += BATCH) {
    const slice = valid.slice(i, i + BATCH);
    await db
      .insert(ownedGames)
      .values(
        slice.map((g) => ({
          steamid,
          appid: g.appid,
          playtimeForever: g.playtime_forever ?? 0,
          playtime2Weeks: g.playtime_2weeks ?? 0,
          source: 'owned' as const,
          sourceSteamid: null,
          lastPlayedAt: lastPlayedOf(g),
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [ownedGames.steamid, ownedGames.appid],
        set: {
          playtimeForever: sql`excluded.playtime_forever`,
          playtime2Weeks: sql`excluded.playtime_2weeks`,
          // Le jeu est désormais réellement possédé : il n'est plus
          // « secondaire » ni « famille », et n'est plus rattaché à un compte lié.
          source: sql`'owned'`,
          sourceSteamid: sql`NULL`,
          lastPlayedAt: sql`excluded.last_played_at`,
          updatedAt: now,
        },
      });
  }

  // Jeux revendus / masqués : on ne supprime QUE ceux du compte principal.
  const currentIds = valid.map((g) => g.appid);
  if (currentIds.length > 0) {
    await db.execute(sql`
      DELETE FROM owned_games
      WHERE steamid = ${steamid}
        AND source = 'owned'
        AND appid NOT IN (${sql.join(
          currentIds.map((id) => sql`${id}`),
          sql`, `,
        )})
    `);
  }

  await seedCacheAndQueue(valid.map((g) => ({ appid: g.appid, name: g.name })));

  // Relevé du cumul : c'est ce qui permettra de mesurer « joué ces N jours ».
  await recordPlaytimeSnapshots(steamid, valid);

  // Jeux récents : seule source pour les jeux partagés en famille, absents de
  // GetOwnedGames. Un échec ici ne doit pas faire échouer la synchronisation.
  await getRecentlyPlayed(steamid)
    .then((recent) => recordRecentPlaytime(steamid, recent))
    .catch((err) => {
      console.warn('[sync] jeux récents indisponibles', steamid, err?.message);
    });

  await db
    .update(users)
    .set({ profileVisible, gamesVisible, lastSyncAt: now, lastSyncError: null })
    .where(eq(users.steamid, steamid));

  return {
    gamesCount: valid.length,
    gamesVisible,
    profileVisible,
    empty: false,
  };
}

/** Jeu d'une liste collée à la main (export du script navigateur). */
export interface ImportedGame {
  appid: number;
  name?: string | null;
  /** Heures relevées sur le profil exporté. */
  hours?: number | null;
}

/** AppID plausible : les identifiants Steam tiennent tous dans cet intervalle. */
function plausibleAppid(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value < 3_000_000_000;
}

/**
 * Lit un export collé par le membre.
 *
 * Trois formats acceptés, du plus riche au plus pauvre :
 *   1. le JSON du script (`{ steamid, games: [{ appid, name, hours }] }`) ;
 *   2. un JSON maison — tableau d'objets, tableau de nombres, ou `{ games }` ;
 *   3. du texte : un jeu par ligne, `appid`, `appid<TAB>nom`, `appid;nom` ou
 *      `appid,nom`.
 *
 * On ne lève jamais d'exception sur une ligne douteuse : on l'ignore et on
 * renvoie ce qu'on a compris, pour laisser le serveur refuser proprement un
 * collage vide.
 */
export function parseGameExport(raw: string): {
  steamid: string | null;
  games: ImportedGame[];
} {
  const text = String(raw ?? '').trim();
  if (!text) return { steamid: null, games: [] };

  const push = (list: ImportedGame[], entry: ImportedGame) => {
    if (!plausibleAppid(entry.appid)) return;
    if (list.some((g) => g.appid === entry.appid)) return;
    list.push(entry);
  };

  // ── JSON ────────────────────────────────────────────────────────────
  if (text.startsWith('{') || text.startsWith('[') || text.startsWith('"')) {
    try {
      const data = JSON.parse(text);
      const list: ImportedGame[] = [];
      const steamid =
        data && !Array.isArray(data) && typeof data.steamid === 'string' && /^\d{17}$/.test(data.steamid)
          ? data.steamid
          : null;

      const source: unknown[] = Array.isArray(data)
        ? data
        : Array.isArray(data?.games)
          ? data.games
          : Array.isArray(data?.appids)
            ? data.appids
            : [];

      for (const item of source) {
        if (typeof item === 'number' || typeof item === 'string') {
          push(list, { appid: Number(item) });
        } else if (item && typeof item === 'object') {
          const g = item as any;
          push(list, {
            appid: Number(g.appid ?? g.appId ?? g.appID ?? 0),
            name: g.name ? String(g.name) : null,
            hours: Number.isFinite(Number(g.hours)) ? Number(g.hours) : null,
          });
        }
      }
      return { steamid, games: list };
    } catch {
      /* pas du JSON : on tente le texte brut */
    }
  }

  // ── Texte : une ligne par jeu, « appid » puis le nom s'il y en a un ──
  const list: ImportedGame[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // L'AppID est toujours en tête, suivi d'un espace, d'une tabulation ou
    // d'un séparateur : « 440 », « 440<TAB>Team Fortress 2 »,
    // « 440, Team Fortress 2 », « 440;12h ».
    const match = /^(\d{1,10})(?:\s*[\t;,|]\s*|\s+)?(.*)$/.exec(trimmed);
    if (!match) continue;

    const appid = Number(match[1]);
    if (!plausibleAppid(appid)) continue;

    let tail = match[2].trim();
    // Les heures ne sont reconnues que si elles sont explicites (« 12 h »,
    // « 3.5h ») : un nombre en fin de titre (« Counter-Strike 2 ») n'en est pas.
    let hours: number | null = null;
    const hoursMatch = /([\d]+(?:[.,]\d+)?)\s*(?:h|heures)$/i.exec(tail);
    if (hoursMatch) {
      hours = Number(hoursMatch[1].replace(',', '.'));
      tail = tail.slice(0, hoursMatch.index).trim();
    }

    // Séparateur orphelin en fin de ligne : « 730, Counter-Strike 2, ».
    const name = tail.replace(/[;,|]+\s*$/, '').trim();
    push(list, { appid, name: name || null, hours });
  }

  return { steamid: null, games: list };
}

/**
 * Importe une liste de jeux fournie à la main (profil privé).
 *
 * Différence avec `absorbLibrary` : Steam n'est pas interrogé, la liste vient
 * du navigateur du membre. Comme on ne peut pas savoir si l'export est complet,
 * on AJOUTE sans jamais supprimer — perdre des jeux serait pire que d'en garder
 * un de trop.
 */
export async function importGamesList(
  ownerSteamid: string,
  sourceSteamid: string,
  kind: Exclude<GameSource, 'owned'>,
  games: ImportedGame[],
): Promise<{ count: number }> {
  const db = getDb();
  const valid = games.filter((g) => plausibleAppid(g.appid));
  if (valid.length === 0) return { count: 0 };

  const now = new Date();
  const keepExisting = keepExistingSource();

  for (let i = 0; i < valid.length; i += BATCH) {
    const slice = valid.slice(i, i + BATCH);

    await db
      .insert(ownedGames)
      .values(
        slice.map((g) => ({
          steamid: ownerSteamid,
          appid: g.appid,
          // Les heures d'un compte famille ne sont pas les nôtres ; celles d'un
          // compte secondaire le sont, on les reprend quand l'export les donne.
          playtimeForever:
            kind === 'family' ? 0 : Math.max(0, Math.round((Number(g.hours) || 0) * 60)),
          playtime2Weeks: 0,
          source: kind,
          sourceSteamid,
          lastPlayedAt: null,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [ownedGames.steamid, ownedGames.appid],
        set: {
          playtimeForever: sql`CASE WHEN ${keepExisting} THEN owned_games.playtime_forever ELSE excluded.playtime_forever END`,
          playtime2Weeks: sql`CASE WHEN ${keepExisting} THEN owned_games.playtime_2weeks ELSE excluded.playtime_2weeks END`,
          source: sql`CASE WHEN ${keepExisting} THEN owned_games.source ELSE excluded.source END`,
          sourceSteamid: sql`CASE WHEN ${keepExisting} THEN owned_games.source_steamid ELSE excluded.source_steamid END`,
          updatedAt: now,
        },
      });
  }

  await seedCacheAndQueue(valid.map((g) => ({ appid: g.appid, name: g.name ?? undefined })));

  return { count: valid.length };
}

/**
 * Aspire la ludothèque d'un compte lié (secondaire ou famille) sous le compte
 * du membre, en conservant l'origine de chaque jeu.
 *
 * Les jeux déjà possédés par le compte principal gardent leur étiquette : un
 * jeu n'est jamais compté deux fois, la clé (steamid, appid) l'interdit.
 */
export async function absorbLibrary(
  ownerSteamid: string,
  linkSteamid: string,
  kind: Exclude<GameSource, 'owned'>,
): Promise<{ count: number; wishlistCount: number }> {
  const db = getDb();
  const { games, gamesVisible } = await getOwnedGames(linkSteamid);

  if (!gamesVisible) {
    throw new Error(
      'Ce profil Steam est privé : rends la liste de jeux publique (Profil → ' +
        'Modifier le profil → Confidentialité) pour pouvoir l’importer.',
    );
  }

  const now = new Date();

  // On remplace uniquement les jeux venus de CE compte : ceux du compte
  // principal ou d'un autre compte lié restent intacts.
  await db
    .delete(ownedGames)
    .where(
      and(eq(ownedGames.steamid, ownerSteamid), eq(ownedGames.sourceSteamid, linkSteamid)),
    );

  const valid = games.filter((g) => Number.isInteger(g.appid) && g.appid > 0);
  const keepExisting = keepExistingSource();

  for (let i = 0; i < valid.length; i += BATCH) {
    const slice = valid.slice(i, i + BATCH);
    await db
      .insert(ownedGames)
      .values(
        slice.map((g) => ({
          steamid: ownerSteamid,
          appid: g.appid,
          // Le temps de jeu d'un compte FAMILLE appartient à quelqu'un d'autre :
          // le reprendre gonflerait les statistiques du membre (heures jouées,
          // « joués récemment », styles de jeu). On ne garde que les jeux.
          playtimeForever: kind === 'family' ? 0 : (g.playtime_forever ?? 0),
          playtime2Weeks: kind === 'family' ? 0 : (g.playtime_2weeks ?? 0),
          source: kind,
          sourceSteamid: linkSteamid,
          lastPlayedAt: lastPlayedOf(g),
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [ownedGames.steamid, ownedGames.appid],
        set: {
          // La ligne la plus fiable gagne (voir `keepExisting` plus haut) :
          // un jeu possédé garde son temps de jeu, un jeu du compte
          // secondaire garde ses heures face à l'import famille.
          playtimeForever: sql`CASE WHEN ${keepExisting} THEN owned_games.playtime_forever ELSE excluded.playtime_forever END`,
          playtime2Weeks: sql`CASE WHEN ${keepExisting} THEN owned_games.playtime_2weeks ELSE excluded.playtime_2weeks END`,
          source: sql`CASE WHEN ${keepExisting} THEN owned_games.source ELSE excluded.source END`,
          sourceSteamid: sql`CASE WHEN ${keepExisting} THEN owned_games.source_steamid ELSE excluded.source_steamid END`,
          // Le dernier lancement se cumule : GREATEST ignore les NULL.
          lastPlayedAt: sql`GREATEST(owned_games.last_played_at, excluded.last_played_at)`,
          updatedAt: now,
        },
      });
  }

  await seedCacheAndQueue(valid.map((g) => ({ appid: g.appid, name: g.name })));

  // Un compte FAMILLE ne nous appartient pas : son temps de jeu appartient à
  // quelqu'un d'autre, on ne l'enregistre donc pas dans l'historique.
  if (kind === 'secondary') {
    await recordPlaytimeSnapshots(linkSteamid, valid);
    await getRecentlyPlayed(linkSteamid)
      .then((recent) => recordRecentPlaytime(linkSteamid, recent))
      .catch((err) => {
        console.warn('[sync] jeux récents indisponibles', linkSteamid, err?.message);
      });
  }

  // Wishlist : uniquement celle d'un compte SECONDAIRE. Celle d'un compte
  // famille appartient à un autre joueur — l'agréger fausserait les envies du
  // membre.
  let wishlistCount = 0;
  if (kind === 'secondary') {
    wishlistCount = await syncLinkedWishlist(ownerSteamid, linkSteamid);
  }

  return { count: valid.length, wishlistCount };
}

/**
 * Importe la wishlist d'un compte secondaire sous le membre.
 *
 * La suppression est bornée à `source_steamid` pour ne pas effacer les souhaits
 * du compte principal, qui vivent dans la même table.
 */
async function syncLinkedWishlist(
  ownerSteamid: string,
  linkSteamid: string,
): Promise<number> {
  const db = getDb();
  const wishlist = await getWishlist(linkSteamid);
  if (!wishlist.wishlistVisible || wishlist.items.length === 0) {
    // Wishlist retirée côté Steam : on nettoie ce que ce compte avait apporté.
    await db
      .delete(wishlistItems)
      .where(
        and(
          eq(wishlistItems.steamid, ownerSteamid),
          eq(wishlistItems.sourceSteamid, linkSteamid),
        ),
      );
    return 0;
  }

  const now = new Date();

  for (let i = 0; i < wishlist.items.length; i += BATCH) {
    const slice = wishlist.items.slice(i, i + BATCH);
    await db
      .insert(wishlistItems)
      .values(
        slice.map((w) => ({
          steamid: ownerSteamid,
          appid: w.appid,
          priority: w.priority,
          sourceSteamid: linkSteamid,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [wishlistItems.steamid, wishlistItems.appid],
        set: {
          priority: sql`excluded.priority`,
          sourceSteamid: sql`COALESCE(wishlist_items.source_steamid, excluded.source_steamid)`,
          updatedAt: now,
        },
      });
  }

  // Chaque souhait doit avoir une ligne de cache, sinon l'interface affiche
  // « App 12345 » et le worker d'enrichissement ne peut jamais le traiter
  // (il travaille sur game_cache, pas sur wishlist_items). C'est l'oubli qui
  // a laissé 148 souhaits bloqués en « identification ».
  await seedWishlistCache(wishlist.items.map((w) => w.appid));

  await db.execute(sql`
    DELETE FROM wishlist_items
    WHERE steamid = ${ownerSteamid}
      AND source_steamid = ${linkSteamid}
      AND appid NOT IN (${sql.join(
        wishlist.items.map((w) => sql`${w.appid}`),
        sql`, `,
      )})
  `);

  return wishlist.items.length;
}

/**
 * Crée les lignes de cache manquantes pour des jeux souhaités, avec un nom
 * provisoire, et les met en file d'enrichissement.
 */
export async function seedWishlistCache(appids: number[]): Promise<void> {
  if (appids.length === 0) return;
  const db = getDb();

  for (let i = 0; i < appids.length; i += BATCH) {
    const slice = appids.slice(i, i + BATCH);
    await db
      .insert(gameCache)
      .values(slice.map((appid) => ({ appid, name: `App ${appid}` })))
      .onConflictDoNothing();
    await db
      .insert(enrichQueue)
      .values(slice.map((appid) => ({ appid, priority: 2 })))
      .onConflictDoNothing();
  }
}

/** Remplit le cache de noms et met les jeux inconnus en file d'enrichissement. */
async function seedCacheAndQueue(apps: { appid: number; name?: string }[]) {
  const db = getDb();
  const named = apps.filter((a) => Boolean(a.name));

  for (let i = 0; i < named.length; i += BATCH) {
    const slice = named.slice(i, i + BATCH);
    await db
      .insert(gameCache)
      .values(slice.map((a) => ({ appid: a.appid, name: a.name as string })))
      .onConflictDoNothing();
  }

  for (let i = 0; i < apps.length; i += BATCH) {
    const slice = apps.slice(i, i + BATCH);
    await db
      .insert(enrichQueue)
      .values(slice.map((a) => ({ appid: a.appid, priority: 1 })))
      .onConflictDoNothing();
  }
}

/** Horodatage Unix (rtime_last_played) → Date, ou null si jamais lancé. */
function lastPlayedOf(g: { rtime_last_played?: number }): Date | null {
  const t = Number(g.rtime_last_played ?? 0);
  return Number.isFinite(t) && t > 0 ? new Date(t * 1000) : null;
}

/** Taille des lots : 500 jeux tiennent dans une requête, 5000 non. */
const SNAPSHOT_BATCH = 120;

/**
 * Enregistre les jeux lancés ces deux dernières semaines (temps de jeu réel).
 *
 * Ce que GetOwnedGames ne dit pas : un jeu EMPRUNTÉ à une bibliothèque
 * familiale n'y figure pas, alors qu'il apparaît dans « jeux récents » avec le
 * temps de jeu du joueur. C'est donc la seule façon de créditer la bonne
 * personne — et de faire remonter le jeu dans « Jeux en commun » et le récap'.
 *
 * On en profite pour relever le cumul du jour : la mesure par différence
 * (lib/recap.ts) devient exacte dès le lendemain, même pour ces jeux partagés.
 */
export async function recordRecentPlaytime(
  steamid: string,
  games: { appid: number; playtime_forever?: number; playtime_2weeks?: number }[],
): Promise<void> {
  const valid = games.filter((g) => Number.isInteger(g.appid) && g.appid > 0);
  if (valid.length === 0) return;

  const db = getDb();
  const now = new Date();

  for (let i = 0; i < valid.length; i += BATCH) {
    const slice = valid.slice(i, i + BATCH);
    await db
      .insert(recentPlaytime)
      .values(
        slice.map((g) => ({
          steamid,
          appid: g.appid,
          minutes2Weeks: Math.max(0, g.playtime_2weeks ?? 0),
          minutesForever: Math.max(0, g.playtime_forever ?? 0),
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [recentPlaytime.steamid, recentPlaytime.appid],
        set: {
          minutes2Weeks: sql`excluded.minutes_2weeks`,
          minutesForever: sql`excluded.minutes_forever`,
          updatedAt: now,
        },
      });
  }

  await recordPlaytimeSnapshots(steamid, valid);

  // Un jeu qui n'est plus « récent » depuis un mois n'a plus rien à dire au
  // récap' (fenêtre maximale : 30 jours).
  await db.execute(sql`DELETE FROM recent_playtime WHERE updated_at < now() - interval '30 days'`);
}

/**
 * Relève le cumul de temps de jeu du jour pour un compte Steam.
 *
 * Steam ne donne que `playtime_forever` (cumul depuis toujours) et
 * `playtime_2weeks` (14 jours, jamais 7). Pour répondre à « les plus joués des
 * 7 derniers jours », on enregistre le cumul chaque jour et on soustrait.
 *
 * On ne garde que les jeux déjà lancés au moins une fois : les autres ne
 * bougeront jamais et n'ont aucun intérêt pour le récap'.
 *
 * `minutes_min` garde la PREMIÈRE valeur vue dans la journée : c'est la base
 * de calcul d'une fenêtre qui commence ce jour-là. `minutes_max` garde la
 * dernière, et l'écart entre les deux prouve qu'on y a joué ce jour-là.
 */
export async function recordPlaytimeSnapshots(
  steamid: string,
  games: { appid: number; playtime_forever?: number }[],
): Promise<void> {
  const rows = games.filter(
    (g) => Number.isInteger(g.appid) && g.appid > 0 && (g.playtime_forever ?? 0) > 0,
  );
  if (rows.length === 0) return;

  const db = getDb();
  const day = todayInParis();

  for (let i = 0; i < rows.length; i += SNAPSHOT_BATCH) {
    const slice = rows.slice(i, i + SNAPSHOT_BATCH);
    const values = slice.map(
      (g) =>
        sql`(${steamid}, ${g.appid}, CAST(${day} AS date), ${g.playtime_forever ?? 0}, ${
          g.playtime_forever ?? 0
        })`,
    );

    await db.execute(sql`
      INSERT INTO playtime_daily (steamid, appid, day, minutes_min, minutes_max)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT (steamid, appid, day) DO UPDATE SET
        minutes_min = LEAST(playtime_daily.minutes_min, EXCLUDED.minutes_min),
        minutes_max = GREATEST(playtime_daily.minutes_max, EXCLUDED.minutes_max),
        updated_at = now()
    `);
  }

  // Le récap' ne dépasse pas 30 jours : 120 jours d'historique suffisent.
  await db.execute(sql`DELETE FROM playtime_daily WHERE day < CURRENT_DATE - 120`);
}
