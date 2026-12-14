import './testing/setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dm } from '@/dm';
import { sampleParty, samplePartyCampaign } from '@/test/fixtures';
import { sendToDm } from './dmStatus';
import { X_CARD_MESSAGE } from './format';
import { usePlayView } from './playView';
import { resetDmMock } from './testing/dmMock';
import { seedGame } from './testing/seed';

vi.mock('@/dm', () => import('./testing/dmMock'));

const twoHeroes = () => seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), combat: null, log: [] });

beforeEach(() => {
  resetDmMock();
});

describe('sendToDm', () => {
  it('sends as the picked hero, then clears the pick (the next words go as the hero on screen)', async () => {
    twoHeroes();
    usePlayView.getState().setSpeaker('char-2');
    await expect(sendToDm('I hold the lantern up.')).resolves.toBe(true);
    expect(dm.sendPlayerMessage).toHaveBeenCalledWith('I hold the lantern up.', 'char-2');
    expect(usePlayView.getState().speaker).toBeNull();

    await sendToDm('I keep watch.');
    expect(dm.sendPlayerMessage).toHaveBeenLastCalledWith('I keep watch.', 'char-1');
  });

  it('puts the pick back when the DM refuses the words', async () => {
    twoHeroes();
    usePlayView.getState().setSpeaker('char-2');
    vi.mocked(dm.sendPlayerMessage).mockRejectedValueOnce(new Error('The DM is busy.'));
    await expect(sendToDm('I hold the lantern up.')).resolves.toBe(false);
    expect(usePlayView.getState().speaker).toBe('char-2');
  });

  it('sends the X-card as the whole table, never as a hero, and keeps the pick', async () => {
    twoHeroes();
    usePlayView.getState().setSpeaker('char-2');
    await sendToDm(X_CARD_MESSAGE);
    expect(vi.mocked(dm.sendPlayerMessage).mock.calls).toEqual([[X_CARD_MESSAGE]]);
    expect(usePlayView.getState().speaker).toBe('char-2');
  });

  it('sends the text alone with one hero, as before', async () => {
    seedGame();
    await sendToDm('I wait.');
    expect(dm.sendPlayerMessage).toHaveBeenCalledWith('I wait.');
    expect(vi.mocked(dm.sendPlayerMessage).mock.calls[0]).toHaveLength(1);
  });
});
