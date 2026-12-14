import { describe, expect, it, vi } from 'vitest';
import { _resetEnvWarnCacheForTests } from './env-config.js';
import * as specVersions from './spec-version.js';
import {
  CAPABILITY_ONLY_SPEC_VERSIONS,
  crossesStructuralSpecVersion,
  isLegacySpecVersion,
  mintedSpecVersion,
  requiresNewerWorld,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_DEFAULT_MINTED,
  SPEC_VERSION_DEFAULT_MINTED_FENCED,
  SPEC_VERSION_DEFAULT_MINTED_LOCKS,
  SPEC_VERSION_DEFAULT_MINTED_RATE_LIMITS,
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_MAX_SUPPORTED,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_ATTRIBUTES,
  SPEC_VERSION_SUPPORTS_COMPRESSION,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  SPEC_VERSION_SUPPORTS_SEALED_LOG,
  SPEC_VERSION_SUPPORTS_SLOT_IDENTITY,
  STRUCTURAL_SPEC_VERSIONS,
} from './spec-version.js';

describe('spec version classification', () => {
  const versionConstants = Object.entries(specVersions).filter(
    ([name]) =>
      name.startsWith('SPEC_VERSION_SUPPORTS_') ||
      name === 'SPEC_VERSION_SINGLE_ORCHESTRATOR' ||
      name === 'SPEC_VERSION_RATE_LIMITS' ||
      name === 'SPEC_VERSION_LOCKS'
  ) as [string, number][];

  it.each(
    versionConstants
  )('%s is classified as capability-only or structural', (_name, version) => {
    // A new version constant must be placed in exactly one set: a backend
    // raises running runs across capability-only versions, so leaving a
    // structural one out of STRUCTURAL_SPEC_VERSIONS is only safe because
    // the check is an allow-list, and this keeps the lists honest.
    expect(
      Number(CAPABILITY_ONLY_SPEC_VERSIONS.has(version)) +
        Number(STRUCTURAL_SPEC_VERSIONS.has(version))
    ).toBe(1);
  });

  it('treats slot identity and the sealed log as structural', () => {
    expect(crossesStructuralSpecVersion(5, 6)).toBe(true);
    expect(crossesStructuralSpecVersion(6, 7)).toBe(true);
    expect(crossesStructuralSpecVersion(3, 8)).toBe(true);
  });

  it('treats the single-orchestrator version as structural', () => {
    expect(STRUCTURAL_SPEC_VERSIONS.has(SPEC_VERSION_SINGLE_ORCHESTRATOR)).toBe(
      true
    );
    expect(
      crossesStructuralSpecVersion(
        SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
        SPEC_VERSION_SINGLE_ORCHESTRATOR
      )
    ).toBe(true);
  });

  it('lets a spec 9 run be raised to rate limits', () => {
    expect(CAPABILITY_ONLY_SPEC_VERSIONS.has(SPEC_VERSION_RATE_LIMITS)).toBe(
      true
    );
    expect(
      crossesStructuralSpecVersion(
        SPEC_VERSION_SINGLE_ORCHESTRATOR,
        SPEC_VERSION_RATE_LIMITS
      )
    ).toBe(false);
  });

  it('lets capability-only versions be crossed', () => {
    expect(crossesStructuralSpecVersion(3, 5)).toBe(false);
    expect(crossesStructuralSpecVersion(7, 8)).toBe(false);
    expect(crossesStructuralSpecVersion(8, 8)).toBe(false);
  });

  it('treats an unclassified future version as structural', () => {
    expect(
      crossesStructuralSpecVersion(
        SPEC_VERSION_MAX_SUPPORTED,
        SPEC_VERSION_MAX_SUPPORTED + 1
      )
    ).toBe(true);
  });
});

describe('spec version constants', () => {
  it('current spec version is the hook-force-claim version', () => {
    expect(SPEC_VERSION_SUPPORTS_SLOT_IDENTITY).toBe(6);
    expect(SPEC_VERSION_SUPPORTS_SEALED_LOG).toBe(7);
    expect(SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM).toBe(8);
    expect(SPEC_VERSION_SINGLE_ORCHESTRATOR).toBe(9);
    expect(SPEC_VERSION_CURRENT).toBe(SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM);
    expect(SPEC_VERSION_DEFAULT_MINTED).toBe(SPEC_VERSION_CURRENT);
    expect(SPEC_VERSION_DEFAULT_MINTED_FENCED).toBe(
      SPEC_VERSION_SINGLE_ORCHESTRATOR
    );
    expect(SPEC_VERSION_DEFAULT_MINTED_RATE_LIMITS).toBe(
      SPEC_VERSION_RATE_LIMITS
    );
    // Spec 9 is structural, so the version assumed for a run that reports
    // none stays below it; only a fenced World mints it.
    expect(SPEC_VERSION_CURRENT).toBeLessThan(SPEC_VERSION_SINGLE_ORCHESTRATOR);
  });

  describe('mintedSpecVersion', () => {
    it('stamps the current version by default for a World without the fence', () => {
      expect(mintedSpecVersion({})).toBe(SPEC_VERSION_CURRENT);
      expect(mintedSpecVersion({}, { inBandFence: false })).toBe(
        SPEC_VERSION_CURRENT
      );
      expect(mintedSpecVersion({})).toBeGreaterThanOrEqual(
        SPEC_VERSION_SUPPORTS_SEALED_LOG
      );
    });

    it('stamps the rate limits version by default for a World with the fence and rate limits', () => {
      const full = { inBandFence: true, rateLimits: true };
      expect(mintedSpecVersion({}, full)).toBe(SPEC_VERSION_RATE_LIMITS);
      expect(mintedSpecVersion({ WORKFLOW_SPEC_VERSION: ' ' }, full)).toBe(
        SPEC_VERSION_RATE_LIMITS
      );
      // Spec 9 and spec 8 stay one setting away.
      for (const v of [
        SPEC_VERSION_SINGLE_ORCHESTRATOR,
        SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
      ]) {
        expect(
          mintedSpecVersion({ WORKFLOW_SPEC_VERSION: String(v) }, full)
        ).toBe(v);
      }
      // Rate limits without the fence can't mint spec 9 or later.
      expect(mintedSpecVersion({}, { rateLimits: true })).toBe(
        SPEC_VERSION_DEFAULT_MINTED
      );
    });

    it('stamps the single-orchestrator version by default for a fenced World without rate limits', () => {
      const fenced = { inBandFence: true };
      expect(mintedSpecVersion({}, fenced)).toBe(
        SPEC_VERSION_SINGLE_ORCHESTRATOR
      );
      expect(mintedSpecVersion({ WORKFLOW_SPEC_VERSION: '' }, fenced)).toBe(
        SPEC_VERSION_SINGLE_ORCHESTRATOR
      );
      // Spec 8 stays one setting away.
      expect(
        mintedSpecVersion(
          {
            WORKFLOW_SPEC_VERSION: String(
              SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM
            ),
          },
          fenced
        )
      ).toBe(SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM);
    });

    it('stamps any supported version WORKFLOW_SPEC_VERSION names', () => {
      const fenced = { inBandFence: true, rateLimits: true, locks: true };
      for (
        let v = SPEC_VERSION_SUPPORTS_SLOT_IDENTITY;
        v <= SPEC_VERSION_MAX_SUPPORTED;
        v++
      ) {
        expect(
          mintedSpecVersion({ WORKFLOW_SPEC_VERSION: String(v) }, fenced)
        ).toBe(v);
        expect(
          mintedSpecVersion({ WORKFLOW_SPEC_VERSION: ` ${v}\n` }, fenced)
        ).toBe(v);
      }
      expect(
        mintedSpecVersion({
          WORKFLOW_SPEC_VERSION: String(SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM),
        })
      ).toBe(SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM);
    });

    it('stamps spec 10 only for a World that reserves rate limit slots', () => {
      _resetEnvWarnCacheForTests();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const env = { WORKFLOW_SPEC_VERSION: String(SPEC_VERSION_RATE_LIMITS) };
        expect(
          mintedSpecVersion(env, { inBandFence: true, rateLimits: true })
        ).toBe(SPEC_VERSION_RATE_LIMITS);
        // Fenced but no reservations: the closest it can do is spec 9.
        expect(mintedSpecVersion(env, { inBandFence: true })).toBe(
          SPEC_VERSION_SINGLE_ORCHESTRATOR
        );
        // No fence at all: the default, as for spec 9.
        expect(mintedSpecVersion(env, { rateLimits: true })).toBe(
          SPEC_VERSION_DEFAULT_MINTED
        );
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        warn.mockRestore();
        _resetEnvWarnCacheForTests();
      }
    });

    it('stamps spec 11 only for a World that keeps locks and rate limits', () => {
      _resetEnvWarnCacheForTests();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const all = { inBandFence: true, rateLimits: true, locks: true };
        // The default for a World with every capability.
        expect(mintedSpecVersion({}, all)).toBe(SPEC_VERSION_LOCKS);
        expect(SPEC_VERSION_DEFAULT_MINTED_LOCKS).toBe(SPEC_VERSION_LOCKS);
        // Without locks the default stays at spec 10.
        expect(
          mintedSpecVersion({}, { inBandFence: true, rateLimits: true })
        ).toBe(SPEC_VERSION_RATE_LIMITS);
        const env = { WORKFLOW_SPEC_VERSION: String(SPEC_VERSION_LOCKS) };
        expect(mintedSpecVersion(env, all)).toBe(SPEC_VERSION_LOCKS);
        // Asked for 11 without locks: the closest it can do is spec 10.
        expect(
          mintedSpecVersion(env, { inBandFence: true, rateLimits: true })
        ).toBe(SPEC_VERSION_RATE_LIMITS);
        // Locks without rate limits: spec 11 builds on 10, so spec 9.
        expect(mintedSpecVersion(env, { inBandFence: true, locks: true })).toBe(
          SPEC_VERSION_SINGLE_ORCHESTRATOR
        );
        // Keeping new runs on 10 works on a World with locks.
        expect(
          mintedSpecVersion(
            { WORKFLOW_SPEC_VERSION: String(SPEC_VERSION_RATE_LIMITS) },
            all
          )
        ).toBe(SPEC_VERSION_RATE_LIMITS);
        expect(warn).toHaveBeenCalledTimes(2);
        expect(CAPABILITY_ONLY_SPEC_VERSIONS.has(SPEC_VERSION_LOCKS)).toBe(
          true
        );
      } finally {
        warn.mockRestore();
        _resetEnvWarnCacheForTests();
      }
    });

    it('ignores an unrecognised WORKFLOW_SPEC_VERSION, and warns once per value', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const unsupported = [
          String(SPEC_VERSION_SUPPORTS_SLOT_IDENTITY - 1),
          String(SPEC_VERSION_MAX_SUPPORTED + 1),
          'eight',
          '8.5',
          '-8',
        ];
        for (const raw of unsupported) {
          expect(mintedSpecVersion({ WORKFLOW_SPEC_VERSION: raw })).toBe(
            SPEC_VERSION_CURRENT
          );
          expect(mintedSpecVersion({ WORKFLOW_SPEC_VERSION: raw })).toBe(
            SPEC_VERSION_CURRENT
          );
        }
        expect(warn).toHaveBeenCalledTimes(unsupported.length);
        expect(String(warn.mock.calls[0]?.[0])).toContain(
          'Ignoring WORKFLOW_SPEC_VERSION'
        );
        expect(mintedSpecVersion({ WORKFLOW_SPEC_VERSION: '' })).toBe(
          SPEC_VERSION_CURRENT
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('falls back to spec 8 on a fenced World when the value is set but not understood', () => {
      // The variable is usually set to opt out of spec 9 during a rolling
      // upgrade, so a typo in it must not create spec 9 runs.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const fenced = { inBandFence: true, rateLimits: true };
        const typos = ['8.0', 'v8', 'spec8', 'eight-fenced', '99'];
        for (const raw of typos) {
          expect(
            mintedSpecVersion({ WORKFLOW_SPEC_VERSION: raw }, fenced)
          ).toBe(SPEC_VERSION_DEFAULT_MINTED);
        }
        expect(warn).toHaveBeenCalledTimes(typos.length);
        for (const [message] of warn.mock.calls) {
          expect(String(message)).toContain(
            `so new runs use spec ${SPEC_VERSION_DEFAULT_MINTED}`
          );
        }
        // Unset or empty still takes the fenced default.
        expect(mintedSpecVersion({}, fenced)).toBe(
          SPEC_VERSION_DEFAULT_MINTED_RATE_LIMITS
        );
        expect(mintedSpecVersion({ WORKFLOW_SPEC_VERSION: ' ' }, fenced)).toBe(
          SPEC_VERSION_DEFAULT_MINTED_RATE_LIMITS
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('stamps the single-orchestrator version only for a fenced World', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const env = {
          WORKFLOW_SPEC_VERSION: String(SPEC_VERSION_SINGLE_ORCHESTRATOR),
        };
        expect(mintedSpecVersion(env, { inBandFence: true })).toBe(
          SPEC_VERSION_SINGLE_ORCHESTRATOR
        );
        // A World written to the earlier guide passes no options: it keeps
        // creating spec 8 runs, and the ignored setting warns once.
        expect(mintedSpecVersion(env)).toBe(SPEC_VERSION_DEFAULT_MINTED);
        expect(mintedSpecVersion(env, { inBandFence: false })).toBe(
          SPEC_VERSION_DEFAULT_MINTED
        );
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain(
          'capabilities.inBandFence'
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('never stamps the single-orchestrator version for a World without the fence', () => {
      expect(mintedSpecVersion({})).toBeLessThan(
        SPEC_VERSION_SINGLE_ORCHESTRATOR
      );
    });

    it('never stamps a version this build cannot read back', () => {
      expect(mintedSpecVersion({})).toBeLessThanOrEqual(
        SPEC_VERSION_MAX_SUPPORTED
      );
      expect(mintedSpecVersion({}, { inBandFence: true })).toBeLessThanOrEqual(
        SPEC_VERSION_MAX_SUPPORTED
      );
      expect(
        mintedSpecVersion({}, { inBandFence: true, rateLimits: true })
      ).toBeLessThanOrEqual(SPEC_VERSION_MAX_SUPPORTED);
    });
  });

  it('the readable ceiling moves with the version we stamp', () => {
    // "What do we write?" and "what can we still read?" are separate dials,
    // and the ceiling must never sit below the default: an SDK that stamps a
    // version it cannot read back would reject its own runs.
    expect(SPEC_VERSION_MAX_SUPPORTED).toBe(SPEC_VERSION_LOCKS);
    expect(SPEC_VERSION_MAX_SUPPORTED).toBeGreaterThanOrEqual(
      SPEC_VERSION_CURRENT
    );
  });
});

describe('requiresNewerWorld', () => {
  it('accepts runs at or below the current spec version', () => {
    expect(requiresNewerWorld(SPEC_VERSION_CURRENT)).toBe(false);
    expect(requiresNewerWorld(SPEC_VERSION_SUPPORTS_ATTRIBUTES)).toBe(false);
    expect(requiresNewerWorld(SPEC_VERSION_LEGACY)).toBe(false);
    expect(requiresNewerWorld(undefined)).toBe(false);
    expect(requiresNewerWorld(null)).toBe(false);
  });

  it('accepts a slot-identity run even though it is above the default', () => {
    // world-vercel stamps this version on the runs it creates. Testing
    // against SPEC_VERSION_CURRENT instead of the ceiling would make this SDK
    // reject the runs its own adapter just wrote.
    expect(requiresNewerWorld(SPEC_VERSION_SUPPORTS_SLOT_IDENTITY)).toBe(false);
  });

  it('rejects runs newer than the highest supported spec version', () => {
    // This is the contract that protects older SDKs from compressed
    // payloads they cannot decode: a spec-5 run read by an SDK whose
    // ceiling is 4 fails this check up front (with RunNotSupportedError at
    // the storage layer) instead of failing on individual compressed
    // payloads.
    expect(requiresNewerWorld(SPEC_VERSION_MAX_SUPPORTED + 1)).toBe(true);
  });

  it('simulates a v4 reader rejecting a compression-era run', () => {
    // A v4 SDK has SPEC_VERSION_CURRENT = 4. Its requiresNewerWorld(v)
    // is `v > 4`, so a spec-5 run is rejected. We can't import the old
    // constant, so replicate the v4 predicate explicitly.
    const v4RequiresNewerWorld = (v: number) => v > 4;
    expect(v4RequiresNewerWorld(SPEC_VERSION_SUPPORTS_COMPRESSION)).toBe(true);
  });
});

describe('isLegacySpecVersion', () => {
  it('is unaffected by the current-version bump', () => {
    expect(isLegacySpecVersion(1)).toBe(true);
    expect(isLegacySpecVersion(undefined)).toBe(true);
    expect(isLegacySpecVersion(2)).toBe(false);
    expect(isLegacySpecVersion(4)).toBe(false);
    expect(isLegacySpecVersion(5)).toBe(false);
  });
});
