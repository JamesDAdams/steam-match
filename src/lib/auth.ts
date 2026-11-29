import { ref, computed } from 'vue';
import { apiGet } from './api';

export interface SteamState {
  steamid: string;
  personaName: string;
  /** Avatar Steam, affiché à côté du compte principal dans le profil. */
  avatarUrl?: string | null;
  profileVisible: boolean;
  gamesVisible: boolean;
  lastSyncAt: string | null;
}

export interface MeState {
  authenticated: boolean;
  /** Drapeaux d'affichage pilotés depuis l'admin. */
  features?: {
    recommendations?: boolean;
    recap?: boolean;
    recapPublic?: boolean;
    releasesPublic?: boolean;
  };
  allowed?: boolean;
  isAdmin?: boolean;
  /** Pourquoi l'accès est accordé : admin, membre du serveur, ou exception. */
  accessSource?: 'admin' | 'member' | 'whitelist' | null;
  /** Pourquoi il est refusé, le cas échéant. */
  accessReason?: 'NOT_MEMBER' | 'MEMBERSHIP_UNVERIFIED' | null;
  /** Membre du serveur Discord (dernière vérification connue). */
  isMember?: boolean;
  membershipCheckedAt?: string | null;
  membershipCheck?: 'ok' | 'error' | 'disabled';
  membershipError?: string | null;
  botConfigured?: boolean;
  /** Lien d'invitation au serveur, si l'admin l'a renseigné. */
  guildInviteUrl?: string | null;
  discord?: {
    id: string;
    username: string;
    globalName: string | null;
    avatarUrl: string | null;
  } | null;
  steam?: SteamState | null;
}

/**
 * État d'authentification partagé entre toutes les vues.
 * Un seul chargement réseau au démarrage, puis on propage.
 */
const me = ref<MeState>({ authenticated: false });
const loading = ref(true);

/**
 * Chargement partagé de /api/me.
 *
 * POURQUOI : le routeur (garde) et le bandeau (App.vue) appelaient chacun
 * /api/me de leur côté, avec deux caches distincts — deux requêtes pour la
 * même information à chaque ouverture de page, alors que la fonction coûte
 * plusieurs allers-retours en base. Une seule promesse partagée suffit.
 */
let inFlight: Promise<MeState> | null = null;
let loadedAt = 0;
const ME_TTL_MS = 5_000;

export function loadMe(opts: { force?: boolean } = {}): Promise<MeState> {
  if (!opts.force) {
    if (inFlight) return inFlight;
    if (loadedAt > 0 && Date.now() - loadedAt < ME_TTL_MS) return Promise.resolve(me.value);
  }

  loading.value = true;
  inFlight = apiGet<MeState & { ok: boolean }>('/api/me')
    .then((data) => {
      me.value = data;
      loadedAt = Date.now();
      return me.value;
    })
    .catch(() => {
      me.value = { authenticated: false };
      return me.value;
    })
    .finally(() => {
      loading.value = false;
      inFlight = null;
    });

  return inFlight;
}

/** Vide le cache après un login/logout ou une session expirée. */
export function invalidateMeCache() {
  loadedAt = 0;
  inFlight = null;
}

export function useAuth() {
  /** Recharge l'état depuis /api/me (force le réseau). */
  async function refresh() {
    invalidateMeCache();
    return loadMe({ force: true });
  }

  /** Vrai si l'utilisateur peut utiliser le site. */
  const canUseSite = computed(
    () => me.value.authenticated && me.value.allowed === true,
  );

  /** Vrai si un compte Steam est relié. */
  const hasSteam = computed(() => Boolean(me.value.steam?.steamid));

  const displayName = computed(
    () =>
      me.value.discord?.globalName ||
      me.value.discord?.username ||
      'Invité',
  );

  return { me, loading, refresh, canUseSite, hasSteam, displayName };
}

/** Pour les appels hors composant (guard du routeur). */
export async function ensureAuthLoaded() {
  return loadMe();
}

export function authState() {
  return me.value;
}
