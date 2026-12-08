import type { User } from 'firebase/auth';
import type { AuthUserProfile } from '../types/quant';

export interface E2eAuthFixtureEnv {
  flagValue?: string;
  isProd?: boolean;
  mode?: string;
  hostname?: string;
}

const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1']);
export const E2E_ROLE_STORAGE_KEY = 'mevo_e2e_role_override';

/**
 * Playwright / automated browser test authentication fixture guard.
 * Strictly requires non-production mode (`isProd !== true`, `mode !== 'production'`),
 * explicit `VITE_E2E_AUTH_FIXTURE=1`, AND a loopback hostname (`localhost` or `127.0.0.1`).
 */
export function isE2eAuthFixtureAllowed(env: E2eAuthFixtureEnv): boolean {
  if (env.isProd === true) return false;
  const normalizedMode = (env.mode || '').trim().toLowerCase();
  if (normalizedMode === 'production' || normalizedMode === 'prod') return false;
  if (env.flagValue !== '1') return false;
  const normalizedHost = (env.hostname || '').trim().toLowerCase();
  return LOCALHOST_HOSTNAMES.has(normalizedHost);
}

export function resolveE2eFixtureRole(): 'user' | 'admin' {
  if (typeof window === 'undefined') return 'user';
  try {
    const params = new URLSearchParams(window.location.search);
    const paramRole = params.get('e2eRole');
    if (paramRole === 'admin' || paramRole === 'user') {
      window.localStorage?.setItem(E2E_ROLE_STORAGE_KEY, paramRole);
      return paramRole;
    }
    const stored = window.localStorage?.getItem(E2E_ROLE_STORAGE_KEY);
    if (stored === 'admin') return 'admin';
  } catch {
    return 'user';
  }
  return 'user';
}

export function createE2eFixtureUser(
  roleOverride?: 'user' | 'admin'
): { firebaseUser: User; profile: AuthUserProfile } {
  const role = roleOverride ?? resolveE2eFixtureRole();
  const isAdmin = role === 'admin';
  const uid = isAdmin ? 'e2e_admin_1' : 'e2e_trader_1';
  const email = isAdmin ? 'blacquebeat@gmail.com' : 'e2e@mevo.local';
  const displayName = isAdmin ? 'E2E Quant Admin' : 'E2E Quant Trader';

  const firebaseUser = {
    uid,
    email,
    displayName,
    emailVerified: true,
  } as unknown as User;

  const profile: AuthUserProfile = {
    uid,
    email,
    displayName,
    role,
  };

  return { firebaseUser, profile };
}
