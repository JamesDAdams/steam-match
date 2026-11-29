<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import {
  apiGet,
  formatPlaytime,
  steamStoreUrl,
  steamHeaderUrl,
  hideBrokenImage,
  formatPrice,
} from '../lib/api';
import MultiSelect from '../components/MultiSelect.vue';

interface Game {
  appid: number;
  name: string;
  headerImage: string | null;
  genres: string[];
  tags: string[];
  enriched: boolean;
  owners: number;
  totalPlaytime: number;
  minPlaytime: number;
  players: string[];
  /** Temps de jeu par membre (le détail remplace le total sur la carte). */
  playerPlaytime?: { name: string; minutes: number }[];
  // Champs présents uniquement en mode wishlist
  wishCount?: number;
  wishers?: string[];
  ownerCount?: number;
  ownerNames?: string[];
  playableNow?: boolean;
  cheapestPrice?: number | null;
  cheapestStore?: string | null;
  cheapestCurrency?: string | null;
  steamPrice?: number | null;
  steamInitialPrice?: number | null;
  steamDiscount?: number | null;
  steamCurrency?: string | null;
}

const games = ref<Game[]>([]);
const total = ref(0);
const memberCount = ref(0);
const genreCounts = ref<Record<string, number>>({});
const loading = ref(true);
const error = ref<string | null>(null);

// Synchronisation
const cacheState = ref<{
  total: number;
  enriched: number;
  pending: number;
  /** Jeux que Steam ne connaît plus (bêta retirée…) : hors du décompte. */
  unreachable?: number;
} | null>(null);

// Mode : jeux possédés en commun, ou wishlist croisée
const mode = ref<'owned' | 'wishlist'>('owned');
const playableOnly = ref(false);
const wishMessage = ref<string | null>(null);

// Filtres
const selectedGenres = ref<string[]>([]);
const selectedTags = ref<string[]>([]);
/**
 * Membres pris en compte. Vide = tout le groupe. Les ludothèques étant
 * rafraîchies automatiquement, seuls les comptes reliés à Steam apparaissent.
 */
const availableMembers = ref<{ steamid: string; name: string; avatarUrl: string | null }[]>([]);
const selectedMembers = ref<string[]>([]);

async function loadMembers() {
  try {
    const r = await apiGet<{
      members: {
        discordId: string;
        name: string;
        avatarUrl: string | null;
        steam: { steamid: string; personaName: string } | null;
      }[];
    }>('/api/members');

    availableMembers.value = (r.members ?? [])
      .filter((m) => m.steam)
      .map((m) => ({
        steamid: m.steam!.steamid,
        name: m.steam!.personaName || m.name,
        avatarUrl: m.avatarUrl,
      }));
  } catch {
    /* la sélection est un confort : sans elle, on montre tout le groupe */
  }
}

function toggleMember(steamid: string) {
  const i = selectedMembers.value.indexOf(steamid);
  if (i >= 0) selectedMembers.value.splice(i, 1);
  else selectedMembers.value.push(steamid);
}

/**
 * Seuil de possesseurs, désormais déduit de la sélection de membres :
 * choisir 2 personnes affiche ce qu'elles possèdent EN COMMUN.
 *
 *   - membres sélectionnés → il faut qu'ils l'aient tous (intersection) ;
 *   - aucune sélection      → tout le groupe, avec le seuil historique de 2
 *     (abaissé si le groupe n'a qu'un compte relié, sinon rien ne sortirait).
 */
const minOwners = computed(() => {
  const scope = selectedMembers.value.length;
  if (scope > 0) return scope;

  const total = availableMembers.value.length;
  if (mode.value === 'wishlist') return 1;
  return total > 0 ? Math.min(2, total) : 2;
});
const sortBy = ref<'players' | 'playtime' | 'name'>('players');
const onlyEnriched = ref(false);

/**
 * Recherche libre par nom.
 *
 * Filtrage côté navigateur : la liste complète est déjà chargée (quelques
 * centaines de jeux au plus), donc la frappe filtre instantanément, sans
 * aller-retour réseau ni attendre une réponse.
 */
const search = ref('');

/** Minuscules sans accents : « Pokémon » se trouve en tapant « pokemon ». */
function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

const visibleGames = computed(() => {
  const q = normalizeText(search.value.trim());
  if (!q) return games.value;
  const words = q.split(/\s+/).filter(Boolean);
  return games.value.filter((g) => {
    const name = normalizeText(g.name ?? '');
    return words.every((w) => name.includes(w));
  });
});

const hasFilters = computed(
  () => selectedGenres.value.length > 0 || selectedTags.value.length > 0 || search.value.trim() !== '',
);

const availableGenres = computed(() =>
  Object.entries(genreCounts.value)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count })),
);

const availableTags = computed(() => {
  const counts: Record<string, number> = {};
  for (const g of games.value) {
    // `tags` peut manquer (réponse en mode wishlist d'une ancienne version) :
    // sans ce garde-fou, une seule entrée fait planter tout le rendu.
    for (const t of g.tags ?? []) counts[t] = (counts[t] ?? 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 40);
});

/**
 * Part réellement enrichissable. Les jeux introuvables chez Steam (bêta
 * retirée, appid délisté) ne seront jamais enrichis : les compter bloquait la
 * barre à 99 % à vie.
 */
const enrichable = computed(() => {
  const c = cacheState.value;
  if (!c) return 0;
  return Math.max(0, c.total - (c.unreachable ?? 0));
});

const enrichmentPct = computed(() => {
  const total = enrichable.value;
  if (!cacheState.value || total === 0) return 0;
  return Math.min(100, Math.round((cacheState.value.enriched / total) * 100));
});

/**
 * Charge la liste des jeux.
 *
 * `silent` : rafraîchissement de fond (fin d'enrichissement) — on ne veut ni
 * indicateur de chargement, ni remplacement visuel des cartes déjà affichées.
 */
async function load(opts: { silent?: boolean } = {}) {
  if (!opts.silent) loading.value = true;
  error.value = null;
  try {
    const data = await apiGet<{
      ok: boolean;
      games: Game[];
      total: number;
      memberCount: number;
      genreCounts: Record<string, number>;
    }>('/api/common', {
      mode: mode.value === 'wishlist' ? 'wishlist' : undefined,
      playable: mode.value === 'wishlist' && playableOnly.value ? '1' : undefined,
      genres: mode.value === 'owned' ? selectedGenres.value.join(',') || undefined : undefined,
      tags: selectedTags.value.join(',') || undefined,
      min: minOwners.value,
      members: selectedMembers.value.length ? selectedMembers.value.join(',') : undefined,
      sort: sortBy.value,
      enriched: onlyEnriched.value ? '1' : undefined,
    });
    /**
     * Normalisation : le mode « wishlist » renvoie une forme légèrement
     * différente (pas de `tags`, pas de `players`). On complète ici, à un seul
     * endroit, pour que le rendu ne puisse plus tomber sur un champ absent.
     */
    games.value = (data.games ?? []).map((g) => ({
      ...g,
      genres: g.genres ?? [],
      tags: g.tags ?? [],
      players: g.players ?? [],
      playerPlaytime: g.playerPlaytime ?? [],
      totalPlaytime: g.totalPlaytime ?? 0,
    }));
    total.value = data.total ?? 0;
    memberCount.value = data.memberCount ?? 0;
    wishMessage.value = (data as any).message ?? null;
    // Les facettes sont calculées sur l'ensemble, pas sur le résultat filtré,
    // sinon les genres disparaissent dès qu'on en sélectionne un.
    genreCounts.value = data.genreCounts ?? {};
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

async function loadGroup() {
  try {
    const g = await apiGet<{ cache: any }>('/api/group');
    cacheState.value = g.cache ?? null;
  } catch {}
}


function toggleGenre(g: string) {
  const i = selectedGenres.value.indexOf(g);
  if (i >= 0) selectedGenres.value.splice(i, 1);
  else selectedGenres.value.push(g);
}

function toggleTag(t: string) {
  const i = selectedTags.value.indexOf(t);
  if (i >= 0) selectedTags.value.splice(i, 1);
  else selectedTags.value.push(t);
}

function resetFilters() {
  search.value = '';
  selectedGenres.value = [];
  selectedTags.value = [];
  sortBy.value = 'players';
  onlyEnriched.value = false;
}

let debounceTimer: ReturnType<typeof setTimeout>;
watch(
  [
    selectedGenres,
    selectedTags,
    sortBy,
    onlyEnriched,
    mode,
    playableOnly,
    selectedMembers,
    availableMembers,
  ],
  () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(load, 250);
  },
);

/* ── Mise à jour automatique pendant l'enrichissement ──────────────── */

/**
 * Tant qu'il reste des jeux à enrichir, la page se rafraîchit seule : sinon il
 * fallait recharger à la main pour voir la barre avancer et les filtres se
 * remplir.
 */
const REFRESH_MS = 5_000;
let refreshTimer: ReturnType<typeof setInterval> | null = null;

function stopAutoRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * Rafraîchissement de la barre d'enrichissement UNIQUEMENT.
 *
 * POURQUOI : la version précédente rechargeait aussi la liste des jeux toutes
 * les 5 secondes. Les cartes étaient donc reconstruites en boucle — images qui
 * clignotent, filtres qui bougent, et un simple message d'erreur réseau
 * s'affichait au milieu de la grille. Seule la progression doit vivre ici.
 *
 * La liste est rafraîchie UNE fois, discrètement, quand tout est enrichi : les
 * genres et les tags des filtres sont alors complets.
 */
function startAutoRefresh() {
  if (refreshTimer) return;
  refreshTimer = setInterval(async () => {
    if (document.hidden) return;

    await loadGroup();

    if ((cacheState.value?.pending ?? 0) === 0) {
      stopAutoRefresh();
      await load({ silent: true });
    }
  }, REFRESH_MS);
}

onMounted(async () => {
  await Promise.all([load(), loadGroup(), loadMembers()]);
  if ((cacheState.value?.pending ?? 0) > 0) startAutoRefresh();
});

onUnmounted(stopAutoRefresh);
</script>

<template>
  <div>
    <!-- Barre d'actions -->
    <div class="mb-6 flex flex-wrap items-center gap-3">
      <h1 class="text-2xl font-bold text-fg-strong">Jeux en commun</h1>
      <span class="text-sm text-fg-faint">
        {{ memberCount }} membre{{ memberCount > 1 ? 's' : '' }} dans le groupe
      </span>

      <div class="flex rounded border border-line p-0.5 text-sm">
        <button
          class="rounded px-3 py-1 transition"
          :class="mode === 'owned' ? 'bg-brand-soft text-brand' : 'text-fg-muted hover:text-fg-strong'"
          @click="mode = 'owned'"
        >
          Possédés
        </button>
        <button
          class="rounded px-3 py-1 transition"
          :class="mode === 'wishlist' ? 'bg-brand-soft text-brand' : 'text-fg-muted hover:text-fg-strong'"
          @click="mode = 'wishlist'"
        >
          Wishlist
        </button>
      </div>

      <div class="ml-auto text-xs text-fg-faint">
        Ludothèques rafraîchies automatiquement chaque jour.
      </div>
    </div>

    <!-- Progression de l'enrichissement -->
    <div v-if="cacheState && cacheState.pending > 0" class="card mb-6">
      <div class="flex items-center justify-between text-sm">
        <span class="text-fg">
          Enrichissement des genres — {{ cacheState.enriched }} / {{ enrichable }} jeux
        </span>
        <span class="text-brand">{{ enrichmentPct }} %</span>
      </div>
      <div class="mt-2 h-2 overflow-hidden rounded bg-app-surface2">
        <div class="stripes h-full rounded bg-brand/60 transition-all" :style="{ width: enrichmentPct + '%' }"></div>
      </div>
      <p class="mt-2 text-xs text-fg-faint">
        Les métadonnées (noms, genres, prix) se remplissent automatiquement en
        arrière-plan. Rien à faire : les filtres se complètent au fil des minutes.
        <template v-if="(cacheState.unreachable ?? 0) > 0">
          {{ cacheState.unreachable }} jeu{{ (cacheState.unreachable ?? 0) > 1 ? 'x' : '' }}
          introuvable{{ (cacheState.unreachable ?? 0) > 1 ? 's' : '' }} chez Steam
          (bêta retirée, fiche supprimée) — écarté{{ (cacheState.unreachable ?? 0) > 1 ? 's' : '' }}
          du décompte.
        </template>
      </p>
    </div>

    <!-- Explication wishlist -->
    <div v-if="mode === 'wishlist'" class="card mb-6 border-white/5 text-xs text-fg-muted">
      Les jeux <strong class="text-fg">souhaités</strong> par les membres, croisés avec
      ce que les autres possèdent déjà. Un jeu « jouable » est déjà dans la
      bibliothèque de quelqu'un : pas besoin de l'acheter pour y jouer ensemble.
    </div>

    <!-- Choix des membres pris en compte -->
    <div class="card mb-6">
      <div class="sm:max-w-md">
        <MultiSelect
          v-model="selectedMembers"
          label="Membres pris en compte"
          all-label="Tout le groupe"
          empty-label="Tout le groupe"
          search-placeholder="Rechercher un membre…"
          :options="availableMembers.map((m) => ({ value: m.steamid, label: m.name, avatar: m.avatarUrl }))"
        />
      </div>
      <p v-if="selectedMembers.length" class="mt-2 text-[11px] text-fg-faint">
        Seuls les jeux que ces {{ selectedMembers.length }} membre(s) possèdent
        tous les {{ selectedMembers.length }} sont affichés.
      </p>
      <p v-else class="mt-2 text-[11px] text-fg-faint">
        Tout le groupe est comparé. Clique sur des membres pour ne garder que ce
        qu'ils ont en commun.
      </p>
      <p v-if="!availableMembers.length" class="mt-2 text-xs text-fg-muted">
        Aucun membre n'a encore relié de compte Steam : il n'y a rien à comparer.
      </p>
    </div>

    <!-- Filtres -->
    <div class="card mb-6">
      <!-- Recherche par nom -->
      <div>
        <label for="game-search" class="block text-xs font-medium text-fg-muted">
          Rechercher un jeu
        </label>
        <div class="relative mt-1 sm:max-w-md">
          <svg
            class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-faint"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            id="game-search"
            v-model="search"
            type="text"
            autocomplete="off"
            placeholder="Nom du jeu…"
            class="input h-9 pl-9 pr-9"
          />
          <button
            v-if="search"
            type="button"
            class="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-fg-faint transition hover:text-fg-strong"
            aria-label="Effacer la recherche"
            @click="search = ''"
          >
            <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      <!-- Chaque contrôle a son libellé au-dessus : sans ça, la case à cocher
           tombait plus haut que la liste déroulante. -->
      <div class="mt-4 flex flex-wrap items-start gap-4">
        <div>
          <label class="block text-xs font-medium text-fg-muted">Trier par</label>
          <select
            v-model="sortBy"
            class="mt-1 h-9 rounded border border-line bg-app-bg px-3 text-sm text-fg"
          >
            <option value="players">Nombre de possesseurs</option>
            <option value="playtime">Temps de jeu cumulé</option>
            <option value="name">Nom (A→Z)</option>
          </select>
        </div>
        <div v-if="mode === 'owned'">
          <span class="block text-xs font-medium text-fg-muted">Filtre</span>
          <label class="mt-1 flex h-9 items-center gap-2 text-sm text-fg">
            <input
              v-model="onlyEnriched"
              type="checkbox"
              class="h-4 w-4 rounded border-line-strong bg-app-bg"
            />
            Masquer les jeux non enrichis
          </label>
        </div>
        <div v-if="mode === 'wishlist'">
          <span class="block text-xs font-medium text-fg-muted">Filtre</span>
          <label class="mt-1 flex h-9 items-center gap-2 text-sm text-fg">
            <input
              v-model="playableOnly"
              type="checkbox"
              class="h-4 w-4 rounded border-line-strong bg-app-bg"
            />
            Jouable immédiatement (déjà possédé)
          </label>
        </div>
        <div v-if="hasFilters" class="self-end">
          <button class="btn-ghost h-9 text-xs" @click="resetFilters">
            Réinitialiser les filtres
          </button>
        </div>
      </div>

      <!-- Genres et tags : listes déroulantes à cases à cocher. -->
      <div class="mt-4 grid gap-4 sm:grid-cols-2">
        <MultiSelect
          v-if="availableGenres.length"
          v-model="selectedGenres"
          label="Style / genre"
          empty-label="Tous les styles"
          search-placeholder="Rechercher un style…"
          :options="availableGenres.map((g) => ({ value: g.name, label: g.name, count: g.count }))"
        />
        <MultiSelect
          v-if="availableTags.length"
          v-model="selectedTags"
          label="Tags"
          empty-label="Tous les tags"
          search-placeholder="Rechercher un tag…"
          :options="availableTags.slice(0, 30).map(([t, c]) => ({ value: t, label: t, count: c }))"
        />
      </div>
    </div>

    <!-- Message wishlist -->
    <div v-if="mode === 'wishlist' && wishMessage" class="card mb-6 border-brand bg-brand-soft text-sm text-fg">
      {{ wishMessage }}
    </div>

    <!-- Erreur -->
    <div v-if="error" class="card border-danger bg-danger-soft text-sm text-danger">
      {{ error }}
    </div>

    <!-- Résultats -->
    <div v-if="loading" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <div v-for="i in 9" :key="i" class="h-48 animate-pulse rounded-lg bg-app-surface2"></div>
    </div>

    <div v-else-if="visibleGames.length === 0" class="card py-12 text-center">
      <p class="text-fg-muted">
        <template v-if="search.trim()">Aucun jeu ne contient « {{ search.trim() }} ».</template>
        <template v-else>Aucun jeu ne correspond à ces critères.</template>
      </p>
      <p class="mt-2 text-sm text-fg-faint">
        <template v-if="search.trim() || selectedGenres.length || selectedTags.length">
          Essaie un autre mot, ou
          <button
            type="button"
            class="underline transition hover:no-underline"
            @click="resetFilters"
          >
            réinitialise les filtres</button
          >.
        </template>
        <template v-else>Synchronise ta ludothèque.</template>
      </p>
    </div>

    <div v-else class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <article v-for="g in visibleGames" :key="g.appid" class="card group overflow-hidden p-0">
        <a :href="steamStoreUrl(g.appid)" target="_blank" rel="noopener" class="block">
          <div class="relative aspect-[92/43] overflow-hidden bg-app-surface2">
            <img
              :src="g.headerImage || steamHeaderUrl(g.appid)"
              :alt="g.name"
              loading="lazy"
              class="h-full w-full object-cover transition group-hover:scale-105"
              @error="hideBrokenImage"
            />
            <span class="badge absolute left-2 top-2 bg-app-bg/85 text-brand">
              <template v-if="mode === 'wishlist'">
                {{ g.wishCount }} souhait{{ (g.wishCount ?? 0) > 1 ? 'ent' : '' }}
              </template>
              <template v-else>{{ g.owners }} / {{ memberCount }}</template>
            </span>
            <span
              v-if="mode === 'wishlist' && g.playableNow"
              class="badge absolute right-2 top-2 bg-emerald-500/90 text-black"
            >
              jouable
            </span>
            <span v-if="!g.enriched" class="badge absolute right-2 top-2 bg-app-bg/85 text-fg-muted">
              genres ?
            </span>
          </div>

          <div class="p-3">
            <h3 class="truncate font-semibold text-fg-strong" :title="g.name">{{ g.name }}</h3>

            <div v-if="(g.genres ?? []).length" class="mt-2 flex flex-wrap gap-1">
              <span v-for="gen in (g.genres ?? []).slice(0, 3)" :key="gen" class="badge bg-app-surface2 text-brand">
                {{ gen }}
              </span>
            </div>

            <!--
              Détail PAR MEMBRE : « qui a joué combien ».
              Un total cumulé ne dit rien (deux joueurs à 40 h ou un seul à
              80 h, ce n'est pas la même chose), et tronquer les pseudos
              (« +1 ») cachait justement l'information utile.
            -->
            <ul
              v-if="mode !== 'wishlist' && (g.playerPlaytime ?? []).length"
              class="mt-3 space-y-0.5 text-xs text-fg-muted"
            >
              <li
                v-for="p in g.playerPlaytime"
                :key="p.name"
                class="flex items-baseline justify-between gap-2"
              >
                <span class="min-w-0 truncate" :title="p.name">{{ p.name }}</span>
                <span class="shrink-0 tabular-nums text-fg-faint">
                  {{ formatPlaytime(p.minutes) }}
                </span>
              </li>
            </ul>
            <p v-else-if="mode !== 'wishlist'" class="mt-3 text-xs text-fg-faint">
              Aucun temps de jeu enregistré.
            </p>

            <div v-if="mode === 'wishlist'" class="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
              <span :title="(g.ownerNames ?? []).join(', ')">
                <template v-if="g.ownerCount">
                  possédé par {{ (g.ownerNames ?? []).join(', ') }}
                </template>
                <template v-else>personne ne l'a encore</template>
              </span>
              <span v-if="g.steamPrice" class="text-fg-muted" title="Prix officiel Steam">
                Steam {{ formatPrice(g.steamPrice, g.steamCurrency ?? 'EUR') }}
              </span>
              <span v-if="g.cheapestPrice" class="text-gold" :title="g.cheapestStore ?? undefined">
                clé dès {{ formatPrice(g.cheapestPrice, g.cheapestCurrency ?? 'EUR') }}
              </span>
            </div>
          </div>
        </a>
      </article>
    </div>

    <p v-if="visibleGames.length > 0" class="mt-6 text-center text-sm text-fg-faint">
      {{ visibleGames.length }} jeu{{ visibleGames.length > 1 ? 'x' : '' }} affiché{{
        visibleGames.length > 1 ? 's' : ''
      }}<template v-if="search.trim()"> sur {{ games.length }}</template>
    </p>
  </div>
</template>
