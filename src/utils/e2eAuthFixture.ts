import type { User } from 'firebase/auth';
import type { AuthUserProfile } from '../types/quant';

export interface E2eAuthFixtureEnv {
  flagValue?: string;
  isProd?: boolean;
  mode?: string;
  hostname?: string;
}

const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1']);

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

export function createE2eFixtureUser(): { firebaseUser: User; profile: AuthUserProfile } {
  const firebaseUser = {
    uid: 'e2e_trader_1',
    email: 'e2e@mevo.local',
    displayName: 'E2E Quant Trader',
    emailVerified: true,
  } as unknown as User;

  const profile: AuthUserProfile = {
    uid: 'e2e_trader_1',
    email: 'e2e@mevo.local',
    displayName: 'E2E Quant Trader',
    role: 'user',
  };

  return { firebaseUser, profile };
}
