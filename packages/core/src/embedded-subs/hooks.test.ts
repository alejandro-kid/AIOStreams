/*
 * Pins the places where embedded subtitles hook into upstream files, so that a
 * merge that drops one of them fails here.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { UserData } from '../db/schemas.js';
import { buildResources, emptySetup } from '../main/setup.js';
import { mergeConfigs } from '../utils/config.js';
import { constants } from '../utils/index.js';

/** Resource names a config with one stream-only addon ends up declaring. */
function declaredResources(userData: Record<string, unknown>): string[] {
  const ctx = {
    ...emptySetup(),
    userData: userData as unknown as UserData,
    options: undefined,
  };
  ctx.addons = [{ instanceId: 'a', name: 'A' }] as typeof ctx.addons;
  ctx.manifests = {
    a: {
      id: 'a',
      name: 'A',
      version: '1.0.0',
      types: ['movie'],
      resources: ['stream'],
      catalogs: [],
    },
  } as unknown as typeof ctx.manifests;
  buildResources(ctx);
  return ctx.finalResources.map((r) => r.name);
}

describe('embedded subtitles hooks in upstream files', () => {
  it('buildResourcesDeclaresSubtitlesWhenTheOptionApplies', () => {
    const services = [
      {
        id: constants.REALDEBRID_SERVICE,
        enabled: true,
        credentials: { apiKey: 'rd-key' },
      },
    ];
    assert.ok(
      declaredResources({ embeddedSubtitles: true, services }).includes(
        'subtitles'
      )
    );
    assert.ok(!declaredResources({ services }).includes('subtitles'));
  });

  it('aChildConfigInheritsTheOptionFromItsParent', () => {
    const config = (over: Record<string, unknown>) =>
      over as unknown as UserData;
    const inherited = mergeConfigs(
      config({ embeddedSubtitles: true }),
      config({})
    );
    assert.equal(inherited.embeddedSubtitles, true);

    const unset = mergeConfigs(config({}), config({ embeddedSubtitles: true }));
    assert.equal(unset.embeddedSubtitles, undefined);

    const overridden = mergeConfigs(
      config({ embeddedSubtitles: true }),
      config({
        embeddedSubtitles: false,
        parentConfig: { mergeStrategies: { misc: 'override' } },
      })
    );
    assert.equal(overridden.embeddedSubtitles, false);
  });
});
