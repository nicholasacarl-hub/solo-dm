import { describe, expect, it } from 'vitest';
import {
  sampleCampaign,
  sampleCharacter,
  sampleCombat,
  sampleCompanions,
  sampleParty,
  samplePartyCampaign,
  sampleSecondHero,
  sampleSession,
  sampleSettings,
} from '@/test/fixtures';
import {
  addHeroRefusal,
  awayNotice,
  backNotice,
  heroArgs,
  heroById,
  joinNotice,
  nameClash,
  noticeFor,
  withSheet,
} from './heroes';

describe('withSheet and heroById', () => {
  it('puts a sheet in place in the party, and as the hero in focus when it is that hero', () => {
    const [mira, linnet] = sampleParty();
    const hurt = { ...linnet, hp: { ...linnet.hp, current: 5 } };
    expect(withSheet({ character: mira, party: [mira, linnet] }, hurt)).toEqual({ character: mira, party: [mira, hurt] });
    expect(withSheet({ character: linnet, party: [mira, linnet] }, hurt)).toEqual({ character: hurt, party: [mira, hurt] });
    // One hero: party and focus both.
    const tired = { ...mira, exhaustion: 1 };
    expect(withSheet({ character: mira, party: [mira] }, tired)).toEqual({ character: tired, party: [tired] });
    // A sheet that isn't in the party leaves it alone; with nothing in focus it comes into focus.
    expect(withSheet({ character: null, party: [] }, mira)).toEqual({ character: mira, party: [] });
  });

  it('finds a hero by id, else the hero in focus', () => {
    const [mira, linnet] = sampleParty();
    const s = { character: mira, party: [mira, linnet] };
    expect(heroById(s, 'char-2')).toBe(linnet);
    expect(heroById(s)).toBe(mira);
    expect(heroById(s, 'char-9')).toBeNull();
    expect(heroById({ character: null, party: [] })).toBeNull();
  });
});

describe('addHeroRefusal', () => {
  const ready = () => ({ party: [sampleCharacter()], campaign: sampleCampaign({ activeSessionId: null }), activeSession: null, combat: null });

  it('says why a second hero cannot join now, in order', () => {
    expect(addHeroRefusal({ ...ready(), party: [] })).toBe('Build the first hero before adding a second.');
    expect(addHeroRefusal({ ...ready(), party: sampleParty() })).toBe('This campaign already has two heroes.');
    expect(addHeroRefusal({ ...ready(), activeSession: sampleSession() })).toBe('End the session at the table first, then add the hero.');
    expect(addHeroRefusal({ ...ready(), combat: sampleCombat() })).toBe('Finish the fight before adding a hero.');
    // A fight that has ended is no fight.
    expect(addHeroRefusal({ ...ready(), combat: { ...sampleCombat(), active: false } })).toBeNull();
    expect(addHeroRefusal(ready())).toBeNull();
  });

  it('refuses a name the hero or a companion already has', () => {
    expect(addHeroRefusal(ready(), 'Linnet Corbie')).toBeNull();
    expect(addHeroRefusal(ready(), '  mira VOSS ')).toBe('Another hero or a companion is already called mira VOSS.');
    const withCompanions = { ...ready(), campaign: sampleCampaign({ activeSessionId: null, companions: sampleCompanions() }) };
    expect(addHeroRefusal(withCompanions, 'Brindle')).toBe('Another hero or a companion is already called Brindle.');
    // A blank name is the builder's to refuse.
    expect(addHeroRefusal(ready(), '   ')).toBeNull();
  });
});

describe('nameClash', () => {
  it("refuses the other hero's name in any case, and never clashes with no other hero", () => {
    const [mira] = sampleParty();
    expect(nameClash([mira], 'MIRA voss ')).toBe('The other hero is already called MIRA voss: give this hero another name.');
    expect(nameClash([mira], 'Linnet Corbie')).toBeNull();
    expect(nameClash([], 'Mira Voss')).toBeNull();
  });
});

describe('noticeFor (two heroes: a notice about one hero names the hero)', () => {
  const party = sampleParty();

  it("names the hero, or the hero's player, or puts the hero's name in front", () => {
    expect(noticeFor(party, 'Player is now concentrating on Bless.', 'char-2')).toBe('Linnet Corbie is now concentrating on Bless.');
    expect(noticeFor(party, 'Player set HP to 12/21.', 'char-2')).toBe("Linnet Corbie's player set HP to 12/21.");
    expect(noticeFor(party, 'The player rolled a 17 for Perception.', 'char-2')).toBe("Linnet Corbie's player rolled a 17 for Perception.");
    expect(noticeFor(party, 'Heroic Inspiration was spent.', 'char-1')).toBe('For Mira Voss: Heroic Inspiration was spent.');
    // "Players" isn't "Player".
    expect(noticeFor(party, 'Players agreed to split up.', 'char-1')).toBe('For Mira Voss: Players agreed to split up.');
  });

  it('leaves the text as it is with one hero, without an id or for an unknown hero', () => {
    expect(noticeFor([sampleCharacter()], 'Player set HP to 12/17.', 'char-1')).toBe('Player set HP to 12/17.');
    expect(noticeFor(party, 'Player set HP to 12/17.')).toBe('Player set HP to 12/17.');
    expect(noticeFor(party, 'Player set HP to 12/17.', 'char-9')).toBe('Player set HP to 12/17.');
  });
});

describe('heroArgs', () => {
  it('passes the hero id only with two heroes, so a one-hero call keeps exactly its arguments', () => {
    expect(heroArgs({ party: [sampleCharacter()] }, 'char-1')).toEqual([]);
    expect(heroArgs({ party: sampleParty() }, 'char-2')).toEqual(['char-2']);
    expect(heroArgs({ party: sampleParty() }, undefined)).toEqual([]);
  });
});

describe('away, back and join notices', () => {
  const xpCampaign = samplePartyCampaign({ settings: { ...sampleSettings(), milestoneLeveling: false } });

  it('tells the DM to keep an away hero off-screen', () => {
    expect(awayNotice('Linnet Corbie')).toBe(
      "Linnet Corbie is away: keep Linnet Corbie off-screen (out of scenes, rolls, rests and fights) until Linnet Corbie's player is back.",
    );
  });

  it('in an XP campaign, adds the level-up that waited when the hero has the XP (2,700 XP for level 4)', () => {
    const back = 'Linnet Corbie is back: bring Linnet Corbie back into the story at a fitting moment.';
    expect(backNotice(sampleSecondHero(), xpCampaign, sampleCharacter())).toBe(back);
    expect(backNotice(sampleSecondHero({ xp: 2700 }), xpCampaign, sampleCharacter())).toBe(`${back} Linnet Corbie has enough XP to level up.`);
  });

  it('in a milestone campaign, adds the level-up that waited when the other hero is a higher level now', () => {
    const mira4 = sampleCharacter({ classes: [{ ...sampleCharacter().classes[0], level: 4 }] });
    expect(backNotice(sampleSecondHero(), samplePartyCampaign(), mira4)).toBe(
      'Linnet Corbie is back: bring Linnet Corbie back into the story at a fitting moment. Linnet Corbie is level 3 and Mira Voss is level 4: if Mira Voss leveled up while Linnet Corbie was away, Linnet Corbie levels up now too.',
    );
    // The same levels (or no other hero): no level-up line.
    expect(backNotice(sampleSecondHero(), samplePartyCampaign(), sampleCharacter())).toBe(
      'Linnet Corbie is back: bring Linnet Corbie back into the story at a fitting moment.',
    );
    expect(backNotice(sampleSecondHero(), samplePartyCampaign())).toBe('Linnet Corbie is back: bring Linnet Corbie back into the story at a fitting moment.');
  });

  it('tells the DM a second player now plays the new hero', () => {
    expect(joinNotice('Linnet Corbie', 3)).toBe(
      'Linnet Corbie joins the party at level 3: a second player now plays Linnet Corbie at this device. Bring Linnet Corbie into the story early in this session.',
    );
    expect(joinNotice('Linnet Corbie', 3, false)).toBe(joinNotice('Linnet Corbie', 3));
  });

  it('N1: in a shared campaign the second player plays from a second device', () => {
    expect(joinNotice('Rook', 1, true)).toBe(
      'Rook joins the party at level 1: a second player now plays Rook from a second device. Bring Rook into the story early in this session.',
    );
  });
});
