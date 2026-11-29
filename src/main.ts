import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import { setUnauthorizedHandler } from './lib/api';
import App from './App.vue';
import './style.css';

/*
 * Chargement À LA DEMANDE des pages.
 *
 * POURQUOI : importer les douze vues en tête de fichier envoyait TOUT le code
 * de l'application (profil, admin, événements…) à chaque visiteur, y compris
 * à celui qui n'ouvre que l'accueil. Découpé par route, le premier écran ne
 * télécharge que le nécessaire (~3× moins de JavaScript), et les autres vues
 * arrivent quand on les ouvre (et sont préchargées en tâche de fond).
 *
 * `LoginView` reste chargée d'emblée : c'est la page d'accueil, on ne gagne
 * rien à la demander dans un second aller-retour.
 */
import LoginView from './views/LoginView.vue';

const EventsView = () => import('./views/EventsView.vue');
const ProfileView = () => import('./views/ProfileView.vue');
const CommonView = () => import('./views/CommonView.vue');
const RecommendView = () => import('./views/RecommendView.vue');
const AdminView = () => import('./views/AdminView.vue');
const TwitchView = () => import('./views/TwitchView.vue');
const MembersView = () => import('./views/MembersView.vue');
const MemberView = () => import('./views/MemberView.vue');
const ReleasesView = () => import('./views/ReleasesView.vue');
const RecapView = () => import('./views/RecapView.vue');
const FreeGamesView = () => import('./views/FreeGamesView.vue');

import { refreshAuth } from './lib/guard.ts';
import PAGE_META from './lib/page-meta.json';

const routes = [
  { path: '/', name: 'login', component: LoginView },
  // Page publique : consultable sans compte.
  { path: '/evenements', name: 'events', component: EventsView },
  {
    path: '/profil',
    name: 'profile',
    component: ProfileView,
    meta: { requiresAccess: true },
  },
  { path: '/commun', name: 'common', component: CommonView, meta: { requiresAccess: true } },
  {
    path: '/recommandations',
    name: 'recommend',
    component: RecommendView,
    // Page en chantier : masquée tant que l'admin ne l'active pas.
    meta: { requiresAccess: true, requiresFeature: 'recommendations' },
  },
  // Page publique : consultable sans compte.
  { path: '/twitch', name: 'twitch', component: TwitchView },
  /*
   * Page PUBLIQUE (réglable dans l'admin) : un visiteur voit le calendrier,
   * avec le nombre de membres intéressés mais sans aucun pseudo. L'API tranche
   * (401 si l'admin a refermé la page).
   */
  { path: '/sorties', name: 'releases', component: ReleasesView },
  /*
   * Jeux gratuits du moment. Page PUBLIQUE elle aussi : c'est une information
   * ouverte, et la mettre derrière une connexion n'apporterait rien.
   */
  { path: '/gratuits', name: 'free-games', component: FreeGamesView },
  {
    path: '/recap',
    name: 'recap',
    component: RecapView,
    /*
     * Page PUBLIQUE (quand l'admin l'autorise) : pas de garde ici, sinon un
     * visiteur sans compte serait renvoyé à l'accueil. L'API décide — elle
     * renvoie les chiffres avec les pseudos pour un membre, sans les pseudos
     * pour un anonyme, et 401 si la page n'est pas publiée.
     */
  },
  /*
   * Annuaire et fiches PUBLICS. Ce que montre une fiche dépend des réglages
   * de la personne (profil ouvert / chiffres publics, fermés par défaut) :
   * c'est l'API qui tranche, pas le routeur.
   */
  { path: '/membres', name: 'members', component: MembersView },
  { path: '/membres/:discordId', name: 'member', component: MemberView },
  {
    path: '/admin',
    name: 'admin',
    component: AdminView,
    meta: { requiresAdmin: true },
  },
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
});

/**
 * Garde global : on interroge /api/me avant d'entrer sur une page protégée.
 * Ce n'est qu'un confort d'affichage — le vrai contrôle est côté API, où
 * chaque route appelle requireAccess()/requireAdmin().
 */
router.beforeEach(async (to) => {
  if (!to.meta.requiresAccess && !to.meta.requiresAdmin) return true;

  const state = await refreshAuth();

  if (!state.authenticated || state.allowed !== true) {
    // On transmet la page demandée : l'accueil affichera « connecte-toi pour
    // continuer » au lieu de laisser croire que la page est vide.
    return { path: '/', query: { from: to.fullPath } };
  }
  if (to.meta.requiresAdmin && !state.isAdmin) {
    return { path: '/commun' };
  }

  /*
   * Fonctionnalité désactivée dans l'admin : la page est fermée pour TOUT LE
   * MONDE, admin compris. Sinon le bouton disparaissait mais l'adresse
   * continuait de fonctionner — exactement ce qui prêtait à confusion.
   */
  const feature = to.meta.requiresFeature as string | undefined;
  if (feature) {
    const enabled = (state.features as Record<string, boolean> | undefined)?.[feature];
    if (!enabled) {
      return { path: '/commun' };
    }
  }
  return true;
});

/**
 * Session invalide (cookie expiré, compte supprimé…) : on renvoie vers la page
 * de connexion avec une explication, au lieu de laisser chaque vue afficher un
 * message d'erreur rouge au milieu de son contenu.
 */
setUnauthorizedHandler(() => {
  const current = router.currentRoute.value;
  if (current.path === '/') {
    // Déjà sur la page de connexion : inutile de boucler.
    if (current.query.session !== 'expired') {
      router.replace({ path: '/', query: { ...current.query, session: 'expired' } });
    }
    return;
  }
  router.replace({ path: '/', query: { session: 'expired', from: current.fullPath } });
});

const app = createApp(App);

/**
 * Filet de sécurité : sans ça, une erreur de rendu laisse une page
 * entièrement blanche et silencieuse. On affiche le message à l'écran
 * (et en console) pour pouvoir diagnostiquer immédiatement.
 */
app.config.errorHandler = (err, _instance, info) => {
  console.error('[vue] erreur de rendu :', err, '\n  contexte :', info);
  let box = document.getElementById('fatal-error');
  if (!box) {
    box = document.createElement('div');
    box.id = 'fatal-error';
    box.style.cssText =
      'position:fixed;inset:auto 0 0 0;z-index:9999;background:#3b0d0d;color:#fecaca;' +
      'padding:12px 16px;font:13px/1.5 ui-monospace,monospace;border-top:2px solid #ef4444;' +
      'white-space:pre-wrap;max-height:40vh;overflow:auto';
    document.body.appendChild(box);
  }
  box.textContent =
    'Erreur de rendu Vue : ' +
    (err instanceof Error ? err.message : String(err)) +
    '\nContexte : ' +
    info +
    '\nDétails complets dans la console (F12).';
};

/**
 * Le bandeau d'erreur est posé dans le DOM et n'en sort jamais : une erreur
 * passagère restait affichée sur TOUTES les pages suivantes, ce qui donnait
 * l'impression que tout le site était cassé. On le retire à chaque navigation ;
 * si la page suivante échoue à son tour, il réapparaît aussitôt.
 */
/**
 * Titre, description et URL canonique à chaque navigation.
 *
 * Sans ça, le titre restait celui de la page d'accueil dès qu'on cliquait dans
 * le menu — gênant pour un favori ou un lien copié. Les pages publiques sont
 * déjà livrées avec les bonnes balises (scripts/build-seo.mjs) ; ici on les
 * tient à jour côté navigateur.
 */
const PAGE_BY_PATH = new Map(
  (PAGE_META as { path: string; title: string; description: string }[]).map((p) => [p.path, p]),
);

router.afterEach((to) => {
  document.getElementById('fatal-error')?.remove();

  const meta = PAGE_BY_PATH.get(to.path);
  if (!meta) {
    // Pages derrière connexion : aucun intérêt à les indexer.
    document.title = 'Le Bastion des Gamers';
    return;
  }

  document.title = meta.title;

  const description = document.querySelector('meta[name="description"]');
  if (description) description.setAttribute('content', meta.description);

  const canonical = document.querySelector('link[rel="canonical"]');
  if (canonical) {
    canonical.setAttribute(
      'href',
      meta.path === '/' ? 'https://lbdg.eu/' : `https://lbdg.eu${meta.path}`,
    );
  }
});

// Une navigation qui échoue ne doit pas rester muette non plus.
router.onError((err) => {
  console.error('[router]', err);
});

app.use(router).mount('#app');
