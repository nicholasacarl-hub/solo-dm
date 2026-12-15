/** The join link (C2, C3): the repository and the campaign's branch, never a token; and GitHub's token page. */
import { describe, expect, it } from 'vitest';
import { joinLink, joinPartsOf, parseJoinLink, tokenLink } from './joinLink';

const APP = 'https://example.test/solo-dm/';
const PARTS = { owner: 'lantern-keepers', repo: 'drowned-lantern', branch: 'party-camp-1' };

describe('joinLink', () => {
  it('round-trips through parseJoinLink, and holds no token', () => {
    const link = joinLink(PARTS, APP);
    expect(link).toBe('https://example.test/solo-dm/#/join?owner=lantern-keepers&repo=drowned-lantern&branch=party-camp-1');
    expect(parseJoinLink(link)).toEqual(PARTS);
    expect(link).not.toMatch(/token|github_pat/i);
  });

  it("reads a pasted #/join?… part, around spaces, and the Join page's own query", () => {
    expect(parseJoinLink('  #/join?owner=lantern-keepers&repo=drowned-lantern&branch=party-camp-1\n')).toEqual(PARTS);
    expect(parseJoinLink('#/join?branch=party-camp-1&repo=drowned-lantern&owner=lantern-keepers')).toEqual(PARTS);
    expect(joinPartsOf(new URLSearchParams('owner=lantern-keepers&repo=drowned-lantern&branch=party-camp-1'))).toEqual(PARTS);
    // Dots, dashes and underscores are fine in GitHub names.
    const dotted = { owner: 'lantern.keepers_2', repo: 'drowned-lantern.v2', branch: 'party-a1_b-2' };
    expect(parseJoinLink(joinLink(dotted, APP))).toEqual(dotted);
  });

  it('refuses a bad owner, repository or branch, and text that is no join link', () => {
    const link = (owner: string, repo: string, branch: string) =>
      `${APP}#/join?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(branch)}`;
    expect(parseJoinLink(link('lantern keepers', 'drowned-lantern', 'party-camp-1'))).toBeNull();
    expect(parseJoinLink(link('lantern-keepers', 'drowned/lantern', 'party-camp-1'))).toBeNull();
    expect(parseJoinLink(link('', 'drowned-lantern', 'party-camp-1'))).toBeNull();
    expect(parseJoinLink(link('x'.repeat(101), 'drowned-lantern', 'party-camp-1'))).toBeNull();
    expect(parseJoinLink(link('lantern-keepers', 'drowned-lantern', 'main'))).toBeNull();
    expect(parseJoinLink(link('lantern-keepers', 'drowned-lantern', 'party-'))).toBeNull();
    expect(parseJoinLink(link('lantern-keepers', 'drowned-lantern', 'party-camp/1'))).toBeNull();
    expect(parseJoinLink(`${APP}#/join?owner=lantern-keepers&repo=drowned-lantern`)).toBeNull();
    expect(parseJoinLink('https://github.com/lantern-keepers/drowned-lantern')).toBeNull();
    expect(parseJoinLink('')).toBeNull();
  });
});

describe('tokenLink', () => {
  it("is GitHub's new fine-grained token page, filled in for the owner", () => {
    expect(tokenLink('lantern-keepers')).toBe(
      'https://github.com/settings/personal-access-tokens/new?name=Solo+DM+shared+campaign&target_name=lantern-keepers&expires_in=366&contents=write',
    );
    expect(tokenLink('a b&c')).toBe(
      'https://github.com/settings/personal-access-tokens/new?name=Solo+DM+shared+campaign&target_name=a%20b%26c&expires_in=366&contents=write',
    );
  });
});
