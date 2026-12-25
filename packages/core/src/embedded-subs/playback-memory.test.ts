import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Cache, encryptString, getSimpleTextHash } from '../utils/index.js';
import {
  PLAYBACK_MEMORY_TTL_S,
  playbackKey,
  playbackMemory,
  type TtlStore,
} from './playback-memory.js';

const TARGET = 'https://abc.download.real-debrid.com/d/XYZ/movie.mkv';
const TARGETS = { 'movie.mkv': TARGET };

function memoryStore() {
  const values = new Map<string, string>();
  const ttls: number[] = [];
  const store: TtlStore = {
    get: async (key) => values.get(key),
    set: async (key, value, ttlSeconds) => {
      values.set(key, value);
      ttls.push(ttlSeconds);
    },
  };
  return { store, values, ttls };
}

describe('playbackMemory', () => {
  it('recallsWhatWasRemembered', async () => {
    const memory = playbackMemory(memoryStore().store);
    await memory.remember('k', TARGETS);
    assert.deepEqual(await memory.recall('k'), TARGETS);
  });

  it('storesNothingReadable', async () => {
    const { store, values } = memoryStore();
    await playbackMemory(store).remember('k', TARGETS);
    const stored = values.get('k')!;
    assert.ok(!stored.includes(TARGET));
    assert.ok(!Buffer.from(stored, 'base64url').includes(TARGET));
  });

  it('setsThirtyDays', async () => {
    const { store, ttls } = memoryStore();
    await playbackMemory(store).remember('k', TARGETS);
    assert.deepEqual(ttls, [2592000]);
    assert.equal(PLAYBACK_MEMORY_TTL_S, 2592000);
  });

  it('theDefaultStoreWritesThrough', async () => {
    const set = mock.fn(async (..._args: unknown[]) => {});
    const getInstance = mock.method(Cache, 'getInstance', () => ({ set }));
    try {
      await playbackMemory().remember('k', TARGETS);
      const [key, , ttl, forceWrite] = set.mock.calls[0].arguments;
      assert.deepEqual(
        [key, ttl, forceWrite],
        ['k', PLAYBACK_MEMORY_TTL_S, true]
      );
    } finally {
      getInstance.mock.restore();
    }
  });

  it('unknownKeyIsUndefined', async () => {
    const memory = playbackMemory(memoryStore().store);
    assert.equal(await memory.recall('nope'), undefined);
  });

  it('aValueThatDoesNotDecryptIsUndefined', async () => {
    const { store, values } = memoryStore();
    values.set('k', 'garbage');
    assert.equal(await playbackMemory(store).recall('k'), undefined);
  });

  it('aValueThatIsNotAMapOfStringsIsUndefined', async () => {
    const { store, values } = memoryStore();
    const memory = playbackMemory(store);
    for (const json of ['null', '"x"', '[]', '["a"]', '{"a":1}', 'not json']) {
      values.set('k', encryptString(json).data!);
      assert.equal(await memory.recall('k'), undefined, json);
    }
  });

  it('aStoreFailureOnRecallIsUndefined', async () => {
    const { store } = memoryStore();
    store.get = async () => {
      throw new Error('down');
    };
    assert.equal(await playbackMemory(store).recall('k'), undefined);
  });

  it('aStoreFailureOnRememberRejects', async () => {
    const { store } = memoryStore();
    store.set = async () => {
      throw new Error('down');
    };
    await assert.rejects(playbackMemory(store).remember('k', TARGETS), /down/);
  });
});

describe('playbackKey', () => {
  it('keyDoesNotContainTheApiKey', () => {
    const key = playbackKey('SECRETKEY', 'tt123:1:2');
    assert.ok(!key.includes('SECRETKEY'));
    assert.equal(
      key,
      `${getSimpleTextHash('SECRETKEY').slice(0, 16)}:tt123:1:2`
    );
  });

  it('sameUserAndIdGiveTheSameKey', () => {
    assert.equal(playbackKey('a', 'tt1'), playbackKey('a', 'tt1'));
    assert.notEqual(playbackKey('a', 'tt1'), playbackKey('b', 'tt1'));
    assert.notEqual(playbackKey('a', 'tt1'), playbackKey('a', 'tt2'));
  });
});
