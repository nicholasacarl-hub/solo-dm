/**
 * The builder screen lists spells for its own campaign: that campaign's homebrew and shared homebrew, each
 * saying it is homebrew, and never another campaign's, which this campaign's DM couldn't look up (the rules
 * search hides it). The real rules index over the abridged SRD spell fixture; invented homebrew names only.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RulesIndex } from '@/data';
import { createRulesIndex } from '@/data/search';
import { useGame } from '@/state/gameStore';
import { sampleCampaign, sampleCharacter, samplePartyCampaign, sampleSecondHero, sampleSession } from '@/test/fixtures';
import { HOMEBREW_SOURCE_ID, type HomebrewEntry } from '@/types';
import { spellFixture } from '@/ui/builder/testing/builderFixture';
import { resetFakeGame } from '@/ui/builder/testing/fakeGameStore';
import { emptyDraft } from '@/ui/builder/types';
import { readDraft, writeDraft } from '@/ui/builder/useBuilderDraft';
import { autoCleanup, renderRoute } from '@/ui/shell/testUtils';
import { CharacterBuilderScreen } from './CharacterBuilderScreen';

const mocks = vi.hoisted(() => ({ index: null as RulesIndex | null }));

vi.mock('@/images', () => import('@/ui/play/testing/imagesMock'));
vi.mock('@/state/gameStore', async () => (await import('@/ui/builder/testing/fakeGameStore')).fakeGameStoreModule());
vi.mock('@/data', async () => {
  const { builderFixture } = await import('@/ui/builder/testing/builderFixture');
  const data = builderFixture();
  return {
    getBuilderProblems: () => [],
    countUnreviewedOptions: async () => [],
    useBuilderData: () => ({ data, error: null, loading: false }),
    loadBuilderData: async () => data,
    useRulesIndex: () => mocks.index,
    useRulesIndexState: () => ({ index: mocks.index, loading: false, error: null }),
    getRulesIndex: async () => mocks.index,
  };
});

const campaignA = sampleCampaign({ id: 'campaign-A' });

/** A spell the player saved in the Library, with the summary in the Homebrew dialog's hint format. */
const homebrewSpell = (id: string, name: string, campaignId: string | null): HomebrewEntry => ({
  id,
  sourceId: HOMEBREW_SOURCE_ID,
  sourceName: 'Homebrew',
  kind: 'spell',
  name,
  summary: 'Level 1 Evocation (Wizard)',
  text: `${name}: an invented spell.`,
  campaignId,
  origin: 'player',
  status: 'active',
  createdAt: 1,
  updatedAt: 1,
});

function renderScreen() {
  return renderRoute(<CharacterBuilderScreen />, { path: '/campaign/:id/character', at: `/campaign/${campaignA.id}/character` });
}

autoCleanup();
beforeEach(() => {
  sessionStorage.clear();
  resetFakeGame({ campaign: campaignA, character: null });
  mocks.index = createRulesIndex([
    ...spellFixture(),
    homebrewSpell('hb:ember-lance', 'Ember Lance', 'campaign-B'),
    homebrewSpell('hb:cinder-veil', 'Cinder Veil', 'campaign-A'),
    homebrewSpell('hb:lantern-spark', 'Lantern Spark', null),
  ]);
});

describe('CharacterBuilderScreen spells', () => {
  it("lists this campaign's and shared homebrew on the class list, labelled as homebrew, and never another campaign's", () => {
    // The scenario: Ember Lance was saved in campaign B, so campaign A's DM can't find it by name.
    expect(mocks.index?.findByName('Ember Lance', { campaignId: campaignA.id })).toBeUndefined();
    writeDraft(campaignA.id, { ...emptyDraft(), step: 'spells', classId: 'srd:class:wizard' });
    renderScreen();
    const spellbook = within(screen.getByRole('list', { name: 'Spellbook (level 1 spells)' }));
    expect(spellbook.queryByRole('checkbox', { name: /Ember Lance/ })).toBeNull();
    expect(spellbook.getByRole('checkbox', { name: /^Cinder Veil\s*From Homebrew/ })).toBeInTheDocument();
    expect(spellbook.getByRole('checkbox', { name: /^Lantern Spark\s*From Homebrew/ })).toBeInTheDocument();
    // The SRD's own spells name no source.
    expect(spellbook.getByRole('checkbox', { name: /^Magic Missile/ })).not.toHaveAccessibleName(/From/);
    expect(spellbook.getAllByRole('checkbox')).toHaveLength(9);
  });
});

describe('CharacterBuilderScreen: the second hero', () => {
  const at = (query: string) =>
    renderRoute(<CharacterBuilderScreen />, { path: '/campaign/:id/character', at: `/campaign/${campaignA.id}/character${query}` });
  /** A draft at Review with only the class chosen ("Let the DM finish it" fills the rest). */
  const fighter = (name: string) => ({ ...emptyDraft(), step: 'review' as const, classId: 'srd:class:fighter', name });

  /** Whether `text` is on the page at any moment from now until the returned check. */
  function watchFor(text: string): () => boolean {
    let seen = false;
    const look = () => {
      seen ||= document.body.textContent?.includes(text) ?? false;
    };
    const observer = new MutationObserver(look);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return () => {
      look();
      observer.disconnect();
      return seen;
    };
  }

  /** Let the DM finish the open choices, then save. */
  async function finishAndSave() {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Let the DM finish it/ }));
    await user.click(screen.getByRole('button', { name: 'Begin the adventure' }));
  }

  it('says why not, with a way back to the table, while a session is in progress', () => {
    resetFakeGame({ campaign: campaignA, character: sampleCharacter(), activeSession: sampleSession({ campaignId: campaignA.id }) });
    at('?seat=2');
    expect(screen.getByText("You can't add a hero right now")).toBeInTheDocument();
    expect(screen.getByText('End the session at the table first, then add the hero.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the table' })).toHaveAttribute('href', '/play/campaign-A');
    expect(screen.queryByRole('heading', { name: 'Create the second hero' })).not.toBeInTheDocument();
  });

  it('builds the second hero between sessions: addHero, then the table, never the refusal', async () => {
    resetFakeGame({ campaign: sampleCampaign({ id: campaignA.id, activeSessionId: null }), character: sampleCharacter() });
    writeDraft(`${campaignA.id}:2`, fighter('Rook'));
    const { router } = at('?seat=2');
    expect(screen.getByRole('heading', { name: 'Create the second hero' })).toBeInTheDocument();
    expect(
      screen.getByText('For The Drowned Lantern. The second player builds a hero of their own: you take turns at this device.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the table' })).toHaveAttribute('href', '/play/campaign-A');

    const refusalShown = watchFor("You can't add a hero right now");
    await finishAndSave();
    await waitFor(() => expect(router.state.location.pathname).toBe('/play/campaign-A'));
    expect(refusalShown()).toBe(false);
    expect(useGame.getState().addHero).toHaveBeenCalledTimes(1);
    expect(useGame.getState().party.map((h) => h.name)).toEqual(['Mira Voss', 'Rook']);
    expect(readDraft(`${campaignA.id}:2`)).toBeNull();
  });

  it("sends the first hero of a campaign made for two on to the second hero's builder", async () => {
    resetFakeGame({ campaign: sampleCampaign({ id: campaignA.id, characterId: null, activeSessionId: null, party: [] }), character: null });
    writeDraft(campaignA.id, fighter('Ash'));
    const { router } = renderScreen();
    expect(screen.getByRole('heading', { name: 'Create the first hero' })).toBeInTheDocument();

    await finishAndSave();
    expect(await screen.findByRole('heading', { name: 'Create the second hero' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?seat=2');
    const ash = useGame.getState().party[0];
    expect(ash.name).toBe('Ash');
    expect(useGame.getState().campaign?.party).toEqual([{ characterId: ash.id }]);
  });

  it("rebuilds Linnet Corbie from Linnet's own draft and tells the DM in the name of Linnet's player", async () => {
    const linnet = sampleSecondHero();
    resetFakeGame({ campaign: samplePartyCampaign({ id: campaignA.id }), character: linnet, party: [sampleCharacter(), linnet] });
    writeDraft(campaignA.id, { ...emptyDraft(), step: 'review', classId: 'srd:class:wizard', name: 'Mira Voss' });
    writeDraft(`${campaignA.id}:2`, fighter('Linnet Corbie'));
    at('?rebuild=1');
    expect(screen.getByRole('heading', { name: 'Rebuild your hero' })).toBeInTheDocument();

    await finishAndSave();
    await waitFor(() => expect(useGame.getState().queueDmNotice).toHaveBeenCalledTimes(1));
    expect(vi.mocked(useGame.getState().queueDmNotice).mock.calls[0][1]).toBe('char-2');
    expect(useGame.getState().pendingDmNotices).toEqual([
      expect.stringMatching(/^Linnet Corbie's player rebuilt their character from scratch: Linnet Corbie, .*Fighter.*\(level 1\)\. /),
    ]);
    expect(useGame.getState().party.map((h) => [h.id, h.classes[0]?.name])).toEqual([
      ['char-1', 'Wizard'],
      ['char-2', 'Fighter'],
    ]);
    // Mira Voss's draft is untouched; Linnet's is used up.
    expect(readDraft(campaignA.id)?.classId).toBe('srd:class:wizard');
    expect(readDraft(`${campaignA.id}:2`)).toBeNull();
  });
});
