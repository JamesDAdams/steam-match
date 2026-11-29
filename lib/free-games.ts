import { getDb } from '../db/index.ts';
import { freeGamesCache } from '../db/schema.ts';
import { getSettings, updateSettings } from './settings.ts';
import { eq, sql } from 'drizzle-orm';
import { rateLimitedFetch } from './rate-limit.ts';

/**
 * Jeux actuellement gratuits sur Steam, Epic et GOG.
 *
 * POURQUOI PLUSIEURS SOURCES
 * --------------------------
 * Aucun des trois magasins ne publie d'API « jeux gratuits » utilisable :
 *   - Epic expose bien le flux de son store (`freeGamesPromotions`), y compris
 *     la promotion de la semaine prochaine — c'est la source la plus fiable,
 *     mais elle ne couvre qu'Epic ;
 *   - Steam n'a rien : une promo « 100 % » n'apparaît que dans la recherche du
 *     store, mêlée aux jeux gratuits par nature. On la demande donc filtrée
 *     (`maxprice=free` + `specials=1`), ce qui ne laisse que les vraies promos ;
 *   - GOG ne liste ses cadeaux que sur ses pages, et sa recherche a changé
 *     d'URL sans prévenir.
 * D'où l'agrégateur GamerPower (gratuit, sans clé), qui recense justement les
 * giveaways Steam / Epic / GOG avec leur date de fin, complété par CheapShark
 * (dont la documentation demande de se présenter avec un User-Agent).
 *
 * Chaque source est appelée en parallèle et peut échouer seule : une panne de
 * GamerPower ne doit pas vider la page. Le résultat est mis en cache 10 minutes
 * en base — une page consultée par 30 membres ne doit pas déclencher 180 appels.
 */

export type FreeGameStore = 'steam' | 'epic' | 'gog';

/** « store » = ajouté à la bibliothèque ; « key » = clé à récupérer ailleurs. */
export type FreeGameKind = 'store' | 'key';

export interface FreeGame {
  /** Identifiant stable (source + identifiant d'origine). */
  id: string;
  title: string;
  store: FreeGameStore;
  kind: FreeGameKind;
  /** Page où récupérer le jeu. */
  url: string;
  imageUrl: string | null;
  description: string | null;
  /** Valeur habituelle du jeu, déjà formatée (« 14,99 € »). */
  worth: string | null;
  /** Fin de l'offre (ISO), null si inconnue ou permanente. */
  endsAt: string | null;
  /** D'où vient l'information (affiché en bas de page). */
  source: string;
}

export interface UpcomingFreeGame {
  title: string;
  store: FreeGameStore;
  imageUrl: string | null;
  description: string | null;
  startsAt: string | null;
  endsAt: string | null;
  url: string;
}

export interface FreeGamesPayload {
  games: FreeGame[];
  upcoming: UpcomingFreeGame[];
  fetchedAt: string;
  /** État de chaque source : permet d'expliquer une liste incomplète. */
  sources: { name: string; ok: boolean; count: number; error?: string }[];
}

export interface FreeGamesResult extends FreeGamesPayload {
  /** Vrai si la réponse vient du cache. */
  cached: boolean;
  /** Vrai si le cache a servi faute d'avoir pu rafraîchir. */
  stale: boolean;
}

/** Valeurs par défaut : une fois par jour, à 6 h (réglable dans l'admin). */
const DEFAULT_REFRESH_HOURS = 24;
const DEFAULT_REFRESH_HOUR = 6;

/** Mémoire du processus : évite un aller-retour en base à chaque visite. */
let memo: { at: number; payload: FreeGamesPayload } | null = null;

const UA = 'LeBastionDesGamers/1.0 (+https://lbdg.eu)';
const TIMEOUT_MS = 8_000;

/* ─────────────────────────── Utilitaires ─────────────────────────── */

function cleanText(input: string | null | undefined, max = 280): string | null {
  if (!input) return null;
  const text = String(input)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * Clé de comparaison d'un titre.
 *
 * Les agrégateurs ajoutent des suffixes au titre du jeu (« (Epic Games)
 * Giveaway », « (Steam) Key Giveaway »). Sans les retirer, le même jeu
 * apparaîtrait deux fois — une fois via Epic, une fois via GamerPower.
 */
function titleKey(title: string): string {
  return String(title)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    // « Part 2 » chez l'un, « Part II » chez l'autre : sans cette
    // normalisation, le même jeu apparaissait deux fois dans la liste.
    .replace(/\biii\b/g, '3')
    .replace(/\bii\b/g, '2')
    .replace(/\biv\b/g, '4')
    .replace(/\bvi\b/g, '6')
    .replace(/[^a-z0-9]+/g, '');
}

function cleanTitle(title: string): string {
  return String(title)
    .replace(/\s*\((?:Epic Games(?: Store)?|Steam|GOG(?:\.com)?|itch\.io|DRM-Free)\)/gi, '')
    .replace(/\s*[-–—:]?\s*(?:Steam\s+)?(?:Key\s+)?Giveaway\b/gi, '')
    .replace(/\s*\((?:cle|clé)\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** « $14.99 » → « 14,99 $ » (les montants restent dans leur devise d'origine). */
function formatWorth(worth: string | null | undefined): string | null {
  if (!worth) return null;
  const raw = String(worth).trim();
  const dollars = /^\$([\d.,]+)$/.exec(raw);
  if (dollars) return `${dollars[1].replace('.', ',').replace(/,(\d{2})$/, ',$1')} $`;
  const euros = /^€([\d.,]+)$/.exec(raw);
  if (euros) return `${euros[1].replace('.', ',')} €`;
  return raw === 'N/A' ? null : raw;
}

/** Date GamerPower « 2026-12-03 23:59:00 » (UTC) → ISO. */
function parseAggregatorDate(value: string | null | undefined): string | null {
  if (!value || value === 'N/A') return null;
  const parsed = Date.parse(`${String(value).trim().replace(' ', 'T')}Z`);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function isExpired(endsAt: string | null): boolean {
  return Boolean(endsAt && Date.parse(endsAt) < Date.now());
}

async function getJson<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await rateLimitedFetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${new URL(url).host}`);
  return (await res.json()) as T;
}

async function getText(url: string): Promise<string> {
  const res = await rateLimitedFetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'Chrome/131.0 Safari/537.36',
      'Accept-Language': 'fr-FR,fr;q=0.9',
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${new URL(url).host}`);
  return res.text();
}

/* ───────────────────────── Epic (source officielle) ──────────────── */

const EPIC_FREE_URL =
  'https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions' +
  '?locale=fr-FR&country=FR&allowCountries=FR';

interface EpicOffer {
  title?: string;
  description?: string;
  productSlug?: string | null;
  urlSlug?: string | null;
  catalogNs?: { mappings?: { pageSlug?: string }[] };
  keyImages?: { type?: string; url?: string }[];
  offerMappings?: { pageSlug?: string }[];
  price?: {
    totalPrice?: {
      originalPrice?: number;
      discountPrice?: number;
      currencyCode?: string;
      fmtPrice?: { originalPrice?: string };
    };
  };
  promotions?: {
    promotionalOffers?: { promotionalOffers?: EpicPromo[] }[];
    upcomingPromotionalOffers?: { promotionalOffers?: EpicPromo[] }[];
  };
}

interface EpicPromo {
  startDate?: string;
  endDate?: string;
  discountSetting?: { discountPercentage?: number };
}

const EPIC_IMAGE_PREFERENCE = ['OfferImageWide', 'DieselGameBoxWide', 'Thumbnail', 'OfferImageTall'];

function epicImage(offer: EpicOffer): string | null {
  const images = offer.keyImages ?? [];
  for (const wanted of EPIC_IMAGE_PREFERENCE) {
    const found = images.find((i) => i.type === wanted && i.url);
    if (found?.url) return found.url;
  }
  return images.find((i) => i.url)?.url ?? null;
}

/**
 * Slug de la fiche Epic.
 *
 * `urlSlug` est un simple identifiant hexadécimal (« 3435439bd898… ») : l'URL
 * fonctionne mais n'a aucun sens. Les `mappings` donnent le vrai slug
 * (« bread-and-fred-1db362 »), c'est donc eux qu'on préfère.
 */
function epicSlug(offer: EpicOffer): string | null {
  return (
    offer.offerMappings?.find((m) => m.pageSlug)?.pageSlug ??
    offer.catalogNs?.mappings?.find((m) => m.pageSlug)?.pageSlug ??
    offer.productSlug ??
    offer.urlSlug ??
    null
  );
}

/** Prix Epic : on préfère le montant déjà mis en forme par Epic (devise locale). */
function epicWorth(offer: EpicOffer): string | null {
  const price = offer.price?.totalPrice;
  const formatted = price?.fmtPrice?.originalPrice ?? null;
  if (formatted) return formatted.replace(/\u00a0/g, ' ').trim();
  const cents = Number(price?.originalPrice ?? 0);
  return cents > 0 ? euros(cents) : null;
}

/**
 * Promotions à 100 % d'Epic.
 *
 * ATTENTION : un jeu déjà gratuit (free-to-play) porte aussi une remise à 0 %.
 * Sans la condition `originalPrice > 0`, la page annoncerait « Firestone » ou
 * « Fortnite » comme des cadeaux de la semaine.
 */
async function fetchEpic(): Promise<{ current: FreeGame[]; upcoming: UpcomingFreeGame[] }> {
  const data = await getJson<{
    data?: { Catalog?: { searchStore?: { elements?: EpicOffer[] } } };
  }>(EPIC_FREE_URL);

  const elements = data.data?.Catalog?.searchStore?.elements ?? [];
  const current: FreeGame[] = [];
  const upcoming: UpcomingFreeGame[] = [];

  for (const offer of elements) {
    const title = offer.title;
    if (!title) continue;

    const original = Number(offer.price?.totalPrice?.originalPrice ?? 0);
    const slug = epicSlug(offer);
    const url = slug ? `https://store.epicgames.com/fr/p/${slug}` : 'https://store.epicgames.com/fr/free-games';
    const imageUrl = epicImage(offer);

    for (const group of offer.promotions?.promotionalOffers ?? []) {
      for (const promo of group.promotionalOffers ?? []) {
        if (promo.discountSetting?.discountPercentage !== 0) continue;
        if (original <= 0) continue; // déjà gratuit : ce n'est pas une offre
        current.push({
          id: `epic:${slug ?? title}`,
          title,
          store: 'epic',
          kind: 'store',
          url,
          imageUrl,
          description: cleanText(offer.description),
          worth: epicWorth(offer),
          endsAt: promo.endDate ?? null,
          source: 'Epic Games Store',
        });
      }
    }

    for (const group of offer.promotions?.upcomingPromotionalOffers ?? []) {
      for (const promo of group.promotionalOffers ?? []) {
        if (promo.discountSetting?.discountPercentage !== 0) continue;
        if (original <= 0) continue;
        upcoming.push({
          title,
          store: 'epic',
          imageUrl,
          description: cleanText(offer.description),
          startsAt: promo.startDate ?? null,
          endsAt: promo.endDate ?? null,
          url,
        });
      }
    }
  }

  return { current: dedupe(current), upcoming };
}

/** Prix Epic en centimes → « 14,99 € ». */
function euros(cents: number): string {
  return `${(cents / 100).toFixed(2).replace('.', ',')} €`;
}

/* ──────────────────────── Steam (promos 100 %) ───────────────────── */

/**
 * Recherche Steam filtrée : prix « gratuit » ET promotion en cours.
 *
 * L'union des deux filtres ne laisse que les promotions à −100 %, c'est-à-dire
 * les « jeux gratuits à conserver » (free to keep). Les jeux gratuits par
 * nature (Counter-Strike, Warframe…) n'ont pas de promotion : ils sont exclus.
 */
async function fetchSteam(): Promise<FreeGame[]> {
  const url =
    'https://store.steampowered.com/search/results/?query&start=0&count=50' +
    '&maxprice=free&specials=1&infinite=1&category1=998&ndl=1&cc=fr';

  const html = await getText(url);
  const body = /"results_html":"(.*)","total_count"/s.exec(html)?.[1] ?? '';
  const decoded = body
    .replace(/\\"/g, '"')
    .replace(/\\\//g, '/')
    .replace(/\\u003c/g, '<')
    .replace(/\\u003e/g, '>')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\\\/g, '\\');

  const games: FreeGame[] = [];
  const rows = decoded.split('<a href="').slice(1);

  for (const row of rows) {
    const appid = /data-ds-appid="(\d+)"/.exec(row)?.[1];
    const title = /<span class="title">([^<]+)<\/span>/.exec(row)?.[1];
    if (!appid || !title) continue;

    // Double sécurité : on ne garde que les remises à 100 %.
    const percents = [...row.matchAll(/-(\d+)%/g)].map((m) => Number(m[1]));
    if (percents.length > 0 && !percents.includes(100)) continue;

    games.push({
      id: `steam:${appid}`,
      title: title
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .trim(),
      store: 'steam',
      kind: 'store',
      url: `https://store.steampowered.com/app/${appid}`,
      imageUrl: `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`,
      description: null,
      worth: null,
      endsAt: null,
      source: 'Steam',
    });
  }

  return dedupe(games);
}

/* ───────────────────── GamerPower (agrégateur) ───────────────────── */

interface GamerPowerItem {
  id?: number;
  title?: string;
  worth?: string;
  image?: string;
  thumbnail?: string;
  description?: string;
  open_giveaway_url?: string;
  gamerpower_url?: string;
  end_date?: string;
  status?: string;
  type?: string;
  platforms?: string;
}

const GAMERPOWER_PLATFORMS: { platform: string; store: FreeGameStore; label: string }[] = [
  { platform: 'steam', store: 'steam', label: 'GamerPower / Steam' },
  { platform: 'epic-games-store', store: 'epic', label: 'GamerPower / Epic' },
  { platform: 'gog', store: 'gog', label: 'GamerPower / GOG' },
];

async function fetchGamerPower(): Promise<FreeGame[]> {
  const results = await Promise.allSettled(
    GAMERPOWER_PLATFORMS.map(async (p) => {
      const items = await getJson<GamerPowerItem[]>(
        `https://www.gamerpower.com/api/giveaways?platform=${p.platform}&type=game`,
      );
      const games: FreeGame[] = [];

      for (const item of Array.isArray(items) ? items : []) {
        if (!item?.title || !item.open_giveaway_url) continue;
        if (item.status && item.status !== 'Active') continue;
        if (item.type && item.type !== 'Game') continue;

        const endsAt = parseAggregatorDate(item.end_date);
        if (isExpired(endsAt)) continue;

        const isKey = /key\s+giveaway/i.test(item.title);
        games.push({
          id: `${p.store}:gp:${item.id ?? titleKey(item.title)}`,
          title: cleanTitle(item.title),
          store: p.store,
          kind: isKey ? 'key' : 'store',
          url: item.open_giveaway_url,
          imageUrl: item.image || item.thumbnail || null,
          description: cleanText(item.description),
          worth: formatWorth(item.worth),
          endsAt,
          source: p.label,
        });
      }
      return games;
    }),
  );

  const all = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  if (all.length === 0 && results.every((r) => r.status === 'rejected')) {
    throw new Error('Aucune réponse de GamerPower');
  }
  return dedupe(all);
}

/* ────────── CheapShark (promos à 0 € sur les trois boutiques) ─────── */

interface CheapSharkDeal {
  title?: string;
  salePrice?: string;
  normalPrice?: string;
  savings?: string;
  storeID?: string;
  dealID?: string;
  thumb?: string;
  steamAppID?: string;
}

const CHEAPSHARK_STORES: Record<string, FreeGameStore> = { '1': 'steam', '7': 'gog', '25': 'epic' };

async function fetchCheapShark(): Promise<FreeGame[]> {
  const deals = await getJson<CheapSharkDeal[]>(
    'https://www.cheapshark.com/api/1.0/deals?storeID=1,7,25&upperPrice=0&onSale=1&pageSize=60',
  );

  const games: FreeGame[] = [];
  for (const deal of Array.isArray(deals) ? deals : []) {
    if (!deal?.title || !deal.dealID) continue;
    const store = CHEAPSHARK_STORES[String(deal.storeID ?? '')];
    if (!store) continue;
    // Sécurité : on ne garde que les remises à 100 %.
    if (deal.savings && Number(deal.savings) < 99.9) continue;
    if (Number(deal.salePrice ?? 1) > 0) continue;

    const steamUrl =
      store === 'steam' && deal.steamAppID
        ? `https://store.steampowered.com/app/${deal.steamAppID}`
        : null;

    games.push({
      id: `${store}:cs:${deal.dealID}`,
      title: cleanTitle(deal.title),
      store,
      kind: 'store',
      url: steamUrl ?? `https://www.cheapshark.com/redirect?dealID=${deal.dealID}`,
      imageUrl: deal.thumb ?? null,
      description: null,
      worth: deal.normalPrice ? `${Number(deal.normalPrice).toFixed(2).replace('.', ',')} €` : null,
      endsAt: null,
      source: 'CheapShark',
    });
  }

  return dedupe(games);
}

/* ─────────────────────────── Assemblage ──────────────────────────── */

/** Retire les doublons d'une liste (le premier titre rencontré gagne). */
function dedupe(list: FreeGame[]): FreeGame[] {
  const seen = new Set<string>();
  const out: FreeGame[] = [];
  for (const game of list) {
    const key = titleKey(game.title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(game);
  }
  return out;
}

/** Fusionne plusieurs listes en gardant l'entrée la plus détaillée par titre. */
function merge(lists: FreeGame[][]): FreeGame[] {
  const byTitle = new Map<string, FreeGame>();

  for (const list of lists) {
    for (const game of list) {
      const key = titleKey(game.title);
      if (!key) continue;
      const existing = byTitle.get(key);
      if (!existing) {
        byTitle.set(key, game);
        continue;
      }
      // Une offre de boutique (Epic/Steam) est plus précise qu'une clé
      // d'agrégateur : elle garde son lien, mais on récupère l'image, la valeur
      // et surtout la date de fin quand elles manquent.
      byTitle.set(key, {
        ...existing,
        imageUrl: existing.imageUrl ?? game.imageUrl,
        description: existing.description ?? game.description,
        worth: existing.worth ?? game.worth,
        endsAt: existing.endsAt ?? game.endsAt,
      });
    }
  }

  const games = [...byTitle.values()];
  games.sort((a, b) => {
    // Les offres qui se terminent bientôt d'abord : c'est l'information utile.
    const aEnd = a.endsAt ? Date.parse(a.endsAt) : Number.POSITIVE_INFINITY;
    const bEnd = b.endsAt ? Date.parse(b.endsAt) : Number.POSITIVE_INFINITY;
    if (aEnd !== bEnd) return aEnd - bEnd;
    return a.title.localeCompare(b.title, 'fr');
  });
  return games;
}

export async function fetchFreeGames(): Promise<FreeGamesPayload> {
  const [epic, steam, gamerpower, cheapshark] = await Promise.allSettled([
    fetchEpic(),
    fetchSteam(),
    fetchGamerPower(),
    fetchCheapShark(),
  ]);

  const sources: FreeGamesPayload['sources'] = [];
  const note = (
    name: string,
    result: PromiseSettledResult<unknown>,
    count: number,
    error?: string,
  ) => {
    sources.push({
      name,
      ok: result.status === 'fulfilled',
      count,
      error: result.status === 'rejected' ? (error ?? String(result.reason)) : undefined,
    });
  };

  const epicCurrent = epic.status === 'fulfilled' ? epic.value.current : [];
  const upcoming = epic.status === 'fulfilled' ? epic.value.upcoming : [];
  const steamGames = steam.status === 'fulfilled' ? steam.value : [];
  const gpGames = gamerpower.status === 'fulfilled' ? gamerpower.value : [];
  const csGames = cheapshark.status === 'fulfilled' ? cheapshark.value : [];

  note('Epic Games Store', epic, epicCurrent.length, epic.status === 'rejected' ? String(epic.reason) : undefined);
  note('Steam', steam, steamGames.length, steam.status === 'rejected' ? String(steam.reason) : undefined);
  note('GamerPower', gamerpower, gpGames.length, gamerpower.status === 'rejected' ? String(gamerpower.reason) : undefined);
  note('CheapShark', cheapshark, csGames.length, cheapshark.status === 'rejected' ? String(cheapshark.reason) : undefined);

  const anyOk = sources.some((s) => s.ok);
  if (!anyOk) {
    throw new Error('Aucune source n’a répondu (Steam, Epic, GOG, GamerPower, CheapShark).');
  }

  // Ordre de priorité : Epic officiel (dates exactes), puis Steam, puis
  // l'agrégateur, puis CheapShark (qui sert surtout de filet de sécurité).
  const games = merge([epicCurrent, steamGames, gpGames, csGames]);

  return {
    games,
    upcoming: upcoming.sort(
      (a, b) => (Date.parse(a.startsAt ?? '') || 0) - (Date.parse(b.startsAt ?? '') || 0),
    ),
    fetchedAt: new Date().toISOString(),
    sources,
  };
}

/* ───────────────────────────── Cache ─────────────────────────────── */

async function readCache(): Promise<{ payload: FreeGamesPayload; at: number } | null> {
  try {
    const db = getDb();
    const rows = await db
      .select({ payload: freeGamesCache.payload, fetchedAt: freeGamesCache.fetchedAt })
      .from(freeGamesCache)
      .where(eq(freeGamesCache.id, 'default'))
      .limit(1);
    const row = rows[0];
    if (!row?.payload) return null;
    return { payload: row.payload as FreeGamesPayload, at: row.fetchedAt.getTime() };
  } catch {
    return null;
  }
}

async function writeCache(payload: FreeGamesPayload): Promise<void> {
  try {
    const db = getDb();
    await db
      .insert(freeGamesCache)
      .values({ id: 'default', payload, fetchedAt: new Date() })
      .onConflictDoUpdate({
        target: freeGamesCache.id,
        set: { payload: sql`excluded.payload`, fetchedAt: sql`excluded.fetched_at` },
      });
  } catch {
    // Cache indisponible : la page fonctionne quand même, juste plus lentement.
  }
}

/** Réglages de rafraîchissement (repli sur 24 h / 6 h si la base ne répond pas). */
export async function freeGamesSchedule(): Promise<{ hours: number; hour: number }> {
  try {
    const settings = await getSettings();
    return {
      hours: Math.max(1, settings.freeGamesRefreshHours),
      hour: Math.min(23, Math.max(0, settings.freeGamesRefreshHour)),
    };
  } catch {
    return { hours: DEFAULT_REFRESH_HOURS, hour: DEFAULT_REFRESH_HOUR };
  }
}

/**
 * Interroge les sources et remplace le cache — sans se poser de question.
 *
 * Utilisé par le rafraîchissement programmé (cron) et par le bouton admin.
 */
export async function refreshFreeGames(): Promise<FreeGamesResult> {
  const payload = await fetchFreeGames();
  memo = { at: Date.now(), payload };
  await writeCache(payload);
  await updateSettings({ lastFreeGamesAt: new Date() }).catch(() => undefined);
  return { ...payload, cached: false, stale: false };
}

/**
 * Liste des jeux gratuits.
 *
 * Servie depuis le cache tant qu'il a moins de `freeGamesRefreshHours` (24 h par
 * défaut) : c'est le cron qui assure le rendez-vous quotidien de 6 h, pas les
 * visiteurs. Si le cache est périmé (cron en retard, premier lancement), on
 * rafraîchit ici — et en cas d'échec total on ressert l'ancienne liste, en le
 * signalant à la page.
 */
export async function getFreeGames(): Promise<FreeGamesResult> {
  const { hours } = await freeGamesSchedule();
  const ttl = hours * 3_600_000;
  const now = Date.now();

  if (memo && now - memo.at < ttl) {
    return { ...memo.payload, cached: true, stale: false };
  }

  const cached = await readCache();
  if (cached && now - cached.at < ttl) {
    memo = { at: cached.at, payload: cached.payload };
    return { ...cached.payload, cached: true, stale: false };
  }

  try {
    return await refreshFreeGames();
  } catch (err) {
    if (cached) {
      memo = { at: cached.at, payload: cached.payload };
      return { ...cached.payload, cached: true, stale: true };
    }
    throw err;
  }
}

/**
 * Rafraîchissement PROGRAMMÉ (tâche planifiée).
 *
 * Netlify ne sait pas changer un planning à chaud : la fonction se réveille
 * chaque heure, lit le réglage, et ne travaille que si c'est le moment.
 *
 * POURQUOI UN RAISONNEMENT EN JOURS CALENDAIRES (et non en « 24 h depuis le
 * dernier passage ») : un rafraîchissement manuel depuis l'admin décalerait le
 * rendez-vous des jours suivants (13 h 30 aujourd'hui → 13 h 30 demain…), et le
 * réglage « 6 h » ne voudrait plus rien dire. Ici, le relevé du jour compte
 * pour la journée : le lendemain, la tâche repart à l'heure demandée.
 */
export async function runFreeGamesIfDue(
  now = new Date(),
): Promise<{ ran: boolean; reason?: string; games?: number }> {
  const settings = await getSettings();
  const hours = Math.max(1, settings.freeGamesRefreshHours);
  const last = settings.lastFreeGamesAt ?? null;

  const parisHour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Paris',
      hour: '2-digit',
      hour12: false,
    }).format(now),
  );

  if (hours < 24) {
    // Fréquence infra-journalière : simple délai depuis le dernier relevé.
    if (last && now.getTime() - last.getTime() < hours * 3_600_000) {
      return { ran: false, reason: 'interval' };
    }
  } else {
    const everyDays = Math.max(1, Math.round(hours / 24));
    if (last) {
      const elapsedDays = Math.floor(
        (Date.parse(parisDay(now)) - Date.parse(parisDay(last))) / 86_400_000,
      );
      if (elapsedDays < everyDays) return { ran: false, reason: 'interval' };
    }
    if (parisHour < settings.freeGamesRefreshHour) {
      return { ran: false, reason: 'before-hour' };
    }
  }

  const result = await refreshFreeGames();
  return { ran: true, games: result.games.length };
}

/** Date (AAAA-MM-JJ) à Paris : base des comparaisons « un jour = une journée ». */
function parisDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** État du cache pour l'admin (date du dernier relevé, nombre d'offres). */
export async function getFreeGamesCacheInfo(): Promise<{
  fetchedAt: Date;
  games: number;
  upcoming: number;
} | null> {
  const cached = await readCache();
  if (!cached) return null;
  return {
    fetchedAt: new Date(cached.at),
    games: cached.payload.games?.length ?? 0,
    upcoming: cached.payload.upcoming?.length ?? 0,
  };
}
