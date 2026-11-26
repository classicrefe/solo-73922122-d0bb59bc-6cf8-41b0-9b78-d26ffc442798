import { describe, expect, it } from 'vitest';
import { runSelfChecks } from '../src/core/selfcheck';

const results = runSelfChecks();

describe('PolyrhythmEngine 自检场景', () => {
  for (const result of results) {
    it(result.name, () => {
      expect(result.ok, result.detail).toBe(true);
    });
  }
});
