import {
  Cache,
  decryptString,
  encryptString,
  getSimpleTextHash,
} from '../utils/index.js';

/** filename -> stream target, for one listing. */
export type PlaybackTargets = Record<string, string>;

export interface PlaybackMemory {
  remember(key: string, targets: PlaybackTargets): Promise<void>;
  recall(key: string): Promise<PlaybackTargets | undefined>;
}

export interface TtlStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export const PLAYBACK_MEMORY_TTL_S = 30 * 24 * 3600;

const API_KEY_HASH_CHARS = 16;

/** `<16 chars of the RD key hash>:<content id>` */
export function playbackKey(apiKey: string, id: string): string {
  return `${getSimpleTextHash(apiKey).slice(0, API_KEY_HASH_CHARS)}:${id}`;
}

/**
 * Writes through: the SQL backend otherwise buffers writes that `get` does not
 * see, and a subtitle request can follow the listing immediately. That backend
 * takes no maximum size: only the TTL removes entries.
 */
function sqlStore(): TtlStore {
  const cache = Cache.getInstance<string, string>(
    'embedded-subs-playback',
    undefined,
    'sql'
  );
  return {
    get: (key) => cache.get(key),
    set: (key, value, ttlSeconds) => cache.set(key, value, ttlSeconds, true),
  };
}

export function playbackMemory(store?: TtlStore): PlaybackMemory {
  // Resolved on first use so that importing the module touches no database.
  const resolve = (): TtlStore => store ?? sqlStore();

  return {
    async remember(key, targets) {
      // Targets are signed URLs, so they are never stored in the clear.
      const res = encryptString(JSON.stringify(targets));
      if (!res.success || !res.data) {
        throw new Error('could not encrypt playback targets');
      }
      await resolve().set(key, res.data, PLAYBACK_MEMORY_TTL_S);
    },

    async recall(key) {
      try {
        const value = await resolve().get(key);
        if (value === undefined) return undefined;
        const res = decryptString(value);
        if (!res.success || !res.data) return undefined;
        const targets: unknown = JSON.parse(res.data);
        return isPlaybackTargets(targets) ? targets : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

function isPlaybackTargets(value: unknown): value is PlaybackTargets {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((target) => typeof target === 'string')
  );
}
