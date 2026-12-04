<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import {
  apiGet,
  apiPost,
  apiDelete,
  formatPlaytime,
  steamStoreUrl,
  steamHeaderUrl,
  hideBrokenImage,
  formatPrice,
  ggDealsUrl,
  reviewLabel,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { mergeLibraries } from '../lib/library';

interface ProfileGame {
  /** null pour un jeu qui n'existe que sur GOG / Epic. */
  appid: number | null;
  /** 'owned' | 'secondary' | 'family' — origine du jeu. */
  source?: string;
  /** Le jeu est aussi possédé sur GOG / Epic : l'étiquette « Famille » n'a
   *  alors plus de sens (on le possède vraiment). */
  ownedElsewhere?: boolean;
  sourceSteamid?: string | null;
  name: string;
  headerImage: string | null;
  genres: string[];
  tags: string[];
  enriched: boolean;
  playtime: number;
  playtime2Weeks: number;
  cheapestPrice: number | null;
  cheapestStore: string | null;
  cheapestCurrency: string | null;
  steamPrice: number | null;
  steamInitialPrice: number | null;
  steamDiscount: number | null;
  steamCurrency: string | null;
  reviewScore: number | null;
  reviewPositive: number | null;
  reviewNegative: number | null;
  releaseDate: string | null;
  playModes: string[];
  /** Plateformes sur lesquelles le jeu est possédé : steam, gog, epic. */
  platforms?: string[];
  /** Détail des copies externes (compte + temps de jeu déclaré). */
  external?: { platform: string; accountName: string | null; minutes: number }[];
}

interface WishItem {
  appid: number;
  name: string;
  headerImage: string | null;
  genres: string[];
  playableNow: boolean;
  owners: string[];
  cheapestPrice: number | null;
  cheapestStore: string | null;
  cheapestCurrency: string | null;
  steamPrice: number | null;
  steamInitialPrice: number | null;
  steamDiscount: number | null;
  steamCurrency: string | null;
  reviewScore: number | null;
  reviewPositive: number | null;
  reviewNegative: number | null;
  releaseDate: string | null;
  playModes: string[];
  /** Plateformes sur lesquelles le jeu est possédé : steam, gog, epic. */
  platforms?: string[];
  /** Détail des copies externes (compte + temps de jeu déclaré). */
  external?: { platform: string; accountName: string | null; minutes: number }[];
}

interface Stats {
  totalGames: number;
  /** Répartition par origine (compte principal, famille, secondaire). */
  ownedGames?: number;
  familyGames?: number;
  secondaryGames?: number;
  sharedGames?: number;
  playedGames: number;
  neverPlayed: number;
  totalMinutes: number;
  averageMinutes: number;
  enrichedGames: number;
  topGenres: { name: string; minutes: number; games: number }[];
}

const { me, displayName, refresh } = useAuth();

const games = ref<ProfileGame[]>([]);
const stats = ref<Stats | null>(null);
const wishlist = ref<WishItem[]>([]);

/* ── Comptes Steam liés (secondaire / famille) ──────────────────────── */

/**
 * Steam ne renvoie que les jeux achetés par le compte principal. Un joueur qui
 * possède un second compte, ou qui profite de la bibliothèque de sa famille
 * (Steam Families), déclare donc ces comptes ici : on aspire leur ludothèque
 * publique et chaque jeu garde son origine pour être étiqueté.
 */
interface LinkedAccount {
  steamid: string;
  kind: 'secondary' | 'family';
  personaName: string | null;
  avatarUrl: string | null;
  gamesCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  profileUrl: string;
  /** Taille brute de la bibliothèque importée (avant déduplication). */
  importedCount?: number;
}

/**
 * État du jeton « bibliothèque familiale complète ».
 * `null` tant que le membre n'a rien collé.
 */
interface FamilyState {
  familyName: string | null;
  familyGroupId: string | null;
  memberCount: number;
  gamesCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  expiresAt: string | null;
  expired: boolean;
  hasRefreshToken: boolean;
}

const family = ref<FamilyState | null>(null);
const familyTokenInput = ref('');
const familyRefreshInput = ref('');
const familyBusy = ref(false);
const familyMessage = ref<string | null>(null);
const familyError = ref<string | null>(null);
const familyHelpOpen = ref(false);

const accounts = ref<LinkedAccount[]>([]);
const maxAccounts = ref(5);
const accountValue = ref('');
const accountKind = ref<'family' | 'secondary'>('family');
const accountBusy = ref<string | null>(null); // 'new' ou steamid en cours
const accountError = ref<string | null>(null);
const accountMessage = ref<string | null>(null);

function accountKindLabel(kind: 'family' | 'secondary') {
  return kind === 'secondary' ? 'Compte secondaire' : 'Compte famille';
}

/**
 * Une seule liste pour le compte principal et les comptes liés : la page doit
 * les présenter de la même façon (avatar, nombre de jeux, dernière synchro),
 * ce qui n'était pas le cas du compte principal.
 */
/** Ligne affichée : compte principal ou compte lié, même présentation. */
interface AccountRow {
  key: string;
  steamid: string;
  personaName: string | null;
  avatarUrl: string | null;
  kind: 'main' | 'secondary' | 'family';
  gamesCount: number;
  /** Taille brute importée (comptes liés uniquement). */
  importedCount?: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  profileUrl: string;
  isMain: boolean;
}

const accountRows = computed<AccountRow[]>(() => {
  const rows: AccountRow[] = [];

  if (me.value.steam) {
    rows.push({
      key: 'main',
      steamid: me.value.steam.steamid,
      personaName: me.value.steam.personaName,
      avatarUrl: me.value.steam.avatarUrl ?? null,
      kind: 'main',
      gamesCount: stats.value?.ownedGames ?? 0,
      lastSyncedAt: me.value.steam.lastSyncAt,
      lastError: null,
      profileUrl: `https://steamcommunity.com/profiles/${me.value.steam.steamid}`,
      isMain: true,
    });
  }

  for (const a of accounts.value) {
    rows.push({
      key: a.steamid,
      steamid: a.steamid,
      personaName: a.personaName,
      avatarUrl: a.avatarUrl,
      kind: a.kind,
      gamesCount: a.gamesCount,
      importedCount: a.importedCount,
      lastSyncedAt: a.lastSyncedAt,
      lastError: a.lastError,
      profileUrl: a.profileUrl,
      isMain: false,
    });
  }

  return rows;
});

function accountBadge(kind: 'main' | 'secondary' | 'family') {
  if (kind === 'main') return 'Compte principal';
  return accountKindLabel(kind);
}

function accountBadgeClass(kind: 'main' | 'secondary' | 'family') {
  if (kind === 'main') return 'bg-brand-soft text-brand';
  if (kind === 'secondary') return 'bg-app-surface2 text-fg-muted';
  return 'bg-ok-soft text-ok';
}

/* ── Notifications Discord ──────────────────────────────────────────── */

/**
 * Le membre choisit lui-même d'être prévenu : personne n'est notifié sans
 * l'avoir demandé. L'heure et le salon sont des réglages d'admin.
 */
const releaseReminders = ref(false);
const notifBusy = ref(false);
const notifMessage = ref<string | null>(null);

async function loadNotifications() {
  try {
    const r = await apiGet<{ releaseReminders: boolean }>('/api/notifications');
    releaseReminders.value = r.releaseReminders;
  } catch {
    /* section secondaire */
  }
}

async function toggleReminders() {
  notifBusy.value = true;
  notifMessage.value = null;
  const next = !releaseReminders.value;
  try {
    const r = await apiPost<{ releaseReminders: boolean }>('/api/notifications', {
      releaseReminders: next,
    });
    releaseReminders.value = r.releaseReminders;
    notifMessage.value = r.releaseReminders
      ? 'Activé : tu seras mentionné le jour de la sortie.'
      : 'Désactivé.';
  } catch (e: any) {
    notifMessage.value = e.message ?? 'Modification impossible.';
  } finally {
    notifBusy.value = false;
  }
}

/* ── Chaîne Twitch ──────────────────────────────────────────────────── */

/**
 * Le lien Twitch vit dans sa propre table : une chaîne par membre, affichée
 * sur la page « Espace Twitch » avec le statut live.
 */
interface MyTwitch {
  login: string;
  displayName: string | null;
  avatarUrl: string | null;
  channelUrl: string;
  linkedAt?: string;
}

const twitch = ref<MyTwitch | null>(null);
const twitchInput = ref('');
const twitchBusy = ref(false);
const twitchError = ref<string | null>(null);
const twitchMessage = ref<string | null>(null);

async function loadTwitch() {
  try {
    const r = await apiGet<{ mine: MyTwitch | null }>('/api/twitch');
    twitch.value = r.mine ?? null;
  } catch {
    /* section secondaire */
  }
}

async function linkTwitch() {
  twitchError.value = null;
  twitchMessage.value = null;
  const value = twitchInput.value.trim();
  if (!value || twitchBusy.value) return;

  twitchBusy.value = true;
  try {
    const r = await apiPost<{ channel: MyTwitch & { login: string } }>('/api/twitch', { value });
    twitch.value = r.channel;
    twitchInput.value = '';
    twitchMessage.value = `Chaîne « ${r.channel.login} » reliée.`;
  } catch (e: any) {
    twitchError.value = e.message ?? 'Liaison impossible.';
  } finally {
    twitchBusy.value = false;
  }
}

async function unlinkTwitch() {
  twitchError.value = null;
  twitchMessage.value = null;
  twitchBusy.value = true;
  try {
    await apiDelete('/api/twitch');
    twitch.value = null;
    twitchMessage.value = 'Chaîne Twitch déliée.';
  } catch (e: any) {
    twitchError.value = e.message ?? 'Déliaison impossible.';
  } finally {
    twitchBusy.value = false;
  }
}

async function loadAccounts() {
  try {
    const r = await apiGet<{
      accounts: LinkedAccount[];
      maxAccounts: number;
      family: FamilyState | null;
    }>('/api/steam-accounts');
    accounts.value = r.accounts ?? [];
    maxAccounts.value = r.maxAccounts ?? 5;
    family.value = r.family ?? null;
  } catch {
    /* pas bloquant : le reste du profil s'affiche */
  }
}

/* ── Bibliothèque familiale complète (jeton Steam) ──────────────────── */

/** Colle un jeton et lance l'import. `sync` seul relance sur le jeton existant. */
async function saveFamilyToken(sync = false) {
  familyError.value = null;
  familyMessage.value = null;
  if (familyBusy.value) return;
  if (!sync && !familyTokenInput.value.trim()) {
    familyError.value = 'Colle d’abord le jeton Steam.';
    return;
  }

  familyBusy.value = true;
  try {
    const r = await apiPost<{ family: FamilyState }>('/api/steam-accounts', {
      ...(sync ? { familyTokenSync: true } : { familyToken: familyTokenInput.value.trim() }),
      ...(familyRefreshInput.value.trim()
        ? { familyRefresh: familyRefreshInput.value.trim() }
        : {}),
    });
    family.value = r.family;
    familyTokenInput.value = '';
    familyRefreshInput.value = '';
    familyMessage.value =
      `Bibliothèque familiale importée : ${r.family.gamesCount} jeu(x) partagé(s)` +
      (r.family.familyName ? ` — ${r.family.familyName}` : '') +
      '.';
    await load();
  } catch (e: any) {
    familyError.value = e.message ?? 'Import impossible.';
    await loadAccounts();
  } finally {
    familyBusy.value = false;
  }
}

async function removeFamilyToken() {
  familyError.value = null;
  familyMessage.value = null;
  familyBusy.value = true;
  try {
    await apiDelete('/api/steam-accounts?family=1');
    family.value = null;
    familyMessage.value = 'Jeton retiré : les jeux qu’il avait importés ont été retirés aussi.';
    await load();
  } catch (e: any) {
    familyError.value = e.message ?? 'Retrait impossible.';
  } finally {
    familyBusy.value = false;
  }
}

/** Extrait lisible de la procédure, copiable en un clic dans la console Steam. */
/**
 * Ligne à coller dans la console Steam.
 *
 * Elle relit la page d'accueil du magasin (même origine, donc mêmes cookies) :
 * la page « Gestion de la famille » ne contient AUCUNE configuration
 * `#application_config`, d'où un `undefined` avec la version naïve. Le jeton est
 * dans l'attribut `data-store_user_config`, encodé en HTML (`&quot;`).
 */
const STEAM_TOKEN_SNIPPET =
  '(async()=>{const h=await(await fetch("/",{credentials:"include"})).text();' +
  'const t=h.match(/webapi_token(?:&quot;|")\\s*:\\s*(?:&quot;|")([A-Za-z0-9._-]+)/)?.[1];' +
  'console.log(t||"Aucun jeton : es-tu bien connecté sur store.steampowered.com ?");' +
  'try{copy(t)}catch{}})()';

async function copySteamSnippet() {
  try {
    await navigator.clipboard.writeText(STEAM_TOKEN_SNIPPET);
    familyMessage.value = 'Ligne copiée — colle-la dans la console Steam (F12).';
  } catch {
    familyError.value = 'Copie refusée par le navigateur : sélectionne la ligne à la main.';
  }
}

async function addAccount() {
  accountError.value = null;
  accountMessage.value = null;
  const value = accountValue.value.trim();
  if (!value || accountBusy.value) return;

  accountBusy.value = 'new';
  try {
    const r = await apiPost<{ account: LinkedAccount }>('/api/steam-accounts', {
      value,
      kind: accountKind.value,
    });
    accountValue.value = '';
    accountMessage.value =
      `« ${r.account.personaName ?? r.account.steamid} » ajouté — ` +
      `${r.account.gamesCount} jeu(x) importé(s).`;
    await Promise.all([loadAccounts(), load()]);
  } catch (e: any) {
    accountError.value = e.message ?? 'Ajout impossible.';
    // Profil privé : on propose immédiatement l'export manuel, plutôt que de
    // laisser le membre devant une erreur sans issue.
    if (/priv[éeé]/i.test(e.message ?? '') && e.data?.steamid) {
      openExportModal({
        steamid: e.data.steamid,
        kind: e.data.kind === 'secondary' ? 'secondary' : 'family',
        name: null,
      });
    }
    await loadAccounts();
  } finally {
    accountBusy.value = null;
  }
}

async function resyncAccount(a: AccountRow) {
  accountError.value = null;
  accountMessage.value = null;
  accountBusy.value = a.steamid;
  try {
    const r = await apiPost<{ gamesCount: number }>('/api/steam-accounts', {
      steamid: a.steamid,
    });
    accountMessage.value = `${a.personaName ?? a.steamid} : ${r.gamesCount} jeu(x) importé(s).`;
    await Promise.all([loadAccounts(), load()]);
  } catch (e: any) {
    accountError.value = e.message ?? 'Synchronisation impossible.';
    if (/priv[éeé]/i.test(e.message ?? '')) {
      openExportForAccount({ steamid: a.steamid, kind: a.kind === 'secondary' ? 'secondary' : 'family', personaName: a.personaName });
    }
    await loadAccounts();
  } finally {
    accountBusy.value = null;
  }
}

/* ── Profil privé : import d'une liste exportée ─────────────────────── */

/** Compte ciblé par la fenêtre « Importer une liste ». */
interface ExportTarget {
  steamid: string;
  kind: 'family' | 'secondary';
  name?: string | null;
}

const exportTarget = ref<ExportTarget | null>(null);
const exportText = ref('');
const exportBusy = ref(false);
const exportError = ref<string | null>(null);
const exportMessage = ref<string | null>(null);
const exportHelpOpen = ref(false);

const EXPORT_SCRIPT_URL = '/bastion-steam-export.user.js';

/**
 * Page « Jeux » du compte concerné : c'est là que le script doit être lancé.
 * On pointe l'adresse par SteamID64 (toujours valable, contrairement à un
 * pseudo d'URL qui peut changer).
 */
const exportGamesUrl = computed(() => {
  const id = (exportTarget.value?.steamid ?? '').trim();
  return /^\d{17}$/.test(id)
    ? `https://steamcommunity.com/profiles/${id}/games/`
    : 'https://steamcommunity.com/';
});

function openExportModal(target: ExportTarget) {
  exportTarget.value = target;
  exportText.value = '';
  exportError.value = null;
  exportMessage.value = null;
}

function closeExportModal() {
  if (exportBusy.value) return;
  exportTarget.value = null;
}

/** Ouvre la fenêtre sur un compte déjà lié (bouton « Importer une liste »). */
function openExportForAccount(a: { steamid: string; kind: 'family' | 'secondary'; personaName?: string | null }) {
  openExportModal({ steamid: a.steamid, kind: a.kind, name: a.personaName ?? null });
}

async function importExportedList() {
  if (!exportTarget.value || exportBusy.value) return;
  exportError.value = null;
  exportMessage.value = null;

  if (!exportText.value.trim()) {
    exportError.value = 'Colle d’abord la liste exportée.';
    return;
  }

  exportBusy.value = true;
  try {
    const r = await apiPost<{ account: LinkedAccount }>('/api/steam-accounts', {
      steamid: exportTarget.value.steamid,
      kind: exportTarget.value.kind,
      gamesText: exportText.value,
    });
    exportMessage.value = `${r.account.gamesCount} jeu(x) importé(s).`;
    exportText.value = '';
    await Promise.all([loadAccounts(), load()]);
    setTimeout(() => {
      if (!exportBusy.value) exportTarget.value = null;
    }, 900);
  } catch (e: any) {
    exportError.value = e.message ?? 'Import impossible.';
  } finally {
    exportBusy.value = false;
  }
}

async function removeAccount(a: AccountRow) {
  accountError.value = null;
  accountMessage.value = null;
  accountBusy.value = a.steamid;
  try {
    await apiDelete('/api/steam-accounts', { steamid: a.steamid });
    accounts.value = accounts.value.filter((x) => x.steamid !== a.steamid);
    accountMessage.value = `« ${a.personaName ?? a.steamid} » retiré.`;
    await load();
  } catch (e: any) {
    accountError.value = e.message ?? 'Retrait impossible.';
  } finally {
    accountBusy.value = null;
  }
}


/* ── Comptes GOG / Epic ──────────────────────────────────────────────── */

/**
 * GOG et Epic n'ont pas de clé d'API : on passe par l'OAuth de leurs clients
 * officiels. Le membre se connecte sur le site de la plateforme, puis colle le
 * code reçu — le serveur échange ce code contre des jetons (chiffrés en base).
 *
 * GOG ne donne que la ludothèque ; Epic donne aussi le temps de jeu total.
 */
interface ExternalAccount {
  id: string;
  platform: 'gog' | 'epic';
  displayName: string | null;
  avatarUrl: string | null;
  profileUrl: string | null;
  gamesCount: number;
  minutes: number;
  lastSyncedAt: string | null;
  lastError: string | null;
}

interface ExternalGame {
  externalId: string;
  name: string;
  imageUrl: string | null;
  minutes: number;
}

const extAccounts = ref<ExternalAccount[]>([]);
const extLogin = ref<{ gog: string; epic: string }>({ gog: '', epic: '' });
const extCode = ref({ gog: '', epic: '' });
const extBusy = ref<string | null>(null);
const extError = ref<string | null>(null);
const extMessage = ref<string | null>(null);
const extGames = ref<Record<string, ExternalGame[]>>({});
const extOpen = ref<string | null>(null);

/** Tous les jeux GOG/Epic du membre, affichés dans la ludothèque. */
interface ExtLibraryGame {
  accountId: string;
  platform: 'gog' | 'epic';
  displayName: string | null;
  externalId: string;
  name: string;
  imageUrl: string | null;
  minutes: number;
}

const extLibrary = ref<ExtLibraryGame[]>([]);

async function loadExternalLibrary() {
  try {
    const r = await apiGet<{ games: ExtLibraryGame[] }>('/api/external-accounts', {
      all: '1',
    });
    extLibrary.value = r.games ?? [];
  } catch {
    /* section secondaire */
  }
}

/** Jeux externes regroupés par plateforme (Epic d'abord : il a des heures). */
const extLibraryByPlatform = computed<Record<'gog' | 'epic', ExtLibraryGame[]>>(() => {
  const groups: Record<'gog' | 'epic', ExtLibraryGame[]> = { gog: [], epic: [] };
  for (const g of extLibrary.value) {
    if (g.platform === 'gog' || g.platform === 'epic') groups[g.platform].push(g);
  }
  for (const key of PLATFORMS) {
    groups[key].sort(
      (a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name, 'fr'),
    );
  }
  return groups;
});

const PLATFORMS = ['gog', 'epic'] as const;
const PLATFORM_LABEL: Record<'gog' | 'epic', string> = { gog: 'GOG', epic: 'Epic' };

function platformCount(platform: 'gog' | 'epic'): number {
  return extAccounts.value.filter((a) => a.platform === platform).length;
}

async function loadExternal() {
  try {
    const r = await apiGet<{
      accounts: ExternalAccount[];
      login: { gog: string; epic: string };
      }>('/api/external-accounts');
    extAccounts.value = r.accounts ?? [];
    extLogin.value = r.login ?? { gog: '', epic: '' };
    await loadExternalLibrary();
  } catch {
    /* section secondaire : le reste du profil reste utilisable */
  }
}

/**
 * Remplit le champ depuis le presse-papiers.
 *
 * Les deux plateformes renvoient sur LEUR page (GOG : page blanche du client
 * Galaxy ; Epic : JSON de redirection) : impossible de revenir ici
 * automatiquement. Le geste utile est donc « copier l'adresse, coller » — ce
 * bouton l'automatise quand le navigateur l'autorise.
 */
async function pasteExternal(platform: 'gog' | 'epic') {
  extError.value = null;
  try {
    const text = await navigator.clipboard.readText();
    if (!text.trim()) {
      extError.value = 'Le presse-papiers est vide : copie d’abord l’adresse de retour.';
      return;
    }
    extCode.value[platform] = text.trim();
  } catch {
    extError.value =
      'Le navigateur a refusé l’accès au presse-papiers : colle manuellement (Ctrl/Cmd+V).';
  }
}

async function linkExternal(platform: 'gog' | 'epic') {
  const code = extCode.value[platform].trim();
  if (!code || extBusy.value) return;

  extError.value = null;
  extMessage.value = null;
  extBusy.value = `link:${platform}`;
  try {
    const r = await apiPost<{ account: { displayName: string | null; gamesCount: number } }>(
      '/api/external-accounts',
      { platform, code },
    );
    extCode.value[platform] = '';
    extMessage.value =
      `${PLATFORM_LABEL[platform]} « ${r.account.displayName ?? 'compte'} » relié — ` +
      `${r.account.gamesCount} jeu(x) importé(s).`;
    await loadExternal();
  } catch (e: any) {
    extError.value = e.message ?? 'Connexion impossible.';
    await loadExternal();
  } finally {
    extBusy.value = null;
  }
}

async function resyncExternal(a: ExternalAccount) {
  extError.value = null;
  extMessage.value = null;
  extBusy.value = a.id;
  try {
    const r = await apiPost<{ account: { gamesCount: number; lastError: string | null } }>(
      '/api/external-accounts',
      { action: 'resync', id: a.id },
    );
    extMessage.value = r.account.lastError
      ? `${a.displayName ?? 'Compte'} : ${r.account.lastError}`
      : `${a.displayName ?? 'Compte'} : ${r.account.gamesCount} jeu(x).`;
    extGames.value = { ...extGames.value, [a.id]: [] };
    await loadExternal();
  } catch (e: any) {
    extError.value = e.message ?? 'Synchronisation impossible.';
  } finally {
    extBusy.value = null;
  }
}

async function removeExternal(a: ExternalAccount) {
  extError.value = null;
  extMessage.value = null;
  extBusy.value = a.id;
  try {
    await apiDelete('/api/external-accounts', { id: a.id });
    extAccounts.value = extAccounts.value.filter((x) => x.id !== a.id);
    extMessage.value = `${PLATFORM_LABEL[a.platform]} « ${a.displayName ?? 'compte'} » retiré.`;
  } catch (e: any) {
    extError.value = e.message ?? 'Retrait impossible.';
  } finally {
    extBusy.value = null;
  }
}

async function toggleExternalGames(a: ExternalAccount) {
  if (extOpen.value === a.id) {
    extOpen.value = null;
    return;
  }
  extOpen.value = a.id;
  if (extGames.value[a.id]?.length) return;

  try {
    const r = await apiGet<{ games: ExternalGame[] }>('/api/external-accounts', {
      account: a.id,
    });
    extGames.value = { ...extGames.value, [a.id]: r.games ?? [] };
  } catch (e: any) {
    extError.value = e.message ?? 'Liste indisponible.';
  }
}

const loading = ref(true);
const error = ref<string | null>(null);
const syncing = ref(false);
const refreshing = ref(false);

// Filtres
const search = ref('');
const sortBy = ref<'playtime' | 'name' | 'recent'>('playtime');
const onlyPlayed = ref(false);
const selectedGenre = ref<string | null>(null);

/**
 * Onglet actif : la ludothèque ou la wishlist.
 * Les deux listes empilées devenaient illisibles (177 + 293 entrées).
 */
const tab = ref<'games' | 'wishlist' | 'accounts' | 'twitch' | 'visibility'>('games');

/**
 * Ce que les autres voient de moi (réglé ici, appliqué par l'API).
 * Par défaut tout est fermé : personne n'est exposé sans l'avoir voulu.
 */
const visibility = ref({ gamesPublic: false, profilePublic: false });
const visibilitySaving = ref(false);
const visibilityMessage = ref<string | null>(null);

async function loadVisibility() {
  try {
    const r = await apiGet<{ gamesPublic: boolean; profilePublic: boolean }>(
      '/api/profile-settings',
    );
    visibility.value = { gamesPublic: r.gamesPublic, profilePublic: r.profilePublic };
  } catch {
    /* section secondaire */
  }
}

async function saveVisibility(patch: { gamesPublic?: boolean; profilePublic?: boolean }) {
  visibilitySaving.value = true;
  visibilityMessage.value = null;
  try {
    const r = await apiPost<{ gamesPublic: boolean; profilePublic: boolean }>(
      '/api/profile-settings',
      patch,
    );
    visibility.value = { gamesPublic: r.gamesPublic, profilePublic: r.profilePublic };
    visibilityMessage.value = 'Réglage enregistré.';
  } catch (e: any) {
    visibilityMessage.value = e.message ?? 'Enregistrement impossible.';
  } finally {
    visibilitySaving.value = false;
  }
}

async function load(silent = false) {
  if (!silent) loading.value = true;
  else refreshing.value = true;
  error.value = null;
  try {
    const data = await apiGet<{
      ok: boolean;
      games: ProfileGame[] | null;
      stats: Stats | null;
      wishlist: WishItem[] | null;
      steam?: { wishlistVisible?: boolean } | null;
    }>('/api/me', { games: '1' });
    games.value = data.games ?? [];
    stats.value = data.stats ?? null;
    wishlist.value = data.wishlist ?? [];
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

/**
 * Progression de l'enrichissement (genres, prix, dates) sur les jeux du membre.
 * Sert de barre de progression, comme sur la page « jeux en commun ».
 */
const enrichProgress = computed(() => {
  const total = stats.value?.totalGames ?? 0;
  const enriched = stats.value?.enrichedGames ?? 0;
  return {
    total,
    enriched,
    pending: Math.max(0, total - enriched),
    pct: total > 0 ? Math.round((enriched / total) * 100) : 0,
  };
});

/** Jeux dont le nom n'est pas encore connu (affichés « App <id> »). */
const unidentifiedCount = computed(() => {
  const inWish = wishlist.value.filter((w) => /^App \d+$/.test(w.name)).length;
  const inGames = games.value.filter((g) => /^App \d+$/.test(g.name)).length;
  return inWish + inGames;
});

/**
 * LA ludothèque : Steam + GOG + Epic, fusionnés.
 *
 * Un jeu présent sur plusieurs plateformes n'apparaît qu'une fois (appariement
 * par titre) et porte les badges correspondants. Le temps de jeu Steam reste
 * prioritaire ; s'il est nul, on prend celui d'Epic (seule plateforme qui en
 * publie).
 */
const libraryGames = computed<ProfileGame[]>(() =>
  mergeLibraries<ProfileGame>(games.value as unknown as ProfileGame[], extLibrary.value, (ext) => ({
    appid: null,
    source: ext.platform,
    name: ext.name,
    headerImage: ext.imageUrl,
    genres: [],
    tags: [],
    enriched: false,
    playtime: ext.minutes,
    playtime2Weeks: 0,
    cheapestPrice: null,
    cheapestStore: null,
    cheapestCurrency: null,
    steamPrice: null,
    steamInitialPrice: null,
    steamDiscount: null,
    steamCurrency: null,
    reviewScore: null,
    reviewPositive: null,
    reviewNegative: null,
    releaseDate: null,
    playModes: [],
    platforms: [ext.platform],
    external: [
      { platform: ext.platform, accountName: ext.displayName ?? null, minutes: ext.minutes },
    ],
  })),
);

/**
 * Chiffres de la ludothèque FUSIONNÉE (Steam + GOG + Epic).
 *
 * Les totaux de l'API ne concernent que Steam : affichés tels quels à côté
 * d'une liste de 695 jeux, ils donnaient l'impression d'un bug.
 */
const libraryStats = computed(() => {
  const total = libraryGames.value.length;
  const minutes = libraryGames.value.reduce((sum, g) => sum + g.playtime, 0);
  const played = libraryGames.value.filter((g) => g.playtime > 0).length;
  return {
    total,
    minutes,
    played,
    average: played > 0 ? Math.round(minutes / played) : 0,
  };
});

/** Nombre de comptes gérés : Steam (secondaires/famille) + GOG + Epic. */
const totalAccounts = computed(() => accounts.value.length + extAccounts.value.length);

const platformTotals = computed(() => {
  const counts: Record<string, number> = { steam: 0, gog: 0, epic: 0 };
  for (const game of extLibrary.value) {
    counts[game.platform] = (counts[game.platform] ?? 0) + 1;
  }
  counts.steam = games.value.length;
  return counts;
});

const genres = computed(() => {
  const counts = new Map<string, number>();
  for (const g of libraryGames.value) {
    for (const genre of g.genres) counts.set(genre, (counts.get(genre) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, count]) => ({ name, count }));
});

const filtered = computed(() => {
  let list = libraryGames.value;

  if (onlyPlayed.value) list = list.filter((g) => g.playtime > 0);
  if (selectedGenre.value) {
    list = list.filter((g) => g.genres.includes(selectedGenre.value!));
  }

  const q = search.value.trim().toLowerCase();
  if (q) list = list.filter((g) => g.name.toLowerCase().includes(q));

  const sorted = [...list];
  if (sortBy.value === 'name') sorted.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  else if (sortBy.value === 'recent') sorted.sort((a, b) => b.playtime2Weeks - a.playtime2Weeks);
  else sorted.sort((a, b) => b.playtime - a.playtime);

  return sorted;
});

async function sync() {
  syncing.value = true;
  error.value = null;
  try {
    const r = await apiPost<any>('/api/sync');
    if (!r.ok) error.value = r.message ?? 'Synchronisation impossible.';
    await refresh();
    await load();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    syncing.value = false;
  }
}

/**
 * MISE À JOUR À CHAUD
 * Tant qu'il reste des jeux non identifiés, l'enrichissement tourne en
 * arrière-plan (fonction planifiée Netlify). On recharge donc la page
 * périodiquement pour voir les noms, genres et prix apparaître, sans F5.
 *
 * La boucle s'arrête d'elle-même quand tout est identifié, et met en pause
 * quand l'onglet est en arrière-plan (économie de requêtes).
 */
const POLL_MS = 15_000;
let pollTimer: ReturnType<typeof setInterval> | null = null;
/** Reflet réactif de l'état de la boucle (pollTimer n'est pas une ref). */
const pollingActive = ref(false);

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  pollingActive.value = false;
}

function startPolling() {
  if (pollTimer) return;
  pollingActive.value = true;
  pollTimer = setInterval(async () => {
    // Onglet inactif ou requête déjà en cours : on ne fait rien.
    if (document.hidden || refreshing.value) return;

    await load(true);

    // Plus rien à identifier NI à enrichir : la boucle a rempli son rôle.
    if (unidentifiedCount.value === 0 && enrichProgress.value.pending === 0) {
      stopPolling();
      return;
    }

    // La pompe s'arrête au bout de PUMP_MAX_CALLS : si du travail reste, on la
    // relance au lieu de laisser l'affichage figé jusqu'au prochain passage du
    // cron (qui peut mettre plusieurs minutes).
    if (!pumpTimer) {
      pumpCalls = 0;
      startPump();
    }
  }, POLL_MS);
}

/** Y a-t-il encore des données à rafraîchir automatiquement ? */
const autoUpdating = computed(
  () =>
    pollingActive.value &&
    (unidentifiedCount.value > 0 || enrichProgress.value.pending > 0),
);

/**
 * ACCÉLÉRATION DE L'ENRICHISSEMENT
 * -------------------------------
 * Le cron traite la file en arrière-plan, mais son débit est plafonné par les
 * API externes (Steam, CheapShark). Quand un membre vient de synchroniser sa
 * ludothèque, on enchaîne donc des appels courts depuis le navigateur : ils
 * utilisent la même file, avec la même protection contre les doublons, et
 * multiplient le débit pendant la visite.
 *
 * La boucle s'arrête d'elle-même : plus rien en attente, onglet masqué, ou
 * plafond d'appels atteint (pour ne pas tourner indéfiniment).
 */
const PUMP_INTERVAL_MS = 400;
const PUMP_MAX_CALLS = 60;
let pumpTimer: ReturnType<typeof setTimeout> | null = null;
let pumpCalls = 0;

function stopPump() {
  if (pumpTimer) {
    clearTimeout(pumpTimer);
    pumpTimer = null;
  }
}

async function pumpEnrichment() {
  pumpTimer = null;

  if (pumpCalls >= PUMP_MAX_CALLS) return;

  // Onglet en arrière-plan : on ralentit au lieu de marteler le serveur.
  if (document.hidden) {
    pumpTimer = setTimeout(pumpEnrichment, 3000);
    return;
  }

  pumpCalls++;

  try {
    const r = await apiPost<{
      ok: boolean;
      metaDone: number;
      priceDone: number;
      metaPending: number;
      pricePending: number;
    }>('/api/enrich');

    const left = (r.metaPending ?? 0) + (r.pricePending ?? 0);

    // Rafraîchit l'affichage régulièrement, sans recharger à chaque appel.
    if (r.metaDone > 0 || r.priceDone > 0 || pumpCalls % 3 === 0) {
      await load(true);
    }

    if (left === 0) {
      stopPolling();
      return;
    }

    pumpTimer = setTimeout(pumpEnrichment, PUMP_INTERVAL_MS);
  } catch {
    // Erreur réseau ou 429 : on retente une fois, plus tard.
    if (pumpCalls < PUMP_MAX_CALLS) {
      pumpTimer = setTimeout(pumpEnrichment, 3000);
    }
  }
}

function startPump() {
  if (pumpTimer) return;
  pumpCalls = 0;
  pumpTimer = setTimeout(pumpEnrichment, 0);
}

onMounted(async () => {
  await Promise.all([
    load(),
    loadAccounts(),
    loadExternal(),
    loadTwitch(),
    loadNotifications(),
    loadVisibility(),
  ]);
  if (unidentifiedCount.value > 0 || enrichProgress.value.pending > 0) {
    startPolling();
    if (unidentifiedCount.value > 0) startPump();
  }
});

onUnmounted(() => {
  stopPolling();
  stopPump();
});
</script>

<template>
  <div>
    <!-- En-tête de profil -->
    <section class="card mb-6">
      <div class="flex flex-wrap items-center gap-4">
        <img
          v-if="me.discord?.avatarUrl"
          :src="me.discord.avatarUrl"
          :alt="displayName"
          class="h-16 w-16 rounded-full border border-line"
        />
        <div
          v-else
          class="flex h-16 w-16 items-center justify-center rounded-full border border-line bg-app-surface2 text-xl font-bold text-brand"
        >
          {{ displayName.slice(0, 1).toUpperCase() }}
        </div>

        <div class="min-w-0">
          <h1 class="text-2xl font-bold text-fg-strong">{{ displayName }}</h1>
          <p class="text-sm text-fg-muted">
            <template v-if="me.discord">@{{ me.discord.username }}</template>
            <template v-if="me.steam">
              · Steam : <span class="text-fg">{{ me.steam.personaName }}</span>
            </template>
          </p>
          <p class="mt-1 text-xs text-fg-faint">
            <template v-if="me.steam?.lastSyncAt">
              Dernière synchronisation :
              {{ new Date(me.steam.lastSyncAt).toLocaleString('fr-FR') }}
            </template>
            <template v-else>Jamais synchronisé</template>
          </p>
        </div>

        <div class="ml-auto flex gap-2">
          <button class="btn-primary text-sm" :disabled="syncing" @click="sync">
            {{ syncing ? 'Synchronisation…' : 'Synchroniser' }}
          </button>
        </div>
      </div>

      <p v-if="error" class="mt-3 text-sm text-danger">{{ error }}</p>

      <p v-if="!me.steam" class="mt-3 text-sm text-warn">
        Aucun compte Steam relié — va sur l'accueil pour le relier.
      </p>
    </section>

    <!-- Aucune donnée -->
    <div v-if="!loading && me.steam && games.length === 0" class="card py-12 text-center">
      <p class="text-fg-muted">Aucun jeu en base pour l'instant.</p>
      <button class="btn-primary mt-4 text-sm" :disabled="syncing" @click="sync">
        Synchroniser ma ludothèque
      </button>
    </div>

    <template v-else>
      <!-- Jeux en cours d'identification -->
      <div v-if="unidentifiedCount > 0" class="alert alert-info mb-4">
        <div class="mb-1 flex items-center gap-2">
          <span class="relative flex h-2 w-2">
            <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-75"></span>
            <span class="relative inline-flex h-2 w-2 rounded-full bg-brand"></span>
          </span>
          <span class="text-[11px] font-semibold uppercase tracking-wide">
            Mise à jour automatique
          </span>
          <span v-if="refreshing" class="text-[11px] text-fg-muted">actualisation…</span>
        </div>
        <p class="text-xs">
          <strong>{{ unidentifiedCount }} jeu(x)</strong> sont en cours d'identification
          et s'affichent provisoirement sous la forme « App 12345 ». Les noms,
          genres et prix se remplissent automatiquement —
          <template v-if="autoUpdating">
            accéléré tant que tu restes sur cette page.
          </template>
          <template v-else>
            tu peux revenir un peu plus tard.
          </template>
        </p>
      </div>

      <!-- Enrichissement des données du profil -->
      <div v-if="stats && enrichProgress.pending > 0" class="card mb-6">
        <div class="flex items-center justify-between gap-3 text-sm">
          <span class="text-fg">
            Enrichissement des genres — {{ enrichProgress.enriched }} /
            {{ enrichProgress.total }} jeux
          </span>
          <span class="text-brand">{{ enrichProgress.pct }} %</span>
        </div>
        <div class="mt-2 h-2 overflow-hidden rounded bg-app-surface2">
          <div
            class="stripes h-full rounded bg-brand/60 transition-all"
            :style="{ width: enrichProgress.pct + '%' }"
          ></div>
        </div>
        <p class="mt-2 text-xs text-fg-faint">
          Les métadonnées (noms, genres, prix) se remplissent automatiquement en
          arrière-plan. Cette page se met à jour toute seule
          <template v-if="autoUpdating"> — accéléré tant que tu restes ici.</template>.
        </p>
      </div>

      <!-- Statistiques -->
      <section v-if="stats" class="mb-6 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <div class="card">
          <p class="text-xs uppercase tracking-wide text-fg-faint">Jeux possédés</p>
          <p class="mt-1 text-2xl font-bold text-fg-strong">{{ libraryStats.total }}</p>
          <p class="text-xs text-fg-faint">
            {{ libraryStats.total - libraryStats.played }} jamais lancés
          </p>
        </div>
        <div class="card">
          <p class="text-xs uppercase tracking-wide text-fg-faint">Temps de jeu total</p>
          <p class="mt-1 text-2xl font-bold text-brand">
            {{ formatPlaytime(libraryStats.minutes) }}
          </p>
          <p class="text-xs text-fg-faint">{{ libraryStats.played }} jeux lancés</p>
        </div>
        <div class="card">
          <p class="text-xs uppercase tracking-wide text-fg-faint">Temps moyen / jeu</p>
          <p class="mt-1 text-2xl font-bold text-fg-strong">
            {{ formatPlaytime(libraryStats.average) }}
          </p>
          <p class="text-xs text-fg-faint">sur les jeux joués</p>
        </div>
        <div class="card">
          <p class="text-xs uppercase tracking-wide text-fg-faint">Genres identifiés</p>
          <p class="mt-1 text-2xl font-bold text-fg-strong">{{ stats.enrichedGames }}</p>
          <p class="text-xs text-fg-faint">jeux Steam enrichis</p>
        </div>
      </section>

      <!-- Goûts par genre -->
      <section v-if="stats && stats.topGenres.length" class="card mb-6">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h2 class="font-semibold text-fg-strong">Tes styles de jeu</h2>
          <p class="text-[11px] text-fg-faint">par temps de jeu réel</p>
        </div>
        <!-- Grille compacte : en pleine largeur, chaque ligne étirait le nom
             jusqu'aux heures et laissait un vide immense au milieu. -->
        <ol class="mt-4 grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-3 lg:grid-cols-4">
          <li
            v-for="(g, i) in stats.topGenres"
            :key="g.name"
            class="flex items-baseline gap-2 text-xs"
          >
            <span class="w-3 shrink-0 text-right text-[10px] text-fg-faint">{{ i + 1 }}</span>
            <span class="min-w-0 flex-1 truncate text-fg">{{ g.name }}</span>
            <span class="shrink-0 text-[11px] text-fg-muted">{{ formatPlaytime(g.minutes) }}</span>
          </li>
        </ol>
      </section>

      <!-- Sélecteur : ludothèque / wishlist / comptes / twitch / visibilité -->
      <section class="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <button
          class="card-flat text-left transition hover:border-brand/50"
          :class="tab === 'games' ? '!border-brand ring-1 ring-brand/30' : ''"
          @click="tab = 'games'"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <p class="text-xs uppercase tracking-wide text-fg-faint">Ma ludothèque</p>
              <p class="mt-1 font-display text-2xl font-bold text-fg-strong">
                {{ libraryGames.length }}
              </p>
              <p
                v-if="platformTotals.gog || platformTotals.epic"
                class="mt-1 text-[10px] leading-snug text-fg-faint"
              >
                <span class="block">
                  Steam {{ platformTotals.steam }} · GOG {{ platformTotals.gog }}
                </span>
                <span class="block">Epic {{ platformTotals.epic }}</span>
              </p>
              <!-- Détail des jeux qui ne viennent pas du compte principal :
                   sans ça, le total semblait inclure des jeux « fantômes ». -->
              <p v-if="(stats?.sharedGames ?? 0) > 0" class="mt-1 text-[10px] leading-snug text-fg-faint">
                {{ stats?.familyGames ?? 0 }} famille ·
                {{ stats?.secondaryGames ?? 0 }} secondaire
              </p>
            </div>
            <span class="text-2xl">🎮</span>
          </div>
        </button>

        <button
          class="card-flat text-left transition hover:border-brand/50"
          :class="tab === 'wishlist' ? '!border-brand ring-1 ring-brand/30' : ''"
          @click="tab = 'wishlist'"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <p class="text-xs uppercase tracking-wide text-fg-faint">Ma wishlist</p>
              <p class="mt-1 font-display text-2xl font-bold text-fg-strong">
                {{ wishlist.length }}
              </p>
              <p class="mt-0.5 text-xs text-fg-muted">
                <template v-if="wishlist.some((w) => w.playableNow)">
                  {{ wishlist.filter((w) => w.playableNow).length }} déjà jouable(s) dans le groupe
                </template>
                <template v-else>jeux souhaités</template>
              </p>
            </div>
            <span class="text-2xl">⭐</span>
          </div>
        </button>


        <!-- Gestion des comptes : cette tuile EST le sélecteur de l'onglet.
             Sans elle, l'onglet « Comptes » devenait inatteignable. -->
        <button
          class="card-flat text-left transition hover:border-brand/50"
          :class="tab === 'accounts' ? '!border-brand ring-1 ring-brand/30' : ''"
          @click="tab = 'accounts'"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <p class="text-xs uppercase tracking-wide text-fg-faint">Mes comptes</p>
              <p class="mt-1 font-display text-2xl font-bold text-fg-strong">
                {{ totalAccounts }}
              </p>
              <p class="mt-0.5 text-xs text-fg-muted">
                Steam{{ extAccounts.length ? ' · GOG · Epic' : ' (secondaire/famille)' }}
              </p>
            </div>
            <span class="text-2xl">🔗</span>
          </div>
        </button>

        <button
          class="card-flat text-left transition hover:border-brand/50"
          :class="tab === 'twitch' ? '!border-brand ring-1 ring-brand/30' : ''"
          @click="tab = 'twitch'"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <p class="text-xs uppercase tracking-wide text-fg-faint">Twitch</p>
              <p class="mt-1 truncate font-display text-lg font-bold text-fg-strong">
                {{ twitch?.login ?? '—' }}
              </p>
              <p class="mt-0.5 text-xs text-fg-muted">
                {{ twitch ? 'chaîne reliée' : 'relier ma chaîne' }}
              </p>
            </div>
            <span class="text-2xl">🎥</span>
          </div>
        </button>

        <!-- Visibilité : ce que voient les visiteurs non connectés. -->
        <button
          class="card-flat text-left transition hover:border-brand/50"
          :class="tab === 'visibility' ? '!border-brand ring-1 ring-brand/30' : ''"
          @click="tab = 'visibility'"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <p class="text-xs uppercase tracking-wide text-fg-faint">Visibilité</p>
              <p class="mt-1 font-display text-2xl font-bold text-fg-strong">
                {{ visibility.profilePublic || visibility.gamesPublic ? 'Public' : 'Membres' }}
              </p>
              <p class="mt-0.5 text-xs text-fg-muted">
                {{ visibility.profilePublic ? 'fiche visible' : 'fiche fermée' }}
              </p>
            </div>
            <span class="text-2xl">👁</span>
          </div>
        </button>
      </section>

      <!-- Visibilité : réglages personnels, appliqués par l'API -->
      <section v-if="tab === 'visibility'" class="card mb-6">
        <h2 class="font-semibold text-fg-strong">Qui peut voir quoi ?</h2>
        <p class="mt-1 max-w-2xl text-xs text-fg-muted">
          Les membres connectés du site voient toujours ta ludothèque. Ces deux réglages ne
          concernent que les <strong>visiteurs non connectés</strong> — et ils sont fermés par
          défaut.
        </p>

        <div class="mt-4 space-y-3">
          <div
            class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line px-3 py-3"
          >
            <div class="min-w-0">
              <p class="text-sm font-medium text-fg-strong">Afficher mes chiffres en public</p>
              <p class="mt-0.5 text-xs text-fg-muted">
                Nombre de jeux et temps de jeu, dans l'annuaire des membres et sur ma fiche.
              </p>
            </div>
            <button
              type="button"
              class="btn-ghost shrink-0 text-sm"
              :disabled="visibilitySaving"
              @click="saveVisibility({ gamesPublic: !visibility.gamesPublic })"
            >
              {{ visibility.gamesPublic ? 'Public' : 'Masqué' }}
            </button>
          </div>

          <div
            class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line px-3 py-3"
          >
            <div class="min-w-0">
              <p class="text-sm font-medium text-fg-strong">Ouvrir ma fiche aux visiteurs</p>
              <p class="mt-0.5 text-xs text-fg-muted">
                Sans connexion, on peut consulter ma ludothèque (Steam, GOG, Epic). Ma wishlist
                reste réservée aux membres.
              </p>
            </div>
            <button
              type="button"
              class="btn-ghost shrink-0 text-sm"
              :disabled="visibilitySaving"
              @click="saveVisibility({ profilePublic: !visibility.profilePublic })"
            >
              {{ visibility.profilePublic ? 'Ouverte' : 'Fermée' }}
            </button>
          </div>
        </div>

        <p v-if="visibilityMessage" class="mt-3 text-xs text-fg-muted">{{ visibilityMessage }}</p>

        <p class="mt-4 text-xs text-fg-faint">
          Ton pseudo Steam n'est jamais affiché à un visiteur non connecté.
          <router-link
            v-if="me.discord?.id"
            :to="`/membres/${me.discord.id}`"
            class="text-brand hover:underline"
          >
            Voir ma fiche telle qu'elle apparaît →
          </router-link>
        </p>
      </section>

      <!-- Comptes Steam liés -->
      <section v-if="tab === 'accounts'" class="card mb-6">
        <h2 class="font-semibold text-fg-strong">Mes comptes Steam</h2>
        <p class="mt-1 max-w-2xl text-sm text-fg-muted">
          Steam ne transmet que les jeux <strong class="text-fg">achetés par ton compte
          principal</strong>. Un second compte, ou la bibliothèque de ta famille (Steam
          Families), reste invisible : déclare-les ici pour les faire entrer dans ta
          ludothèque.
        </p>

        <!-- Compte principal + comptes liés : même présentation -->
        <ul class="mt-4 space-y-2">
          <li
            v-for="a in accountRows"
            :key="a.key"
            class="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-app-elevated p-3"
          >
            <img
              v-if="a.avatarUrl"
              :src="a.avatarUrl"
              alt=""
              class="h-10 w-10 shrink-0 rounded object-cover"
              loading="lazy"
            />
            <div
              v-else
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-app-surface2 text-sm font-semibold text-fg-muted"
            >
              {{ (a.personaName ?? '?').charAt(0).toUpperCase() }}
            </div>

            <div class="min-w-0 flex-1">
              <p class="flex flex-wrap items-center gap-2 text-sm font-medium text-fg-strong">
                <span class="truncate">{{ a.personaName ?? a.steamid }}</span>
                <span class="badge" :class="accountBadgeClass(a.kind)">
                  {{ accountBadge(a.kind) }}
                </span>
              </p>
              <p class="text-[11px] text-fg-faint">
                {{ a.gamesCount }} jeu{{ a.gamesCount > 1 ? 'x' : '' }}
                <template v-if="!a.isMain && (a.importedCount ?? 0) > a.gamesCount">
                  (sur {{ a.importedCount }} importés)
                </template>
                <template v-if="a.isMain"> · synchronisé automatiquement</template>
                <template v-else-if="a.lastSyncedAt">
                  · synchronisé le {{ new Date(a.lastSyncedAt).toLocaleString('fr-FR') }}
                </template>
              </p>
              <p v-if="a.lastError" class="mt-1 text-[11px] text-danger">{{ a.lastError }}</p>
            </div>

            <div class="flex items-center gap-1">
              <a
                :href="a.profileUrl"
                target="_blank"
                rel="noopener"
                class="rounded px-2 py-1 text-xs text-brand transition hover:bg-brand-soft"
              >
                Profil Steam ↗
              </a>
              <button
                v-if="a.isMain"
                class="rounded px-2 py-1 text-xs text-fg-muted transition hover:bg-app-surface2 hover:text-fg-strong disabled:opacity-50"
                :disabled="syncing"
                @click="sync()"
              >
                {{ syncing ? '…' : 'Resynchroniser' }}
              </button>
              <template v-else>
                <button
                  class="rounded px-2 py-1 text-xs text-fg-muted transition hover:bg-app-surface2 hover:text-fg-strong disabled:opacity-50"
                  :disabled="accountBusy === a.steamid"
                  @click="resyncAccount(a)"
                >
                  {{ accountBusy === a.steamid ? '…' : 'Resynchroniser' }}
                </button>
                <button
                  class="rounded px-2 py-1 text-xs text-danger transition hover:bg-danger-soft disabled:opacity-50"
                  :disabled="accountBusy === a.steamid"
                  @click="removeAccount(a)"
                >
                  Retirer
                </button>
              </template>
            </div>
          </li>
        </ul>

        <p v-if="!accountRows.length" class="mt-4 text-sm text-fg-faint">
          Aucun compte Steam lié.
        </p>

        <p class="mt-3 text-[11px] text-fg-faint">
          Les compteurs ne sont pas ceux du client Steam : un jeu déjà présent dans
          un autre compte n'est pas compté deux fois, et Steam compte différemment
          les jeux gratuits, les outils et les démos.
        </p>


        <!-- Ajout -->
        <div class="mt-5 rounded-lg border border-dashed border-line-strong p-3">
          <p class="text-xs font-medium text-fg-muted">Ajouter un compte</p>

          <div class="mt-2 flex flex-wrap gap-2">
            <input
              v-model="accountValue"
              type="text"
              class="input min-w-[240px] flex-1"
              placeholder="Lien de profil Steam ou identifiant d’URL personnalisée"
              @keydown.enter.prevent="addAccount"
            />
            <button
              class="btn-primary text-sm"
              :disabled="!!accountBusy || !accountValue.trim() || accounts.length >= maxAccounts"
              @click="addAccount"
            >
              {{ accountBusy === 'new' ? 'Import…' : 'Ajouter' }}
            </button>
          </div>

          <!-- Type de compte : le point clé de la demande -->
          <div class="mt-3 grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              class="rounded-lg border px-3 py-2 text-left text-sm transition"
              :class="
                accountKind === 'family'
                  ? 'border-brand bg-brand-soft text-fg-strong'
                  : 'border-line bg-app-elevated text-fg-muted hover:border-line-strong'
              "
              @click="accountKind = 'family'"
            >
              <span class="block font-medium">Compte famille</span>
              <span class="text-[11px] text-fg-faint">
                Bibliothèque d’un proche (Steam Families)
              </span>
            </button>
            <button
              type="button"
              class="rounded-lg border px-3 py-2 text-left text-sm transition"
              :class="
                accountKind === 'secondary'
                  ? 'border-brand bg-brand-soft text-fg-strong'
                  : 'border-line bg-app-elevated text-fg-muted hover:border-line-strong'
              "
              @click="accountKind = 'secondary'"
            >
              <span class="block font-medium">Compte secondaire</span>
              <span class="text-[11px] text-fg-faint">Ton deuxième compte Steam</span>
            </button>
          </div>

          <p class="mt-2 text-[11px] text-fg-faint">
            Le profil Steam doit être <strong class="text-fg-muted">public</strong> et la
            liste de jeux visible. {{ accounts.length }}/{{ maxAccounts }} comptes liés.
            <button
              type="button"
              class="ml-1 underline decoration-dotted text-brand transition hover:text-fg-strong"
              @click="openExportModal({ steamid: '', kind: accountKind, name: null })"
            >
              Profil privé ? Importer une liste
            </button>
          </p>
        </div>

        <p v-if="accountError" class="mt-3 text-xs text-danger">{{ accountError }}</p>
        <p v-else-if="accountMessage" class="mt-3 text-xs text-ok">{{ accountMessage }}</p>
      </section>

      <!-- Toute la bibliothèque familiale (jeton Steam) -->
      <section v-if="tab === 'accounts'" class="card mb-6">
        <h2 class="font-semibold text-fg-strong">Toute la bibliothèque familiale</h2>
        <p class="mt-1 max-w-2xl text-sm text-fg-muted">
          Un compte famille ne s’importe que si son profil Steam est
          <strong class="text-fg">public</strong>. Pour récupérer la bibliothèque familiale
          <strong class="text-fg">complète</strong> — y compris les jeux d’un proche qui
          garde son profil privé — colle un jeton de <em>ta</em> session Steam : Steam
          renvoie alors tous les jeux partagés dans ta famille, avec leur propriétaire.
          Personne d’autre n’a rien à changer à ses réglages de confidentialité.
        </p>

        <!-- État du jeton -->
        <div
          v-if="family"
          class="mt-4 rounded-lg border border-line bg-app-elevated p-3 text-sm"
        >
          <p class="flex flex-wrap items-center gap-2 font-medium text-fg-strong">
            <span>{{ family.gamesCount }} jeu(x) partagé(s)</span>
            <span v-if="family.familyName" class="badge bg-ok-soft text-ok">
              {{ family.familyName }}
            </span>
            <span v-if="family.memberCount" class="badge bg-app-surface2 text-fg-muted">
              {{ family.memberCount }} membres
            </span>
            <span
              v-if="family.expired"
              class="badge bg-danger-soft text-danger"
              title="Steam ne rafraîchit plus la liste tant qu’un nouveau jeton n’est pas collé"
            >
              Jeton expiré
            </span>
          </p>
          <p class="mt-1 text-[11px] text-fg-faint">
            <template v-if="family.lastSyncedAt">
              Dernier import le {{ new Date(family.lastSyncedAt).toLocaleString('fr-FR') }}
            </template>
            <template v-if="family.expiresAt">
              · jeton valable jusqu’au {{ new Date(family.expiresAt).toLocaleString('fr-FR') }}
            </template>
            <template v-if="family.hasRefreshToken"> · renouvellement automatique activé</template>
          </p>
          <p v-if="family.lastError" class="mt-1 text-[11px] text-danger">
            {{ family.lastError }}
          </p>
        </div>

        <!-- Jeton -->
        <div class="mt-4 rounded-lg border border-dashed border-line-strong p-3">
          <p class="text-xs font-medium text-fg-muted">
            {{ family ? 'Remplacer le jeton' : 'Coller un jeton' }}
          </p>
          <input
            v-model="familyTokenInput"
            type="password"
            autocomplete="off"
            spellcheck="false"
            class="input mt-2 w-full font-mono text-xs"
            placeholder="eyJhbGciOi… (webapi_token de ta session Steam)"
            @keydown.enter.prevent="saveFamilyToken()"
          />
          <input
            v-model="familyRefreshInput"
            type="password"
            autocomplete="off"
            spellcheck="false"
            class="input mt-2 w-full font-mono text-xs"
            placeholder="Optionnel : cookie steamRefresh_steam (renouvellement automatique)"
          />

          <details class="mt-2" :open="familyHelpOpen" @toggle="familyHelpOpen = ($event.target as HTMLDetailsElement).open">
            <summary class="cursor-pointer text-[11px] text-brand">
              Comment récupérer le jeton ?
            </summary>
            <div class="mt-2 space-y-2 text-[11px] leading-relaxed text-fg-muted">
              <p>
                1. Connecte-toi sur <strong class="text-fg">store.steampowered.com</strong>
                avec le compte Steam lié à ce profil — n’importe quelle page du magasin
                fait l’affaire (la page « Gestion de la famille » marche aussi).
              </p>
              <p>
                2. Ouvre la console du navigateur (<kbd>F12</kbd> → onglet
                <em>Console</em>) et colle cette ligne, puis <kbd>Entrée</kbd> :
              </p>
              <div class="flex items-start gap-2">
                <code class="flex-1 overflow-x-auto rounded bg-app-surface2 p-2 text-[10px] text-fg">{{
                  STEAM_TOKEN_SNIPPET
                }}</code>
                <button
                  class="rounded px-2 py-1 text-[10px] text-brand transition hover:bg-brand-soft"
                  @click="copySteamSnippet"
                >
                  Copier
                </button>
              </div>
              <p>
                3. Le jeton s’affiche dans la console et part dans le presse-papiers :
                colle-le ci-dessus, puis « Importer ».
              </p>
              <p class="text-fg-faint">
                Si la console affiche <code class="text-fg-muted">undefined</code> : tu
                n’es pas connecté sur le magasin, ou le navigateur bloque le
                presse-papiers — le jeton est de toute façon écrit juste au-dessus, tu
                peux le copier à la main. Autre méthode : <kbd>F12</kbd> → onglet
                <em>Réseau</em>, filtre <code class="text-fg-muted">GetSharedLibraryApps</code>,
                et copie la valeur de <code class="text-fg-muted">access_token</code> dans
                l’URL de la requête.
              </p>
              <p class="text-fg-faint">
                Il ne permet que de <strong class="text-fg-muted">lire</strong> la liste des
                jeux partagés — pas d’acheter, pas de se connecter à ton compte. Il expire
                au bout d’environ 24 h : colle le cookie
                <code class="text-fg-muted">steamRefresh_steam</code> (DevTools →
                Application → Cookies → store.steampowered.com) et le site se renouvellera
                tout seul.
              </p>
            </div>
          </details>

          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button
              class="btn-primary text-sm"
              :disabled="familyBusy || !familyTokenInput.trim()"
              @click="saveFamilyToken()"
            >
              {{ familyBusy ? 'Import…' : 'Importer' }}
            </button>
            <button
              v-if="family"
              class="rounded px-2 py-1 text-xs text-fg-muted transition hover:bg-app-surface2 hover:text-fg-strong disabled:opacity-50"
              :disabled="familyBusy"
              @click="saveFamilyToken(true)"
            >
              Resynchroniser
            </button>
            <button
              v-if="family"
              class="rounded px-2 py-1 text-xs text-danger transition hover:bg-danger-soft disabled:opacity-50"
              :disabled="familyBusy"
              @click="removeFamilyToken"
            >
              Retirer
            </button>
          </div>
        </div>

        <p v-if="familyError" class="mt-3 text-xs text-danger">{{ familyError }}</p>
        <p v-else-if="familyMessage" class="mt-3 text-xs text-ok">{{ familyMessage }}</p>
      </section>

      <!-- Comptes GOG / Epic -->
      <section v-if="tab === 'accounts'" class="card mb-6">
        <h2 class="font-semibold text-fg-strong">Mes comptes GOG et Epic</h2>
        <p class="mt-1 max-w-2xl text-sm text-fg-muted">
          Steam ne voit que Steam. Si tu possèdes aussi des jeux sur
          <strong class="text-fg">GOG</strong> ou <strong class="text-fg">Epic</strong>,
          relie ces comptes pour les faire apparaître ici. Epic transmet le temps de jeu,
          GOG seulement la liste.
        </p>

        <div
          v-for="platform in PLATFORMS"
          :key="platform"
          class="mt-5 rounded-lg border border-line bg-app-elevated p-4"
        >
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="text-sm font-semibold text-fg-strong">
              {{ PLATFORM_LABEL[platform] }}
            </h3>
            <span
              v-if="platform === 'gog'"
              class="text-[11px] text-fg-faint"
            >
              liste des jeux uniquement
            </span>
            <span v-else class="text-[11px] text-fg-faint">
              liste + temps de jeu
            </span>
          </div>

          <div class="mt-2 rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-[11px] leading-relaxed text-warn">
            <template v-if="platform === 'gog'">
              <strong>Pas de retour automatique sur le site :</strong> GOG n’accepte qu’une
              adresse de retour fixe (celle de son client Galaxy). Après la connexion, la page
              reste <strong>blanche — c’est normal</strong>. Le code est dans
              <strong>l’adresse</strong> : copie-la en entier puis colle-la ci-dessous.
            </template>
            <template v-else>
              <strong>Pas de retour automatique sur le site :</strong> Epic renvoie sur sa
              propre page, qui affiche un <strong>JSON</strong>. Copie le
              <strong>texte affiché</strong> (ou seulement <code>authorizationCode</code>)
              — <strong>pas l’adresse de la page</strong>, elle ne contient pas le code.
            </template>
          </div>

          <ol class="mt-2 list-decimal space-y-1 pl-5 text-xs text-fg-muted">
            <li>
              <a
                :href="extLogin[platform]"
                target="_blank"
                rel="noopener"
                class="text-brand hover:underline"
              >
                Se connecter à {{ PLATFORM_LABEL[platform] }} ↗
              </a>
              (nouvel onglet) et connecte-toi.
            </li>
            <li>
              <template v-if="platform === 'gog'">
                Sur la page blanche, clique dans la barre d’adresse
                (⌘L / Ctrl+L), puis copie (<strong class="text-fg">⌘C / Ctrl+C</strong>).
              </template>
              <template v-else>
                Clique dans le texte JSON de la page, sélectionne tout
                (<strong class="text-fg">⌘A</strong>) et copie
                (<strong class="text-fg">⌘C</strong>). N’utilise pas la barre d’adresse.
              </template>
            </li>
            <li>Reviens ici et clique sur <strong class="text-fg">Coller</strong>, puis Relier.</li>
          </ol>

          <div class="mt-2 flex flex-wrap gap-2">
            <input
              v-model="extCode[platform]"
              type="text"
              class="input min-w-[240px] flex-1"
              :placeholder="
                platform === 'gog'
                  ? 'Adresse de la barre : embed.gog.com/on_login_success?code=…'
                  : 'JSON affiché par Epic, ou authorizationCode'
              "
              @keydown.enter.prevent="linkExternal(platform)"
            />
            <button
              type="button"
              class="btn-ghost text-sm"
              :disabled="!!extBusy"
              title="Coller l’adresse copiée"
              @click="pasteExternal(platform)"
            >
              Coller
            </button>
            <button
              class="btn-primary text-sm"
              :disabled="!!extBusy || !extCode[platform].trim()"
              @click="linkExternal(platform)"
            >
              {{ extBusy === `link:${platform}` ? 'Connexion…' : 'Relier' }}
            </button>
          </div>

          <!-- Comptes reliés -->
          <ul v-if="extAccounts.some((a) => a.platform === platform)" class="mt-4 space-y-2">
            <li
              v-for="a in extAccounts.filter((x) => x.platform === platform)"
              :key="a.id"
              class="rounded-lg border border-line bg-app-surface p-3"
            >
              <div class="flex flex-wrap items-center gap-3">
                <img
                  v-if="a.avatarUrl"
                  :src="a.avatarUrl"
                  alt=""
                  class="h-10 w-10 shrink-0 rounded object-cover"
                  loading="lazy"
                />
                <div
                  v-else
                  class="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-app-surface2 text-sm font-semibold text-fg-muted"
                >
                  {{ (a.displayName ?? '?').charAt(0).toUpperCase() }}
                </div>

                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-medium text-fg-strong">
                    {{ a.displayName ?? 'Compte ' + PLATFORM_LABEL[a.platform] }}
                  </p>
                  <p class="text-[11px] text-fg-faint">
                    {{ a.gamesCount }} jeu{{ a.gamesCount > 1 ? 'x' : '' }}
                    <template v-if="a.minutes > 0">
                      · {{ formatPlaytime(a.minutes) }}
                    </template>
                    <template v-if="a.lastSyncedAt">
                      · synchronisé le {{ new Date(a.lastSyncedAt).toLocaleString('fr-FR') }}
                    </template>
                  </p>
                  <p v-if="a.lastError" class="mt-1 text-[11px] text-danger">
                    {{ a.lastError }}
                  </p>
                </div>

                <div class="flex items-center gap-1">
                  <button
                    class="rounded px-2 py-1 text-xs text-fg-muted transition hover:bg-app-surface2 hover:text-fg-strong"
                    @click="toggleExternalGames(a)"
                  >
                    {{ extOpen === a.id ? 'Masquer' : 'Voir les jeux' }}
                  </button>
                  <button
                    class="rounded px-2 py-1 text-xs text-fg-muted transition hover:bg-app-surface2 hover:text-fg-strong disabled:opacity-50"
                    :disabled="extBusy === a.id"
                    @click="resyncExternal(a)"
                  >
                    {{ extBusy === a.id ? '…' : 'Resynchroniser' }}
                  </button>
                  <button
                    class="rounded px-2 py-1 text-xs text-danger transition hover:bg-danger-soft disabled:opacity-50"
                    :disabled="extBusy === a.id"
                    @click="removeExternal(a)"
                  >
                    Retirer
                  </button>
                </div>
              </div>

              <!-- Jeux du compte -->
              <div v-if="extOpen === a.id" class="mt-3 border-t border-line pt-3">
                <div
                  v-if="!(extGames[a.id] ?? []).length"
                  class="text-xs text-fg-faint"
                >
                  Aucun jeu enregistré pour ce compte.
                </div>
                <div v-else class="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  <div
                    v-for="g in extGames[a.id]"
                    :key="g.externalId"
                    class="flex items-center gap-2 rounded border border-line bg-app-elevated px-2 py-1.5"
                  >
                    <img
                      v-if="g.imageUrl"
                      :src="g.imageUrl"
                      :alt="g.name"
                      class="h-[28px] shrink-0 rounded object-cover"
                      :class="a.platform === 'gog' ? 'w-[28px]' : 'w-[60px]'"
                      loading="lazy"
                    />
                    <span class="min-w-0 flex-1 truncate text-xs text-fg">{{ g.name }}</span>
                    <span v-if="g.minutes > 0" class="shrink-0 text-[10px] text-fg-faint">
                      {{ formatPlaytime(g.minutes) }}
                    </span>
                  </div>
                </div>
              </div>
            </li>
          </ul>

          <p
            v-else
            class="mt-3 text-[11px] text-fg-faint"
          >
            Aucun compte {{ PLATFORM_LABEL[platform] }} relié.
          </p>

          <p class="mt-3 text-[11px] leading-relaxed text-fg-faint">
            <template v-if="platform === 'gog'">
              GOG ne publie pas le temps de jeu : seuls les jeux sont récupérés.
            </template>
            <template v-else>
              Le code Epic est à usage unique et ne dure que quelques minutes : colle le JSON
              juste après l’avoir copié, sans recharger la page entre-temps.
            </template>
          </p>
        </div>

        <p v-if="extError" class="mt-3 text-xs text-danger">{{ extError }}</p>
        <p v-else-if="extMessage" class="mt-3 text-xs text-ok">{{ extMessage }}</p>
      </section>

      <!-- Chaîne Twitch -->
      <section v-if="tab === 'twitch'" class="card mb-6">
        <h2 class="font-semibold text-fg-strong">Ma chaîne Twitch</h2>
        <p class="mt-1 max-w-2xl text-sm text-fg-muted">
          Relie ta chaîne pour apparaître sur la page
          <router-link to="/twitch" class="text-brand hover:underline">Espace Twitch</router-link>,
          avec ton statut « en direct » mis à jour automatiquement.
        </p>

        <div
          v-if="twitch"
          class="mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-app-elevated p-3"
        >
          <img
            v-if="twitch.avatarUrl"
            :src="twitch.avatarUrl"
            alt=""
            class="h-10 w-10 shrink-0 rounded-full object-cover"
            loading="lazy"
          />
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium text-fg-strong">
              {{ twitch.displayName ?? twitch.login }}
            </p>
            <p class="text-[11px] text-fg-faint">twitch.tv/{{ twitch.login }}</p>
          </div>
          <a
            :href="twitch.channelUrl"
            target="_blank"
            rel="noopener"
            class="rounded px-2 py-1 text-xs text-brand transition hover:bg-brand-soft"
          >
            Voir la chaîne ↗
          </a>
          <button
            class="rounded px-2 py-1 text-xs text-danger transition hover:bg-danger-soft disabled:opacity-50"
            :disabled="twitchBusy"
            @click="unlinkTwitch"
          >
            Délier
          </button>
        </div>

        <div v-else class="mt-4 flex flex-wrap gap-2">
          <input
            v-model="twitchInput"
            type="text"
            class="input min-w-[240px] flex-1"
            placeholder="https://www.twitch.tv/tonpseudo"
            @keydown.enter.prevent="linkTwitch"
          />
          <button
            class="btn-primary text-sm"
            :disabled="twitchBusy || !twitchInput.trim()"
            @click="linkTwitch"
          >
            {{ twitchBusy ? 'Vérification…' : 'Relier' }}
          </button>
        </div>

        <p v-if="twitchError" class="mt-2 text-xs text-danger">{{ twitchError }}</p>
        <p v-else-if="twitchMessage" class="mt-2 text-xs text-ok">{{ twitchMessage }}</p>

        <hr class="my-5 border-line" />

        <h3 class="font-semibold text-fg-strong">Rappels de sortie</h3>
        <p class="mt-1 max-w-2xl text-sm text-fg-muted">
          Sois mentionné sur Discord le jour où un jeu de ta wishlist sort, dans le
          salon des sorties du serveur.
        </p>

        <button
          type="button"
          class="mt-3 flex w-full max-w-md items-center justify-between rounded-lg border border-line px-3 py-2 text-left text-sm transition hover:border-line-strong disabled:opacity-50"
          :disabled="notifBusy"
          @click="toggleReminders"
        >
          <span class="text-fg">Prévenu le jour de la sortie</span>
          <span
            class="badge"
            :class="releaseReminders ? 'bg-ok-soft text-ok' : 'bg-app-surface2 text-fg-muted'"
          >
            {{ releaseReminders ? 'ON' : 'OFF' }}
          </span>
        </button>
        <p v-if="notifMessage" class="mt-2 text-xs text-fg-muted">{{ notifMessage }}</p>
      </section>

      <!-- Ma wishlist -->
      <section v-if="tab === 'wishlist' && wishlist.length" class="card mb-6">
        <div class="flex flex-wrap items-center gap-3">
          <h2 class="font-semibold text-fg-strong">Ma wishlist</h2>
          <span class="text-xs text-fg-faint">{{ wishlist.length }} jeu{{ wishlist.length > 1 ? 'x' : '' }} souhaité{{ wishlist.length > 1 ? 's' : '' }}</span>
          <span v-if="wishlist.some((w) => w.playableNow)" class="badge bg-ok-soft text-ok">
            {{ wishlist.filter((w) => w.playableNow).length }} déjà jouable(s) dans le groupe
          </span>
        </div>

        <div class="mt-4 space-y-2">
          <div
            v-for="w in wishlist"
            :key="w.appid"
            class="flex flex-col gap-3 rounded-lg border border-line p-3 transition hover:border-brand/40 sm:flex-row sm:items-center"
          >
            <!-- Jaquette -->
            <div class="h-16 w-32 shrink-0 overflow-hidden rounded bg-app-surface2">
              <img
                :src="w.headerImage || steamHeaderUrl(w.appid)"
                :alt="w.name"
                loading="lazy"
                class="h-full w-full object-cover"
                @error="hideBrokenImage"
              />
            </div>

            <!-- Informations -->
            <div class="min-w-0 flex-1">
              <p class="truncate font-medium text-fg-strong">{{ w.name }}</p>

              <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                <span
                  v-if="w.reviewScore !== null"
                  class="badge"
                  :class="{
                    'bg-ok-soft text-ok': reviewLabel(w.reviewScore).tone === 'ok',
                    'bg-warn-soft text-warn': reviewLabel(w.reviewScore).tone === 'warn',
                    'bg-danger-soft text-danger': reviewLabel(w.reviewScore).tone === 'danger',
                    'bg-app-surface2 text-fg-muted': reviewLabel(w.reviewScore).tone === 'muted',
                  }"
                  :title="`${w.reviewScore}% d'avis positifs`"
                >
                  {{ w.reviewScore }}% · {{ reviewLabel(w.reviewScore).text }}
                </span>
                <span v-if="w.releaseDate" class="text-fg-faint">{{ w.releaseDate }}</span>
                <span
                  v-for="m in w.playModes"
                  :key="m"
                  class="badge bg-app-surface2 text-fg-muted"
                >
                  {{ m }}
                </span>
                <span v-if="w.playableNow" class="text-ok">
                  possédé par {{ w.owners.slice(0, 2).join(', ') }}<template v-if="w.owners.length > 2"> +{{ w.owners.length - 2 }}</template>
                </span>
                <span v-else class="text-fg-faint">personne du groupe ne l'a</span>
              </div>
            </div>

            <!-- Prix -->
            <div class="shrink-0 text-left sm:text-right">
              <p v-if="w.steamPrice" class="text-xs text-fg-muted">
                Steam
                <span v-if="w.steamDiscount" class="ml-1 text-fg-faint line-through">
                  {{ formatPrice(w.steamInitialPrice ?? w.steamPrice, w.steamCurrency ?? 'EUR') }}
                </span>
                <span class="ml-1 font-medium text-fg-strong">
                  {{ formatPrice(w.steamPrice, w.steamCurrency ?? 'EUR') }}
                </span>
              </p>
              <p v-if="w.cheapestPrice" class="text-xs text-gold">
                Clé dès {{ formatPrice(w.cheapestPrice, w.cheapestCurrency ?? 'EUR') }}
                <span v-if="w.cheapestStore" class="text-fg-faint">· {{ w.cheapestStore }}</span>
              </p>
              <p v-if="!w.steamPrice && !w.cheapestPrice" class="text-[11px] text-fg-faint">
                prix bientôt disponible
              </p>
            </div>

            <!-- Actions -->
            <div class="flex shrink-0 gap-2">
              <a
                :href="ggDealsUrl(w.name)"
                target="_blank"
                rel="noopener"
                class="rounded-md border border-line-strong px-2.5 py-1.5 text-[11px] font-medium text-gold transition hover:bg-gold-soft"
                title="Comparer les prix des clés sur GG.deals"
              >
                Clés ↗
              </a>
              <a
                :href="steamStoreUrl(w.appid)"
                target="_blank"
                rel="noopener"
                class="rounded-md border border-line-strong px-2.5 py-1.5 text-[11px] font-medium text-fg transition hover:bg-app-surface2"
                title="Ouvrir la page Steam"
              >
                Steam ↗
              </a>
            </div>
          </div>
        </div>

        <p class="mt-3 text-xs text-fg-faint">
          La wishlist doit être publique dans tes paramètres Steam pour être
          synchronisée. Resynchronise après l'avoir modifiée.
        </p>
      </section>

      <!-- Wishlist vide -->
      <div v-if="tab === 'wishlist' && !wishlist.length" class="card py-12 text-center">
        <p class="text-lg font-semibold text-fg-strong">Aucun jeu dans ta wishlist</p>
        <p class="mx-auto mt-2 max-w-md text-sm text-fg-muted">
          La wishlist Steam doit être <strong class="text-fg">publique</strong> pour être
          synchronisée. Vérifie tes paramètres de confidentialité, puis resynchronise.
        </p>
        <button class="btn-primary mt-4 text-sm" :disabled="syncing" @click="sync">
          Synchroniser
        </button>
      </div>

      <!-- Filtres -->
      <section v-if="tab === 'games'" class="card mb-6">
        <div class="flex flex-wrap items-center gap-3">
          <input
            v-model="search"
            placeholder="Rechercher un jeu…"
            class="min-w-[12rem] flex-1 rounded border border-line bg-app-bg px-3 py-1.5 text-sm text-fg placeholder:text-fg-faint focus:border-brand focus:outline-none"
          />
          <select
            v-model="sortBy"
            class="rounded border border-line bg-app-bg px-3 py-1.5 text-sm text-fg"
          >
            <option value="playtime">Temps de jeu</option>
            <option value="name">Nom (A→Z)</option>
            <option value="recent">Joués récemment</option>
          </select>
          <label class="flex items-center gap-2 text-sm text-fg">
            <input v-model="onlyPlayed" type="checkbox" class="rounded border-line-strong bg-app-bg" />
            Joués seulement
          </label>
          <button
            v-if="selectedGenre || search || onlyPlayed"
            class="text-xs text-fg-muted hover:text-fg-strong"
            @click="((selectedGenre = null), (search = ''), (onlyPlayed = false))"
          >
            Réinitialiser
          </button>
        </div>

        <div v-if="genres.length" class="mt-3 flex flex-wrap gap-2">
          <button
            v-for="g in genres"
            :key="g.name"
            class="chip"
            :class="{ 'chip-active': selectedGenre === g.name }"
            @click="selectedGenre = selectedGenre === g.name ? null : g.name"
          >
            {{ g.name }}
            <span class="ml-1 text-[10px] opacity-60">{{ g.count }}</span>
          </button>
        </div>
      </section>

      <!-- Liste des jeux -->
      <div v-if="loading && tab === 'games'" class="grid gap-3 sm:grid-cols-2">
        <div v-for="i in 8" :key="i" class="h-20 animate-pulse rounded-lg bg-app-surface2"></div>
      </div>

      <div v-else-if="tab === 'games' && filtered.length === 0" class="card py-10 text-center text-fg-muted">
        Aucun jeu ne correspond à ces filtres.
      </div>

      <div v-else-if="tab === 'games'" class="space-y-2">
        <component
          :is="g.appid ? 'a' : 'div'"
          v-for="g in filtered"
          :key="g.appid ?? g.name"
          :href="g.appid ? steamStoreUrl(g.appid) : undefined"
          :target="g.appid ? '_blank' : undefined"
          :rel="g.appid ? 'noopener' : undefined"
          class="card flex items-center gap-4 p-2 transition hover:border-brand/40"
        >
          <div class="h-14 w-32 shrink-0 overflow-hidden rounded bg-app-surface2">
            <img
              :src="g.headerImage || (g.appid ? steamHeaderUrl(g.appid) : '')"
              :alt="g.name"
              loading="lazy"
              class="h-full w-full object-cover"
              @error="hideBrokenImage"
            />
          </div>

          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-baseline gap-2">
              <p class="truncate text-sm font-medium text-fg-strong">{{ g.name }}</p>
              <!-- « Compte secondaire » passe AVANT « Famille » : un jeu
                   acheté sur le second compte du membre lui appartient, même
                   s'il est aussi partagé par la famille. -->
              <span
                v-if="g.source === 'secondary'"
                class="badge bg-app-surface2 text-fg-muted"
                title="Provient de ton compte Steam secondaire"
              >
                Compte secondaire
              </span>
              <span
                v-else-if="g.source === 'family' && !g.ownedElsewhere"
                class="badge bg-ok-soft text-ok"
                title="Provient de la bibliothèque d’un compte famille (Steam Families)"
              >
                Famille
              </span>
              <span v-if="g.playtime2Weeks > 0" class="badge bg-ok-soft text-ok">
                récent
              </span>
              <span
                v-if="g.platforms?.includes('gog')"
                class="badge bg-app-surface2 text-fg-muted"
                title="Possédé sur GOG"
              >
                GOG
              </span>
              <span
                v-if="g.platforms?.includes('epic')"
                class="badge bg-app-surface2 text-fg-muted"
                title="Possédé sur Epic"
              >
                Epic
              </span>
            </div>

            <div class="mt-1 flex flex-wrap gap-1">
              <span v-for="genre in g.genres.slice(0, 3)" :key="genre" class="badge bg-app-surface2 text-brand">
                {{ genre }}
              </span>
              <span v-if="g.appid && !g.enriched" class="badge bg-app-surface2 text-fg-faint">
                genres ?
              </span>
            </div>
          </div>

          <div class="shrink-0 text-right">
            <p class="text-sm font-semibold text-fg">
              {{ g.playtime > 0 ? formatPlaytime(g.playtime) : '—' }}
            </p>
            <p v-if="g.playtime === 0" class="text-[10px] text-fg-faint">
              {{ g.appid ? 'jamais lancé' : 'pas d’heures' }}
            </p>
            <p v-else-if="g.playtime2Weeks > 0" class="text-[10px] text-ok/80">
              +{{ formatPlaytime(g.playtime2Weeks) }} ces 15 j
            </p>
          </div>
        </component>
      </div>

      <p v-if="tab === 'games' && filtered.length" class="mt-6 text-center text-xs text-fg-faint">
        {{ filtered.length }} jeu{{ filtered.length > 1 ? 'x' : '' }} affiché{{ filtered.length > 1 ? 's' : '' }}
        <template v-if="libraryGames.length !== filtered.length">
          sur {{ libraryGames.length }}
        </template>
      </p>
    </template>

    <!-- Fenêtre « profil privé » : import d'une liste exportée -->
    <div
      v-if="exportTarget"
      class="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 sm:items-center"
      @click.self="closeExportModal"
    >
      <div class="card w-full max-w-xl">
        <div class="flex items-start justify-between gap-3">
          <div>
            <h2 class="font-semibold text-fg-strong">Importer la liste des jeux</h2>
            <p class="mt-1 text-xs text-fg-muted">
              Ce profil Steam est privé : le site ne peut pas lire sa ludothèque. Son
              propriétaire peut l’exporter en trois clics, sans rien rendre public.
            </p>
          </div>
          <button
            class="rounded px-2 py-1 text-xs text-fg-faint transition hover:bg-app-surface2 hover:text-fg-strong"
            @click="closeExportModal"
          >
            ✕
          </button>
        </div>

        <ol class="mt-4 space-y-3 text-xs leading-relaxed text-fg-muted">
          <li>
            <span class="font-medium text-fg-strong">1.</span> Installe le script
            <a
              :href="EXPORT_SCRIPT_URL"
              target="_blank"
              rel="noopener"
              class="text-brand underline decoration-dotted"
            >
              bastion-steam-export.user.js
            </a>
            <span class="text-fg-faint"> (Tampermonkey / Violentmonkey)</span> — ou envoie
            ce lien à ton ami s’il préfère le faire lui-même. Recharge ensuite la page
            Steam (F5) : une page déjà ouverte ne voit pas le script.
          </li>
          <li>
            <span class="font-medium text-fg-strong">2.</span> Ouvre la page
            <a
              :href="exportGamesUrl"
              target="_blank"
              rel="noopener"
              class="text-brand underline decoration-dotted break-all"
            >
              {{ exportGamesUrl }}
            </a>
            puis clique sur le bouton bleu
            <span class="badge bg-brand-soft text-brand">Exporter les jeux (lbdg.eu)</span>
            en bas à droite. La liste part dans le presse-papiers.
          </li>
          <li>
            <span class="font-medium text-fg-strong">3.</span> Colle-la ci-dessous.
          </li>
        </ol>

        <p class="mt-3 rounded-lg bg-app-elevated p-2 text-[11px] text-fg-faint">
          Si le profil est privé <em>pour tout le monde</em>, seul son propriétaire peut
          l’exporter (le script lit la page « Jeux », qui ne s’affiche que pour lui) —
          envoie-lui le lien du script, il n’a aucun mot de passe à donner.
        </p>

        <label class="mt-4 block text-xs font-medium text-fg-muted">
          Compte Steam concerné
        </label>
        <input
          v-model="exportTarget.steamid"
          type="text"
          inputmode="numeric"
          class="input mt-1 w-full font-mono text-xs"
          placeholder="76561198… (SteamID64) ou lien de profil"
        />

        <label class="mt-3 block text-xs font-medium text-fg-muted">
          Liste exportée
        </label>
        <textarea
          v-model="exportText"
          rows="6"
          spellcheck="false"
          class="input mt-1 w-full font-mono text-[11px]"
          placeholder='{"format":"lbdg-steam-library", …}  — ou une liste « appid nom » par ligne'
        />

        <div class="mt-3 flex flex-wrap items-center gap-2">
          <button class="btn-primary text-sm" :disabled="exportBusy" @click="importExportedList">
            {{ exportBusy ? 'Import…' : 'Importer' }}
          </button>
          <button
            class="rounded px-2 py-1 text-xs text-fg-muted transition hover:bg-app-surface2 hover:text-fg-strong disabled:opacity-50"
            :disabled="exportBusy"
            @click="closeExportModal"
          >
            Annuler
          </button>
        </div>

        <p v-if="exportError" class="mt-2 text-xs text-danger">{{ exportError }}</p>
        <p v-else-if="exportMessage" class="mt-2 text-xs text-ok">{{ exportMessage }}</p>
      </div>
    </div>
  </div>
</template>
