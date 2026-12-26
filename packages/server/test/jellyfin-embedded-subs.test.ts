import './env.js';
import { describe, expect, it, vi } from 'vitest';
import type { PlaybackMemo } from '@aiostreams/core';
import type { JellyfinRequestContext } from '../src/routes/jellyfin/context.js';
import { enrichSourceSubtitles } from '../src/routes/jellyfin/resolve.js';

describe('enrichSourceSubtitles with embedded subtitles', () => {
  it('waits 3s for the listing and retries a timed out one only once', async () => {
    const getSubtitles = vi.fn(async () => ({
      data: [],
      errors: [],
      embeddedTimedOut: true,
    }));
    const ctx = {
      uuid: 'u',
      userData: {},
      profile: { id: '' },
      scope: () => 's',
      engine: async () => ({ getSubtitles }),
    } as unknown as JellyfinRequestContext;
    const memo = {
      uuid: 'u',
      encryptedPassword: 'p',
      itemId: 'item',
      type: 'movie',
      videoId: 'tt1',
      psid: 'psid',
      sources: [{ msid: 'm', filename: 'Movie.mkv', subtitles: [] }],
      addonSubtitles: [],
      createdAt: 0,
    } as unknown as PlaybackMemo;

    await enrichSourceSubtitles(ctx, memo);
    await enrichSourceSubtitles(ctx, memo);
    await enrichSourceSubtitles(ctx, memo);

    expect(getSubtitles).toHaveBeenCalledTimes(2);
    expect(getSubtitles).toHaveBeenCalledWith(
      'movie',
      'tt1',
      'filename=Movie.mkv',
      3000
    );
  });
});
