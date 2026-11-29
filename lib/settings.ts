import { getDb } from '../db/index.ts';
import { appSettings } from '../db/schema.ts';
import { eq } from 'drizzle-orm';

/**
 * Réglages persistés de l'application.
 *
 * Une seule ligne (`id = 'app'`) : pas besoin d'un modèle de configuration
 * générique pour deux champs, et la lecture est triviale à mettre en cache.
 */
export interface AppSettings {
  steamSyncEnabled: boolean;
  steamSyncIntervalHours: number;
  lastSteamSyncAt: Date | null;
  lastSteamSyncResult: string | null;
  /** Page « Recommandations » affichée dans le menu. */
  recommendationsEnabled: boolean;
  /** Rappels Discord des sorties. */
  releaseNotifyEnabled: boolean;
  /** Heure d'envoi, 0-23 (heure de Paris). */
  releaseNotifyHour: number;
  /** Salon cible ; null = chercher le salon nommé « games ». */
  releaseChannelId: string | null;
  /** Page « Sorties » publique (sans pseudo côté visiteurs). */
  releasePublicPage: boolean;
  lastReleaseNotifyAt: Date | null;
  /** Récap' du groupe : image publiée sur le site. */
  recapEnabled: boolean;
  /** Fenêtre d'analyse, en jours. */
  recapDays: number;
  /** Fréquence de régénération, en heures. */
  recapRefreshHours: number;
  /** Heure de régénération quand la fréquence est quotidienne (Paris). */
  recapHour: number;
  /** Page consultable sans connexion (pseudos masqués). */
  recapPublicPage: boolean;
  /** Afficher les pseudos des joueurs. */
  recapShowNames: boolean;
  lastRecapAt: Date | null;
  /** Salon Discord de publication de l'image (null = aucune). */
  recapChannelId: string | null;
  /** Message existant à éditer à chaque mise à jour. */
  recapMessageId: string | null;
  /**
   * Salon Discord où annoncer les événements créés depuis le site (message
   * formaté + boutons « Je participe » / « Peut-être »). null = aucune annonce.
   */
  eventAnnounceChannelId: string | null;
  /**
   * Clé publique de l'application Discord (vérification des interactions).
   * Écrite une fois, relue à chaque clic : aucun appel réseau nécessaire.
   */
  discordVerifyKey: string | null;
  /** Dernier appel d'interaction reçu de Discord (diagnostic admin). */
  lastInteractionAt: Date | null;
  lastInteractionKind: string | null;
  /** Page « Gratuits » : fréquence de rafraîchissement des offres, en heures. */
  freeGamesRefreshHours: number;
  /** Heure du rafraîchissement quand la fréquence est quotidienne (Paris). */
  freeGamesRefreshHour: number;
  /** Dernier rafraîchissement réel des offres (cron ou admin). */
  lastFreeGamesAt: Date | null;
}

const ROW_ID = 'app';

/** Bornes acceptées pour l'intervalle (en heures). */
export const STEAM_SYNC_MIN_HOURS = 1;
export const STEAM_SYNC_MAX_HOURS = 168;

/** Bornes du récap' : une semaine par défaut, jamais plus d'un mois. */
export const RECAP_MIN_DAYS = 1;
export const RECAP_MAX_DAYS = 30;

const DEFAULTS: AppSettings = {
  steamSyncEnabled: true,
  steamSyncIntervalHours: 1,
  lastSteamSyncAt: null,
  lastSteamSyncResult: null,
  recommendationsEnabled: false,
  releaseNotifyEnabled: false,
  releaseNotifyHour: 6,
  releaseChannelId: null,
  releasePublicPage: true,
  lastReleaseNotifyAt: null,
  recapEnabled: true,
  recapDays: 7,
  recapRefreshHours: 24,
  recapHour: 6,
  recapPublicPage: true,
  recapShowNames: true,
  lastRecapAt: null,
  recapChannelId: null,
  recapMessageId: null,
  eventAnnounceChannelId: null,
  discordVerifyKey: null,
  freeGamesRefreshHours: 24,
  freeGamesRefreshHour: 6,
  lastFreeGamesAt: null,
  lastInteractionAt: null,
  lastInteractionKind: null,
};

/**
 * Cache mémoire des réglages (5 secondes).
 *
 * POURQUOI : `getSettings()` était appelée 4 fois dans le seul /api/me (une par
 * drapeau d'affichage) — soit 4 allers-retours vers Neon pour la même ligne.
 * Cinq secondes suffisent à absorber les rafales (chargement d'une page = une
 * dizaine d'appels API) sans jamais gêner l'admin : un réglage enregistré reste
 * appliqué dans la seconde qui suit.
 */
let settingsCache: { value: AppSettings; at: number } | null = null;
const SETTINGS_TTL_MS = 5_000;

export function invalidateSettingsCache() {
  settingsCache = null;
}

export async function getSettings(): Promise<AppSettings> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) {
    return settingsCache.value;
  }

  const db = getDb();
  const [row] = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.id, ROW_ID))
    .limit(1);

  if (!row) {
    // Première lecture : on matérialise les valeurs par défaut.
    await db.insert(appSettings).values({ id: ROW_ID }).onConflictDoNothing();
    settingsCache = { value: DEFAULTS, at: Date.now() };
    return DEFAULTS;
  }

  const normalized: AppSettings = {
    steamSyncEnabled: row.steamSyncEnabled,
    steamSyncIntervalHours: row.steamSyncIntervalHours,
    lastSteamSyncAt: row.lastSteamSyncAt ?? null,
    lastSteamSyncResult: row.lastSteamSyncResult ?? null,
    recommendationsEnabled: row.recommendationsEnabled,
    releaseNotifyEnabled: row.releaseNotifyEnabled,
    releaseNotifyHour: row.releaseNotifyHour,
    releaseChannelId: row.releaseChannelId ?? null,
    releasePublicPage: row.releasePublicPage ?? true,
    lastReleaseNotifyAt: row.lastReleaseNotifyAt ?? null,
    recapEnabled: row.recapEnabled,
    recapDays: row.recapDays,
    recapRefreshHours: row.recapRefreshHours,
    recapHour: row.recapHour,
    recapPublicPage: row.recapPublicPage ?? true,
    recapShowNames: row.recapShowNames ?? true,
    lastRecapAt: row.lastRecapAt ?? null,
    recapChannelId: row.recapChannelId ?? null,
    recapMessageId: row.recapMessageId ?? null,
    eventAnnounceChannelId: row.eventAnnounceChannelId ?? null,
    discordVerifyKey: row.discordVerifyKey ?? null,
    lastInteractionAt: row.lastInteractionAt ?? null,
    lastInteractionKind: row.lastInteractionKind ?? null,
    freeGamesRefreshHours: row.freeGamesRefreshHours ?? 24,
    freeGamesRefreshHour: row.freeGamesRefreshHour ?? 6,
    lastFreeGamesAt: row.lastFreeGamesAt ?? null,
  };

  settingsCache = { value: normalized, at: Date.now() };
  return normalized;
}

export async function updateSettings(
  patch: Partial<
    Pick<
      AppSettings,
      | 'steamSyncEnabled'
      | 'steamSyncIntervalHours'
      | 'lastSteamSyncAt'
      | 'lastSteamSyncResult'
      | 'recommendationsEnabled'
      | 'releaseNotifyEnabled'
      | 'releaseNotifyHour'
      | 'releaseChannelId'
      | 'releasePublicPage'
      | 'lastReleaseNotifyAt'
      | 'recapEnabled'
      | 'recapDays'
      | 'recapRefreshHours'
      | 'recapHour'
      | 'recapPublicPage'
      | 'recapShowNames'
      | 'lastRecapAt'
      | 'recapChannelId'
      | 'recapMessageId'
      | 'eventAnnounceChannelId'
      | 'discordVerifyKey'
      | 'lastInteractionAt'
      | 'lastInteractionKind'
      | 'freeGamesRefreshHours'
      | 'freeGamesRefreshHour'
      | 'lastFreeGamesAt'
    >
  >,
): Promise<AppSettings> {
  const db = getDb();

  const clamped: typeof patch = { ...patch };
  if (typeof clamped.steamSyncIntervalHours === 'number') {
    clamped.steamSyncIntervalHours = Math.min(
      STEAM_SYNC_MAX_HOURS,
      Math.max(STEAM_SYNC_MIN_HOURS, Math.round(clamped.steamSyncIntervalHours)),
    );
  }

  if (typeof clamped.releaseNotifyHour === 'number') {
    clamped.releaseNotifyHour = Math.min(23, Math.max(0, Math.round(clamped.releaseNotifyHour)));
  }

  if (typeof clamped.freeGamesRefreshHours === 'number') {
    clamped.freeGamesRefreshHours = Math.min(
      STEAM_SYNC_MAX_HOURS,
      Math.max(1, Math.round(clamped.freeGamesRefreshHours)),
    );
  }

  if (typeof clamped.freeGamesRefreshHour === 'number') {
    clamped.freeGamesRefreshHour = Math.min(
      23,
      Math.max(0, Math.round(clamped.freeGamesRefreshHour)),
    );
  }

  if (typeof clamped.recapDays === 'number') {
    clamped.recapDays = Math.min(
      RECAP_MAX_DAYS,
      Math.max(RECAP_MIN_DAYS, Math.round(clamped.recapDays)),
    );
  }
  if (typeof clamped.recapRefreshHours === 'number') {
    clamped.recapRefreshHours = Math.min(
      STEAM_SYNC_MAX_HOURS,
      Math.max(1, Math.round(clamped.recapRefreshHours)),
    );
  }
  if (typeof clamped.recapHour === 'number') {
    clamped.recapHour = Math.min(23, Math.max(0, Math.round(clamped.recapHour)));
  }

  await db
    .insert(appSettings)
    .values({ id: ROW_ID, ...clamped })
    .onConflictDoUpdate({ target: appSettings.id, set: clamped });

  // Le cache doit refléter l'écriture immédiatement (l'admin enchaîne souvent
  // enregistrement puis lecture).
  invalidateSettingsCache();
  return getSettings();
}
