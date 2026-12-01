import { getDb } from '../db/index.ts';
import {
  ownedGames,
  gameCache,
  enrichQueue,
  steamFamilyTokens,
} from '../db/schema.ts';
import { eq, sql } from 'drizzle-orm';
import { rateLimitedFetch } from './rate-limit.ts';
import { keepExistingSource } from './steam-library.ts';

/**
 * Bibliothèque familiale COMPLÈTE, à partir d'un jeton de session Steam.
 *
 * ── Le problème ────────────────────────────────────────────────────────
 * `IPlayerService/GetOwnedGames` ne liste que les jeux achetés par un compte,
 * et il faut que ce compte ait un profil public ET « Détails du jeu » visible.
 * Un proche qui garde son profil privé est donc impossible à importer, même
 * en déclarant son compte à la main.
 *
 * ── La sortie ──────────────────────────────────────────────────────────
 * `IFamilyGroupsService/GetSharedLibraryApps` renvoie la bibliothèque partagée
 * du groupe familial, **telle que la voit un membre** : les jeux du proche y
 * figurent, avec le propriétaire de chacun, sans que son profil cesse d'être
 * privé. Seule contrainte : l'appel exige un `access_token` de session
 * navigateur (la clé Web API renvoie 401 — vérifié).
 *
 * Le membre colle donc son jeton `webapi_token` (page Steam, ~24 h). Avec le
 * cookie `steamRefresh_steam` en plus, l'accès se renouvelle tout seul et il
 * n'a rien à refaire. Ces jetons ne permettent QUE de lire : pas d'achat, pas
 * de connexion au compte.
 *
 * ── Ce qu'on importe ───────────────────────────────────────────────────
 * Uniquement la POSSESSION (`source = 'family'`), jamais les heures : le temps
 * de jeu d'une bibliothèque familiale appartient au propriétaire du jeu, pas au
 * membre (même règle que `absorbLibrary`). Les heures réellement jouées par le
 * membre arrivent par `recent_playtime`, quand il lance le jeu.
 */

const API = 'https://api.steampowered.com';
const LOGIN = 'https://login.steampowered.com';

/** Taille des lots, comme dans `steam-library.ts`. */
const BATCH = 200;

export interface TokenClaims {
  /** SteamID64 du compte auquel appartient le jeton. */
  steamid: string | null;
  expiresAt: Date | null;
  expired: boolean;
}

/**
 * Nettoie ce que le membre colle.
 *
 * On accepte trois formes, parce que la plus simple à obtenir n'est pas la plus
 * connue :
 *   - le jeton brut (`eyJ…`) ;
 *   - une URL d'appel complète copiée depuis l'onglet Réseau, qui contient
 *     `?access_token=…` — c'est LA méthode fiable, la requête
 *     `GetSharedLibraryApps` de la page Steam est toujours là ;
 *   - une valeur entre guillemets (copiée depuis du JSON).
 */
export function normalizeTokenInput(raw: string): string {
  let value = String(raw ?? '').trim().replace(/^["']|["']$/g, '');

  const fromUrl = /[?&]access_token=([^&\s"']+)/.exec(value);
  if (fromUrl) value = decodeURIComponent(fromUrl[1]);

  return value.replace(/^["']|["']$/g, '').trim();
}

/** Décode le JWT sans vérifier la signature : on ne fait que lire `sub` / `exp`. */
export function decodeWebapiToken(raw: string): TokenClaims {
  const token = normalizeTokenInput(raw);
  const parts = token.split('.');
  if (parts.length !== 3) return { steamid: null, expiresAt: null, expired: true };

  try {
    const payload = parts[1] + '='.repeat((4 - (parts[1].length % 4)) % 4);
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    const expiresAt = claims.exp ? new Date(claims.exp * 1000) : null;
    return {
      steamid: claims.sub ? String(claims.sub) : null,
      expiresAt,
      expired: Boolean(expiresAt && expiresAt.getTime() <= Date.now()),
    };
  } catch {
    return { steamid: null, expiresAt: null, expired: true };
  }
}

/** Le jeton n'est pas un JWT exploitable : on le refuse tout de suite. */
export function assertUsableToken(raw: string, expectedSteamid: string): TokenClaims {
  const token = normalizeTokenInput(raw);
  if (!token) throw new Error('Jeton vide.');

  const claims = decodeWebapiToken(token);
  if (!claims.steamid) {
    throw new Error(
      'Ce jeton n’a pas l’air valide. Copie la valeur de webapi_token telle quelle, ' +
        'sans guillemets ni espaces.',
    );
  }
  if (claims.steamid !== expectedSteamid) {
    throw new Error(
      'Ce jeton appartient à un autre compte Steam que le tien. Connecte-toi avec ' +
        'ton compte principal et récupère le jeton sur cette session.',
    );
  }
  return claims;
}

/* ─────────────────────────── Appels Steam ─────────────────────────── */

interface FamilyGroupInfo {
  groupId: string;
  name: string | null;
  members: string[];
}

async function steamGetJson(url: string): Promise<any> {
  const res = await rateLimitedFetch(url, { signal: AbortSignal.timeout(15_000) });
  if (res.status === 401 || res.status === 403) {
    // Message directement affichable : c'est le cas le plus fréquent.
    throw Object.assign(
      new Error(
        'Steam a refusé le jeton (expiré ou session fermée). Récupère-en un nouveau sur ' +
          'store.steampowered.com puis colle-le dans « Toute la bibliothèque familiale ».',
      ),
      { code: 'JETON_EXPIRE' },
    );
  }
  if (!res.ok) throw new Error(`Steam a répondu ${res.status}.`);
  return res.json();
}

export async function getFamilyGroup(
  accessToken: string,
  steamid: string,
): Promise<FamilyGroupInfo> {
  const params = new URLSearchParams({
    access_token: accessToken,
    steamid,
    include_family_group_response: 'true',
  });
  const json = await steamGetJson(
    `${API}/IFamilyGroupsService/GetFamilyGroupForUser/v1/?${params}`,
  );
  const response = json?.response ?? {};

  if (response.is_not_member_of_any_group || !response.family_groupid) {
    throw new Error(
      'Ce compte n’est dans aucun groupe familial Steam : il n’y a donc rien à importer.',
    );
  }

  const group = response.family_group ?? {};
  const members = Array.isArray(group.members)
    ? group.members.map((m: any) => String(m?.steamid ?? '')).filter(Boolean)
    : [];

  return {
    groupId: String(response.family_groupid),
    name: group.name ? String(group.name) : null,
    members,
  };
}

export interface SharedApp {
  appid: number;
  name: string;
  ownerSteamid: string | null;
}

/**
 * Jeux partagés du groupe (les jeux du membre lui-même sont exclus : ils sont
 * déjà là par `GetOwnedGames`, et en meilleure qualité).
 */
export async function fetchSharedApps(
  accessToken: string,
  groupId: string,
): Promise<SharedApp[]> {
  const params = new URLSearchParams({
    access_token: accessToken,
    family_groupid: groupId,
    include_own: 'false',
    include_excluded: 'false',
    include_non_games: 'false',
    language: 'french',
    max_apps: '5000',
  });
  const json = await steamGetJson(
    `${API}/IFamilyGroupsService/GetSharedLibraryApps/v1/?${params}`,
  );

  const apps: any[] = Array.isArray(json?.response?.apps) ? json.response.apps : [];

  return apps
    .filter((a) => Number(a?.appid) > 0 && Number(a?.exclude_reason ?? 0) === 0)
    .map((a) => {
      const owners: string[] = Array.isArray(a?.owner_steamids)
        ? a.owner_steamids.map((o: any) => String(o))
        : [];
      return {
        appid: Number(a.appid),
        name: String(a?.name ?? ''),
        ownerSteamid: owners[0] ?? null,
      };
    });
}

/* ─────────────────────────── Renouvellement ─────────────────────────── */

/**
 * Échange le cookie `steamRefresh_steam` contre un nouvel `access_token`.
 *
 * Steam fait tourner le jeton de rafraîchissement à chaque échange : l'appelant
 * doit réenregistrer celui qui revient, sinon le suivant échoue.
 * Renvoie `null` si Steam refuse (mot de passe changé, session fermée…).
 */
export async function refreshAccessToken(
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken: string | null } | null> {
  if (!refreshToken) return null;

  try {
    const res = await rateLimitedFetch(`${LOGIN}/jwt/ajaxrefresh`, {
      method: 'POST',
      headers: {
        // Steam refuse (403) une requête sans en-têtes de navigateur.
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Origin: 'https://store.steampowered.com',
        Referer: 'https://store.steampowered.com/',
        Accept: 'application/json, text/plain, */*',
        Cookie: `steamRefresh_steam=${refreshToken}`,
      },
      signal: AbortSignal.timeout(12_000),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as {
      success?: boolean;
      access_token?: string;
      refresh_token?: string;
      error?: number;
    };
    if (!json.success || !json.access_token) return null;

    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
    };
  } catch {
    return null;
  }
}

/* ─────────────────────────── Import ─────────────────────────── */

export interface FamilyImportResult {
  gamesCount: number;
  familyName: string | null;
  memberCount: number;
  familyGroupId: string;
  /** Vrai si l'accès a été renouvelé avec le jeton de rafraîchissement. */
  refreshed: boolean;
}

/**
 * Importe la bibliothèque familiale complète d'un membre.
 *
 * Suppose que la ligne `steam_family_tokens` existe. Les lignes `owned` et
 * `secondary` ne sont jamais écrasées (voir `keepExistingSource`).
 */
export async function importFamilyLibrary(
  memberSteamid: string,
): Promise<FamilyImportResult> {
  const db = getDb();

  const [row] = await db
    .select()
    .from(steamFamilyTokens)
    .where(eq(steamFamilyTokens.steamid, memberSteamid))
    .limit(1);

  if (!row) throw new Error('Aucun jeton Steam enregistré pour ce compte.');

  let accessToken = row.accessToken;
  let refreshed = false;
  const expired = row.accessExpiresAt
    ? row.accessExpiresAt.getTime() <= Date.now()
    : false;

  // Jeton expiré (ou refusé plus bas) : on tente le renouvellement silencieux.
  if (expired && row.refreshToken) {
    const renewed = await refreshAccessToken(row.refreshToken);
    if (renewed) {
      accessToken = renewed.accessToken;
      refreshed = true;
      await db
        .update(steamFamilyTokens)
        .set({
          accessToken: renewed.accessToken,
          refreshToken: renewed.refreshToken ?? row.refreshToken,
          accessExpiresAt: decodeWebapiToken(renewed.accessToken).expiresAt,
          updatedAt: new Date(),
        })
        .where(eq(steamFamilyTokens.steamid, memberSteamid));
    }
  }

  const runWithToken = async (token: string) => {
    const group = await getFamilyGroup(token, memberSteamid);
    const apps = await fetchSharedApps(token, group.groupId);
    return { group, apps };
  };

  let imported: { group: FamilyGroupInfo; apps: SharedApp[] };

  try {
    imported = await runWithToken(accessToken);
  } catch (err: any) {
    // Second essai : le jeton a pu expirer sans que `exp` le dise.
    const renewable =
      row.refreshToken && !refreshed ? await refreshAccessToken(row.refreshToken) : null;
    if (!renewable) throw err;

    await db
      .update(steamFamilyTokens)
      .set({
        accessToken: renewable.accessToken,
        refreshToken: renewable.refreshToken ?? row.refreshToken,
        accessExpiresAt: decodeWebapiToken(renewable.accessToken).expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(steamFamilyTokens.steamid, memberSteamid));

    accessToken = renewable.accessToken;
    refreshed = true;
    imported = await runWithToken(accessToken);
  }

  const { group, apps } = imported;

  const now = new Date();
  const keepExisting = keepExistingSource();

  for (let i = 0; i < apps.length; i += BATCH) {
    const slice = apps.slice(i, i + BATCH);

    await db
      .insert(ownedGames)
      .values(
        slice.map((a) => ({
          steamid: memberSteamid,
          appid: a.appid,
          // Les heures d'une bibliothèque familiale ne sont pas les nôtres.
          playtimeForever: 0,
          playtime2Weeks: 0,
          source: 'family' as const,
          sourceSteamid: a.ownerSteamid,
          lastPlayedAt: null,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [ownedGames.steamid, ownedGames.appid],
        set: {
          // Un jeu possédé ou venu du compte secondaire garde tout.
          playtimeForever: sql`CASE WHEN ${keepExisting} THEN owned_games.playtime_forever ELSE excluded.playtime_forever END`,
          playtime2Weeks: sql`CASE WHEN ${keepExisting} THEN owned_games.playtime_2weeks ELSE excluded.playtime_2weeks END`,
          source: sql`CASE WHEN ${keepExisting} THEN owned_games.source ELSE excluded.source END`,
          sourceSteamid: sql`CASE WHEN ${keepExisting} THEN owned_games.source_steamid ELSE excluded.source_steamid END`,
          lastPlayedAt: sql`CASE WHEN ${keepExisting} THEN owned_games.last_played_at ELSE excluded.last_played_at END`,
          updatedAt: now,
        },
      });
  }

  // Le groupe a pu perdre des jeux (départ d'un membre, jeu retiré du
  // partage) : on retire ceux qui ne sont plus proposés. La liste complète
  // tient dans une seule requête (~1 000 identifiants) : surtout PAS un
  // `NOT IN` par lot, qui supprimerait les jeux des autres lots.
  if (apps.length > 0) {
    await db.execute(sql`
      DELETE FROM owned_games
      WHERE steamid = ${memberSteamid}
        AND source = 'family'
        AND appid NOT IN (${sql.join(
          apps.map((a) => sql`${a.appid}`),
          sql`, `,
        )})
    `);
  }

  await seedFamilyCache(apps);

  await db
    .update(steamFamilyTokens)
    .set({
      accessToken,
      familyGroupId: group.groupId,
      familyName: group.name,
      memberCount: group.members.length,
      gamesCount: apps.length,
      lastSyncedAt: now,
      lastError: null,
      updatedAt: now,
    })
    .where(eq(steamFamilyTokens.steamid, memberSteamid));

  return {
    gamesCount: apps.length,
    familyName: group.name,
    memberCount: group.members.length,
    familyGroupId: group.groupId,
    refreshed,
  };
}

/** Crée les lignes de cache manquantes (nom réel fourni par Steam) + file d'enrichissement. */
async function seedFamilyCache(apps: SharedApp[]): Promise<void> {
  const db = getDb();

  for (let i = 0; i < apps.length; i += BATCH) {
    const slice = apps.slice(i, i + BATCH);

    const named = slice.filter((a) => a.name);
    if (named.length > 0) {
      await db
        .insert(gameCache)
        .values(named.map((a) => ({ appid: a.appid, name: a.name })))
        .onConflictDoNothing();
    }

    await db
      .insert(enrichQueue)
      .values(slice.map((a) => ({ appid: a.appid, priority: 2 })))
      .onConflictDoNothing();
  }
}

/** Enregistre l'erreur sur la ligne du jeton, sans masquer l'exception. */
export async function recordFamilyError(steamid: string, message: string) {
  await getDb()
    .update(steamFamilyTokens)
    .set({ lastError: message.slice(0, 400), updatedAt: new Date() })
    .where(eq(steamFamilyTokens.steamid, steamid));
}
