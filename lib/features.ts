import { getSettings } from './settings.ts';

/**
 * Drapeaux d'affichage lus depuis les réglages admin.
 *
 * POURQUOI ICI : la page « Recommandations » est en chantier et masquée par
 * défaut. Plutôt que de dupliquer la lecture des réglages dans chaque handler,
 * on centralise (et on tolère une erreur de base : on masque alors la page
 * plutôt que de casser /api/me).
 */
/**
 * Le récap' du groupe est-il publié ? (page et image masquées si désactivé.)
 */
/**
 * Les quatre drapeaux d'affichage, en UNE lecture des réglages.
 *
 * POURQUOI : /api/me appelait recapEnabled(), recapPublicPage(),
 * releasesPublicPage() et recommendationsEnabled() — quatre lectures de la
 * même ligne en base pour une seule réponse. Ce point d'entrée évite ces
 * allers-retours (fortement ressentis sur les fonctions serverless).
 */
export interface FeatureFlags {
  recommendations: boolean;
  recap: boolean;
  recapPublic: boolean;
  releasesPublic: boolean;
}

export async function getFeatureFlags(): Promise<FeatureFlags> {
  try {
    const settings = await getSettings();
    return {
      recommendations: settings.recommendationsEnabled,
      recap: settings.recapEnabled,
      recapPublic: settings.recapEnabled && settings.recapPublicPage,
      releasesPublic: settings.releasePublicPage,
    };
  } catch {
    return { recommendations: false, recap: false, recapPublic: false, releasesPublic: false };
  }
}

export async function recapEnabled(): Promise<boolean> {
  try {
    const settings = await getSettings();
    return settings.recapEnabled;
  } catch {
    return false;
  }
}

/**
 * La page du récap' est-elle consultable SANS connexion ?
 *
 * Vrai seulement si le récap' existe ET que l'admin a ouvert la page au
 * public. Sert au menu : un visiteur non connecté ne doit voir le lien que
 * dans ce cas.
 */
export async function recapPublicPage(): Promise<boolean> {
  try {
    const settings = await getSettings();
    return settings.recapEnabled && settings.recapPublicPage;
  } catch {
    return false;
  }
}

/**
 * La page « Sorties » est-elle consultable sans connexion ?
 *
 * Utilisée par le menu : un visiteur ne voit le lien que si l'admin a ouvert
 * la page au public.
 */
export async function releasesPublicPage(): Promise<boolean> {
  try {
    const settings = await getSettings();
    return settings.releasePublicPage;
  } catch {
    return false;
  }
}

export async function recommendationsEnabled(): Promise<boolean> {
  try {
    const settings = await getSettings();
    return settings.recommendationsEnabled;
  } catch {
    return false;
  }
}
