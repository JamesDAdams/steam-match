import { invalidateMeCache, loadMe } from './auth.ts';

/**
 * Garde du routeur : lit l'état d'authentification une seule fois.
 *
 * Le contrôle ici est purement cosmétique (éviter d'afficher une page qui
 * n'affichera que des 403). La sécurité réelle est dans l'API : chaque route
 * appelle requireAccess() ou requireAdmin().
 */

interface MeStateLike {
  authenticated: boolean;
  allowed?: boolean;
  isAdmin?: boolean;
  features?: {
    recommendations?: boolean;
    recap?: boolean;
    recapPublic?: boolean;
    releasesPublic?: boolean;
  };
}

/**
 * État d'authentification pour le routeur.
 *
 * On s'appuie sur le chargement partagé de `auth.ts` : le bandeau et le routeur
 * lisent la MÊME requête (un seul /api/me par ouverture de page).
 */
export async function refreshAuth(): Promise<MeStateLike> {
  const state = await loadMe();
  return {
    authenticated: Boolean(state.authenticated),
    allowed: state.allowed,
    isAdmin: state.isAdmin,
    features: state.features ?? {},
  };
}

/** À appeler après un login/logout pour ne pas servir un état périmé. */
export function invalidateAuthCache() {
  invalidateMeCache();
}
