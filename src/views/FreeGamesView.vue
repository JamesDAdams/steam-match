<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { apiGet } from '../lib/api';

/**
 * Jeux gratuits du moment — Steam, Epic et GOG.
 *
 * Page PUBLIQUE : l'info est publique et c'est un bon appât pour faire venir
 * du monde. L'API agrège Epic (source officielle), la recherche Steam
 * (promos −100 %), GamerPower et CheapShark, puis met le résultat en cache
 * 10 minutes côté serveur.
 */
type Store = 'steam' | 'epic' | 'gog';

interface FreeGame {
  id: string;
  title: string;
  store: Store;
  kind: 'store' | 'key';
  url: string;
  imageUrl: string | null;
  description: string | null;
  worth: string | null;
  endsAt: string | null;
  source: string;
}

interface UpcomingGame {
  title: string;
  store: Store;
  imageUrl: string | null;
  description: string | null;
  startsAt: string | null;
  endsAt: string | null;
  url: string;
}

interface Payload {
  games: FreeGame[];
  upcoming: UpcomingGame[];
  fetchedAt: string;
  sources: { name: string; ok: boolean; count: number; error?: string }[];
  cached?: boolean;
  stale?: boolean;
  /** Rythme d'actualisation décidé dans l'admin. */
  schedule?: { hours: number; hour: number };
}

const STORES: { id: Store; label: string; badge: string }[] = [
  { id: 'steam', label: 'Steam', badge: 'bg-[#171a21] text-white' },
  { id: 'epic', label: 'Epic', badge: 'bg-[#2a2a2a] text-white' },
  { id: 'gog', label: 'GOG', badge: 'bg-[#5c3d8f] text-white' },
];

const games = ref<FreeGame[]>([]);
const upcoming = ref<UpcomingGame[]>([]);
const sources = ref<Payload['sources']>([]);
const fetchedAt = ref<string | null>(null);
const stale = ref(false);
const schedule = ref<{ hours: number; hour: number } | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const filter = ref<'all' | Store>('all');
const broken = ref<Set<string>>(new Set());

/** « maintenant » figé au chargement : suffit pour les libellés de fin. */
const now = ref(Date.now());

async function load() {
  loading.value = true;
  error.value = null;
  try {
    const data = await apiGet<Payload>('/api/free-games');
    games.value = data.games ?? [];
    upcoming.value = data.upcoming ?? [];
    sources.value = data.sources ?? [];
    fetchedAt.value = data.fetchedAt ?? null;
    stale.value = Boolean(data.stale);
    schedule.value = data.schedule ?? null;
    now.value = Date.now();
  } catch (e: any) {
    error.value = e?.message ?? 'Chargement impossible.';
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function storeMeta(store: Store) {
  return STORES.find((s) => s.id === store) ?? { id: store, label: store, badge: 'bg-app-surface2 text-fg' };
}

const counts = computed(() => {
  const map: Record<string, number> = { all: games.value.length };
  for (const s of STORES) map[s.id] = games.value.filter((g) => g.store === s.id).length;
  return map;
});

const visible = computed(() =>
  filter.value === 'all' ? games.value : games.value.filter((g) => g.store === filter.value),
);

/** Les annonces « à venir » suivent le même filtre de boutique. */
const visibleUpcoming = computed(() =>
  filter.value === 'all'
    ? upcoming.value
    : upcoming.value.filter((u) => u.store === filter.value),
);

/** Offres qui se terminent dans moins de 3 jours : on les remonte visuellement. */
function endsSoon(endsAt: string | null): boolean {
  if (!endsAt) return false;
  const ms = Date.parse(endsAt) - now.value;
  return ms > 0 && ms < 3 * 24 * 3600_000;
}

/** « Se termine dans 3 j », « Se termine demain », « Jusqu'au 10 déc. ». */
function endsLabel(endsAt: string | null): string | null {
  if (!endsAt) return null;
  const date = new Date(endsAt);
  const ms = date.getTime() - now.value;
  if (!Number.isFinite(ms) || ms <= 0) return 'Offre terminée';

  const days = Math.floor(ms / 86_400_000);
  if (days === 0) {
    const hours = Math.max(1, Math.floor(ms / 3_600_000));
    return hours <= 1 ? 'Se termine dans moins d’1 h' : `Se termine dans ${hours} h`;
  }
  if (days === 1) return 'Se termine demain';
  if (days < 7) return `Se termine dans ${days} j`;
  return `Jusqu’au ${date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}`;
}

function startsLabel(startsAt: string | null): string {
  if (!startsAt) return 'Prochainement';
  return `À partir du ${new Date(startsAt).toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'long',
  })}`;
}

/** « il y a 4 min » — l'heure exacte n'intéresse personne. */
const updatedLabel = computed(() => {
  if (!fetchedAt.value) return null;
  const diff = Math.max(0, now.value - Date.parse(fetchedAt.value));
  const minutes = Math.round(diff / 60_000);
  if (minutes < 1) return 'à l’instant';
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return `il y a ${hours} h`;
});

const failedSources = computed(() => sources.value.filter((s) => !s.ok));

/**
 * Rythme d'actualisation, tel que réglé dans l'admin.
 *
 * Le bouton « Rafraîchir » a été retiré : les offres changent à la journée, pas
 * à la minute, et marteler les trois boutiques n'apportait rien. C'est le serveur
 * qui relit les sources à l'heure choisie (6 h par défaut).
 */
const scheduleLabel = computed(() => {
  const value = schedule.value;
  if (!value) return null;

  const time = `${String(value.hour).padStart(2, '0')} h`;
  if (value.hours >= 24) {
    const days = Math.round(value.hours / 24);
    if (days === 1) return `Actualisation automatique chaque jour à ${time}`;
    if (days === 7) return `Actualisation automatique chaque semaine (${time})`;
    return `Actualisation automatique tous les ${days} jours, à ${time}`;
  }
  return `Actualisation automatique toutes les ${value.hours} h`;
});
</script>

<template>
  <div class="space-y-8">
    <!-- En-tête -->
    <header class="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 class="font-display text-2xl font-bold text-fg-strong">Jeux gratuits</h1>
        <p class="mt-1 max-w-2xl text-sm text-fg-muted">
          Tout ce qui est récupérable gratuitement en ce moment sur Steam, Epic et GOG —
          offres à conserver et clés à activer. Rien à installer ici : chaque carte renvoie
          vers la boutique.
        </p>
      </div>
      <div class="text-right">
        <p v-if="updatedLabel" class="text-xs text-fg-faint">Actualisé {{ updatedLabel }}</p>
        <p v-if="scheduleLabel" class="mt-0.5 text-[11px] text-fg-faint">{{ scheduleLabel }}</p>
      </div>
    </header>

    <!-- Bandeau d'état -->
    <p
      v-if="stale"
      class="rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn"
    >
      Les boutiques ne répondent pas pour le moment : la liste affichée est la dernière
      connue ({{ updatedLabel }}). Elle se mettra à jour toute seule au prochain passage
      automatique.
    </p>
    <p
      v-else-if="failedSources.length"
      class="rounded-lg border border-line bg-app-surface2 px-3 py-2 text-xs text-fg-muted"
    >
      Source indisponible :
      {{ failedSources.map((s) => s.name).join(', ') }}. Les autres boutiques restent à jour.
    </p>

    <!-- Filtres par boutique -->
    <div class="flex flex-wrap items-center gap-2">
      <button
        class="chip"
        :class="filter === 'all' ? '!border-brand !text-fg-strong' : ''"
        @click="filter = 'all'"
      >
        Toutes
        <span class="ml-1 text-fg-faint">{{ counts.all }}</span>
      </button>
      <button
        v-for="s in STORES"
        :key="s.id"
        class="chip"
        :class="filter === s.id ? '!border-brand !text-fg-strong' : ''"
        @click="filter = s.id"
      >
        {{ s.label }}
        <span class="ml-1 text-fg-faint">{{ counts[s.id] }}</span>
      </button>
    </div>

    <!-- Chargement -->
    <div v-if="loading" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <div v-for="i in 6" :key="i" class="card animate-pulse p-0">
        <div class="aspect-[16/9] w-full rounded-t-xl bg-app-surface2"></div>
        <div class="space-y-2 p-3">
          <div class="h-3 w-2/3 rounded bg-app-surface2"></div>
          <div class="h-3 w-1/3 rounded bg-app-surface2"></div>
        </div>
      </div>
    </div>

    <!-- Erreur -->
    <div v-else-if="error" class="card py-10 text-center">
      <p class="text-lg font-semibold text-fg-strong">Liste indisponible</p>
      <p class="mx-auto mt-2 max-w-md text-sm text-fg-muted">{{ error }}</p>
      <button class="btn-primary mt-4 text-sm" @click="load">Réessayer</button>
    </div>

    <template v-else>
      <!-- Offres en cours -->
      <section v-if="visible.length">
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <article
            v-for="g in visible"
            :key="g.id"
            class="card group flex flex-col overflow-hidden p-0 transition hover:border-brand/50"
          >
            <div class="relative aspect-[16/9] w-full overflow-hidden bg-app-surface2">
              <img
                v-if="g.imageUrl && !broken.has(g.id)"
                :src="g.imageUrl"
                :alt="g.title"
                class="h-full w-full object-cover transition group-hover:scale-[1.02]"
                loading="lazy"
                @error="broken = new Set(broken).add(g.id)"
              />
              <div
                v-else
                class="flex h-full items-center justify-center bg-gradient-to-br from-app-surface2 to-app-bg text-3xl"
              >
                🎁
              </div>

              <span
                class="absolute left-2 top-2 rounded px-2 py-0.5 text-[11px] font-semibold"
                :class="storeMeta(g.store).badge"
              >
                {{ storeMeta(g.store).label }}
                <template v-if="g.kind === 'key'"> · clé</template>
              </span>

              <span
                v-if="endsLabel(g.endsAt)"
                class="absolute right-2 top-2 rounded bg-black/70 px-2 py-0.5 text-[11px] font-medium text-white"
                :class="endsSoon(g.endsAt) ? '!bg-danger' : ''"
              >
                {{ endsLabel(g.endsAt) }}
              </span>
            </div>

            <div class="flex flex-1 flex-col p-3">
              <p class="line-clamp-2 text-sm font-semibold text-fg-strong" :title="g.title">
                {{ g.title }}
              </p>

              <div class="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
                <span class="font-semibold uppercase tracking-wide text-ok">Gratuit</span>
                <span v-if="g.worth" class="text-fg-faint line-through">
                  {{ g.worth }}
                </span>
              </div>

              <p
                v-if="g.description"
                class="mt-2 line-clamp-2 text-[11px] leading-relaxed text-fg-muted"
              >
                {{ g.description }}
              </p>

              <a
                :href="g.url"
                target="_blank"
                rel="noopener"
                class="btn-primary mt-auto !mt-3 w-full !py-1.5 !text-xs"
              >
                {{ g.kind === 'key' ? 'Obtenir la clé' : `Récupérer sur ${storeMeta(g.store).label}` }} ↗
              </a>
            </div>
          </article>
        </div>
      </section>

      <!-- Aucun résultat -->
      <div v-else class="card py-12 text-center">
        <p class="text-lg font-semibold text-fg-strong">
          {{ filter === 'all' ? 'Aucun jeu gratuit en ce moment' : `Aucune offre ${filter === 'epic' ? 'Epic' : storeMeta(filter).label} en ce moment` }}
        </p>
        <p class="mx-auto mt-2 max-w-md text-sm text-fg-muted">
          Les boutiques ne proposent rien actuellement. Ça change chaque semaine — repasse
          dans quelques jours, ou consulte directement
          <a
            href="https://store.epicgames.com/fr/free-games"
            target="_blank"
            rel="noopener"
            class="text-brand hover:underline"
            >la page d’Epic</a
          >.
        </p>
        <button
          v-if="filter !== 'all'"
          class="btn-ghost mt-4 text-sm"
          @click="filter = 'all'"
        >
          Voir toutes les boutiques
        </button>
      </div>

      <!-- La semaine prochaine -->
      <section v-if="visibleUpcoming.length">
        <div class="mb-3 flex items-center gap-2">
          <h2 class="font-display text-lg font-semibold text-fg-strong">Ça arrive bientôt</h2>
          <span class="badge bg-app-surface2 text-fg-muted">{{ visibleUpcoming.length }}</span>
        </div>
        <p class="mb-3 text-xs text-fg-faint">
          Annoncé par la boutique : ces jeux seront gratuits à la date indiquée.
        </p>
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <a
            v-for="u in visibleUpcoming"
            :key="u.title"
            :href="u.url"
            target="_blank"
            rel="noopener"
            class="card flex items-center gap-3 p-3 transition hover:border-brand/50"
          >
            <img
              v-if="u.imageUrl"
              :src="u.imageUrl"
              alt=""
              class="h-14 w-24 shrink-0 rounded object-cover"
              loading="lazy"
            />
            <div class="min-w-0">
              <p class="truncate text-sm font-semibold text-fg-strong">{{ u.title }}</p>
              <p class="mt-0.5 text-[11px] text-fg-muted">{{ startsLabel(u.startsAt) }}</p>
              <span
                class="mt-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold"
                :class="storeMeta(u.store).badge"
              >
                {{ storeMeta(u.store).label }}
              </span>
            </div>
          </a>
        </div>
      </section>

      <!-- Provenance des données -->
      <p class="text-[11px] leading-relaxed text-fg-faint">
        Sources : Epic Games Store, Steam, GOG (via
        <a
          href="https://www.gamerpower.com/"
          target="_blank"
          rel="noopener"
          class="hover:text-fg-muted"
          >GamerPower</a
        >
        et
        <a
          href="https://www.cheapshark.com/"
          target="_blank"
          rel="noopener"
          class="hover:text-fg-muted"
          >CheapShark</a
        >). Liste mise en cache 10 minutes. Les offres « à clé » se récupèrent sur le site
        partenaire, les offres de boutique s’ajoutent directement à ta bibliothèque.
      </p>
    </template>
  </div>
</template>
