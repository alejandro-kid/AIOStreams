import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import pLimit from 'p-limit';
import type { Subtitle, UserData } from '../db/schemas.js';
import type { MkvHeader } from '../embedded-subs/extract.js';
import {
  LISTING_BUDGET_MS,
  listOpenedStreamSubtitles,
} from '../embedded-subs/opened.js';
import {
  playbackKey,
  playbackMemory,
  type PlaybackMemory,
} from '../embedded-subs/playback-memory.js';
import type { EmbeddedSubsDeps } from '../embedded-subs/service.js';
import { JELLYFIN_EMBEDDED_BUDGET_MS } from '../jellyfin/subtitles.js';
import { constants } from '../utils/index.js';
import { getSubtitles } from './resources.js';
import type { AIOStreamsContext } from './types.js';
import { Wrapper } from './wrapper.js';

const API_KEY = 'rd-key';
const ID = 'tt1:1:2';
const FILENAME = 'Show S01E02.mkv';
const EXTRAS = `filename=${encodeURIComponent(FILENAME)}&videoSize=1`;
const ADDON_SUBTITLE: Subtitle = {
  id: 'addon-1',
  lang: 'eng',
  url: 'https://subs.example.com/1.srt',
};
const HEADER: MkvHeader = {
  segmentStart: 0,
  timecodeScaleNs: 1_000_000,
  tracks: [
    {
      number: 3,
      kind: 'subtitle',
      codecId: 'S_TEXT/UTF8',
      language: 'fre',
      forced: false,
    },
  ],
};

function userData(): UserData {
  return {
    embeddedSubtitles: true,
    services: [
      {
        id: constants.REALDEBRID_SERVICE,
        enabled: true,
        credentials: { apiKey: API_KEY },
      },
    ],
  } as unknown as UserData;
}

/** One addon that offers subtitles; `Wrapper.getSubtitles` is stubbed. */
function context(user: UserData): AIOStreamsContext {
  return {
    userData: user,
    addonInitialisationErrors: [],
    addons: [
      {
        instanceId: 'subs',
        name: 'Subs',
        manifestUrl: 'https://subs.example.com/manifest.json',
        preset: { id: 'subs', type: 'custom', options: {} },
      },
    ],
    supportedResources: { subs: [{ name: 'subtitles', types: ['series'] }] },
  } as unknown as AIOStreamsContext;
}

async function rememberedMemory(): Promise<PlaybackMemory> {
  const store = new Map<string, string>();
  const memory = playbackMemory({
    get: async (key) => store.get(key),
    set: async (key, value) => void store.set(key, value),
  });
  await memory.remember(playbackKey(API_KEY, ID), {
    [FILENAME]: 'https://aio.example.com/playback/abc',
  });
  return memory;
}

/** The real listing over a file whose header is read by `readHeader`. */
async function listing(readHeader: () => Promise<MkvHeader>) {
  const deps: EmbeddedSubsDeps = {
    resolveTarget: async () =>
      'https://x1.download.real-debrid.com/d/FILE/f.mkv',
    openReader: () => ({ read: async () => new Uint8Array() }),
    cache: { fetch: async () => '' },
    limit: pLimit(2),
    maxExtractions: 2,
    headers: { fetch: readHeader },
    extractable: { fetch: async () => HEADER.tracks.map((t) => t.number) },
    headerLimit: pLimit(4),
    noticeAfterMs: 5_000,
  };
  const memory = await rememberedMemory();
  return (request: Parameters<typeof listOpenedStreamSubtitles>[0]) =>
    listOpenedStreamSubtitles(request, deps, memory);
}

const ids = (subtitles: Subtitle[]) => subtitles.map((s) => s.id);

describe('getSubtitles with embedded subtitles on', () => {
  beforeEach(() => {
    mock.method(Wrapper.prototype, 'getSubtitles', async () => [
      ADDON_SUBTITLE,
    ]);
  });
  afterEach(() => mock.restoreAll());

  it('addsTheEmbeddedEntriesToThoseOfTheAddons', async () => {
    const res = await getSubtitles(
      context(userData()),
      'series',
      ID,
      EXTRAS,
      undefined,
      await listing(async () => HEADER)
    );
    assert.deepEqual(ids(res.data), ['addon-1', 'embedded-fra']);
    assert.deepEqual(res.errors, []);
    assert.equal(res.embeddedTimedOut, false);
  });

  it('keepsTheAddonsWhenTheHeaderFails', async () => {
    const res = await getSubtitles(
      context(userData()),
      'series',
      ID,
      EXTRAS,
      undefined,
      await listing(async () => {
        throw new Error('network down');
      })
    );
    assert.deepEqual(ids(res.data), ['addon-1']);
  });

  it('keepsTheAddonsWhenTheListingThrowsBeforeItStarts', async () => {
    const broken = userData();
    Object.defineProperty(broken, 'services', {
      get: () => {
        throw new Error('broken config');
      },
    });
    const res = await getSubtitles(
      context(broken),
      'series',
      ID,
      EXTRAS,
      undefined,
      await listing(async () => HEADER)
    );
    assert.deepEqual(ids(res.data), ['addon-1']);
  });

  it('keepsTheAddonsWhenTheBudgetRunsOut', async () => {
    const res = await getSubtitles(
      context(userData()),
      'series',
      ID,
      EXTRAS,
      10,
      await listing(() => new Promise(() => {}))
    );
    assert.deepEqual(ids(res.data), ['addon-1']);
    assert.equal(res.embeddedTimedOut, true);
  });

  it('passesOnTheBudgetOnlyWhenTheCallerSetsOne', async () => {
    const budgets: (number | undefined)[] = [];
    const listEmbedded: typeof listOpenedStreamSubtitles = async (request) => {
      budgets.push(request.budgetMs);
      return { entries: [], timedOut: false };
    };
    for (const budgetMs of [undefined, JELLYFIN_EMBEDDED_BUDGET_MS]) {
      await getSubtitles(
        context(userData()),
        'series',
        ID,
        EXTRAS,
        budgetMs,
        listEmbedded
      );
    }
    assert.deepEqual(budgets, [undefined, 3000]);
    assert.equal(LISTING_BUDGET_MS, 8000);
  });

  const FAILED_ADDON = {
    addon: {
      instanceId: 'broken',
      name: 'Broken',
      manifestUrl: 'https://broken.example.com/manifest.json',
      preset: { id: 'broken', type: 'custom', options: {} },
    },
    error: 'manifest timed out',
  };

  it('reportsAddonsThatFailedToStartNextToASubtitleAddon', async () => {
    const ctx = {
      ...context(userData()),
      addonInitialisationErrors: [FAILED_ADDON],
    } as unknown as AIOStreamsContext;
    const res = await getSubtitles(
      ctx,
      'series',
      ID,
      EXTRAS,
      undefined,
      await listing(async () => HEADER)
    );
    assert.deepEqual(res.errors, [
      { title: '[❌] Broken', description: 'manifest timed out' },
    ]);
  });

  it('keepsAddonStartUpErrorsOutWhenNoAddonServesSubtitles', async () => {
    const ctx = {
      ...context(userData()),
      supportedResources: { subs: [{ name: 'stream', types: ['series'] }] },
      addonInitialisationErrors: [FAILED_ADDON],
    } as unknown as AIOStreamsContext;
    const res = await getSubtitles(
      ctx,
      'series',
      ID,
      EXTRAS,
      undefined,
      await listing(async () => HEADER)
    );
    assert.deepEqual(ids(res.data), ['embedded-fra']);
    assert.deepEqual(res.errors, []);
  });

  it('reportsAddonStartUpErrorsWhenEmbeddedSubtitlesDoNotApply', async () => {
    for (const over of [{ embeddedSubtitles: false }, { services: [] }]) {
      const ctx = {
        ...context({ ...userData(), ...over }),
        supportedResources: {},
        addonInitialisationErrors: [FAILED_ADDON],
      } as unknown as AIOStreamsContext;
      const res = await getSubtitles(
        ctx,
        'series',
        ID,
        EXTRAS,
        undefined,
        await listing(async () => HEADER)
      );
      assert.deepEqual(res.data, []);
      assert.deepEqual(res.errors, [
        { title: '[❌] Broken', description: 'manifest timed out' },
      ]);
    }
  });
});
