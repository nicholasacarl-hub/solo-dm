import { describe, expect, it } from 'vitest';
import { compareBuilds, type AppBuild } from './build';

const deploy = (run: number, sha = `sha-${run}`): AppBuild => ({ run, sha });
const dev = (sha = 'dev'): AppBuild => ({ run: null, sha });

describe('compareBuilds (the version rule of a shared campaign)', () => {
  it('the same deploy is the same build', () => {
    expect(compareBuilds(deploy(41), deploy(41))).toBe('same');
  });

  it('equal runs with other commits are a mismatch (no order between them)', () => {
    expect(compareBuilds(deploy(41, 'aaa'), deploy(41, 'bbb'))).toBe('mismatch');
  });

  it('a lower run is older, a higher run is newer, whatever the commits', () => {
    expect(compareBuilds(deploy(40), deploy(41))).toBe('this-older');
    expect(compareBuilds(deploy(42), deploy(41))).toBe('this-newer');
    expect(compareBuilds(deploy(9, 'same'), deploy(10, 'same'))).toBe('this-older');
  });

  it('two unnumbered builds are the same only with equal commits', () => {
    expect(compareBuilds(dev(), dev())).toBe('same');
    expect(compareBuilds(dev('dev'), dev('local-edit'))).toBe('mismatch');
  });

  it('a numbered and an unnumbered build are a mismatch, either way round', () => {
    expect(compareBuilds(deploy(41), dev())).toBe('mismatch');
    expect(compareBuilds(dev(), deploy(41))).toBe('mismatch');
  });
});
