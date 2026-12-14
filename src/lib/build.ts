/**
 * Which build of Solo DM this is, so two devices sharing a campaign can tell when one runs older code
 * (docs/DESIGN.md, Two devices). Deploys number their builds; dev servers and tests are { run: null, sha: 'dev' }.
 */
export interface AppBuild {
  run: number | null;
  sha: string;
}

declare const __APP_BUILD__: AppBuild | undefined;

export const APP_BUILD: AppBuild = typeof __APP_BUILD__ === 'undefined' ? { run: null, sha: 'dev' } : __APP_BUILD__;

export type BuildOrder = 'same' | 'this-older' | 'this-newer' | 'mismatch';

/** How `mine` compares with the build that wrote a shared file. Different code with no order is a mismatch. */
export function compareBuilds(mine: AppBuild, theirs: AppBuild): BuildOrder {
  if (mine.run !== null && theirs.run !== null) {
    if (mine.run === theirs.run) return mine.sha === theirs.sha ? 'same' : 'mismatch';
    return mine.run < theirs.run ? 'this-older' : 'this-newer';
  }
  if (mine.run === null && theirs.run === null) return mine.sha === theirs.sha ? 'same' : 'mismatch';
  return 'mismatch';
}
