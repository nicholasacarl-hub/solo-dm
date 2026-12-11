/**
 * The Speed tile and the sheet's other speeds on the real engine (SPEC-v2 §1.3): the class features' bonuses are worked
 * out when the Speed is read (speedDetails), never stored; "base" and the danger border only for what lowers the Speed
 * below that, and the explanation on the tile's title (the button's description for a screen reader), for every hero
 * (Exhaustion, heavy armor below its Strength, Speed 0). With nothing to explain the tile reads exactly as before. The
 * AC and Speed tiles with an explanation also toggle one line under the tiles that says it, which touch reaches (a
 * title doesn't).
 */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { sampleCharacter } from '@/test/fixtures';
import type { Character, ClassLevel } from '@/types';
import { autoCleanup } from '@/ui/shell/testUtils';
import { ProficienciesList } from './AbilitiesPanel';
import { VitalsPanel } from './VitalsPanel';

autoCleanup();

const noop = () => undefined;
/** The Speed tile as the sheet renders it. */
function speedTile(c: Character): HTMLElement {
  render(<VitalsPanel character={c} editable={false} onEdit={noop} onRoll={noop} />);
  return screen.getByText('Speed').parentElement!;
}
const unarmored = (cl: ClassLevel, extra: Partial<Character> = {}) => sampleCharacter({ classes: [cl], spellcasting: undefined, inventory: [], ...extra });
const MONK_6: ClassLevel = { classId: 'srd:class:monk', name: 'Monk', level: 6, hitDie: 8, casterType: 'none' };
const RANGER_6: ClassLevel = { classId: 'srd:class:ranger', name: 'Ranger', level: 6, hitDie: 10, casterType: 'half', spellcastingAbility: 'wis' };
const FIGHTER_5: ClassLevel = { classId: 'srd:class:fighter', name: 'Fighter', level: 5, hitDie: 10, casterType: 'none' };
/** The plain tile, with nothing to explain (Mira Voss's 30 ft, a DM's 25): no title, no button. */
const tileHtml = (value: number, sub: string, border = 'border-border') =>
  `<div class="flex min-w-0 flex-col items-center rounded-xl border bg-surface-2 px-1.5 py-1.5 text-center ${border}"><span class="flex items-center gap-1 text-[10px] font-semibold tracking-wider text-muted uppercase"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-footprints size-3" aria-hidden="true"><path d="M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z"></path><path d="M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z"></path><path d="M16 17h4"></path><path d="M4 13h4"></path></svg>Speed</span><span class="text-lg leading-tight font-semibold tabular-nums">${value}</span><span class="truncate text-[11px] text-faint">${sub}</span></div>`;

describe('the Speed tile (srd:rule:monk-unarmored-movement; the Monk Features table\'s "+15 ft." at Monk 6)', () => {
  it('shows a Monk 6\'s 45 ft, explained on its title and for a screen reader, with no "base" and no danger border', () => {
    // "Your speed increases by 10 feet while you aren't wearing armor or wielding a Shield."
    const tile = speedTile(unarmored(MONK_6));
    expect(tile.textContent).toBe('Speed45ft.');
    expect(tile).toHaveAttribute('title', 'Unarmored Movement: +15 ft');
    // Read once: the title is the button's description, not repeated in its name.
    expect(tile).toHaveAccessibleName(/^Speed\s*45\s*ft\.$/);
    expect(tile).toHaveAccessibleDescription('Unarmored Movement: +15 ft');
    expect(tile.className).toContain('border-border');
  });

  it('shows "35 / base 45" with the danger border at Exhaustion 2: the penalty comes off the raised Speed (srd:condition:exhaustion)', () => {
    // "Your Speed is reduced by a number of feet equal to 5 times your Exhaustion level."
    const tile = speedTile(unarmored(MONK_6, { exhaustion: 2 }));
    expect(tile.textContent).toBe('Speed35base 45');
    expect(tile).toHaveAttribute('title', 'Unarmored Movement: +15 ft; Exhaustion 2: −10 ft');
    expect(tile.className).toContain('border-danger/50');
  });

  it('names the bonus a Shield suspends, the Speed and tile otherwise plain', () => {
    const tile = speedTile(unarmored(MONK_6, { inventory: [{ id: 'shield', name: 'Shield', quantity: 1, category: 'shield', equipped: true }] }));
    expect(tile.textContent).toBe('Speed30ft.');
    expect(tile).toHaveAttribute('title', 'Unarmored Movement: no +15 ft in armor or with a Shield');
    expect(tile.className).toContain('border-border');
  });

  it('is exactly as before for a hero with nothing to explain: no Speed feature, no penalty', () => {
    expect(speedTile(sampleCharacter()).outerHTML).toBe(tileHtml(30, 'ft.'));
    cleanup();
    // A Speed the DM set by a ruling: nothing the app can explain.
    expect(speedTile(sampleCharacter({ speed: 25 })).outerHTML).toBe(tileHtml(25, 'ft.'));
  });
});

describe('the AC and Speed explanations: one line under the tiles, which touch reaches (no title does)', () => {
  const vitals = (c: Character) => <VitalsPanel character={c} editable={false} onEdit={noop} onRoll={noop} />;
  /** The line a toggle tile shows and hides: the element its aria-controls names. */
  const lineOf = (tile: HTMLElement) => document.getElementById(tile.getAttribute('aria-controls') ?? '')!;
  const acTile = () => screen.getByRole('button', { name: /^AC/ });
  const mail = { id: 'mail', name: 'Chain Mail', category: 'armor' as const, quantity: 1, equipped: true };

  it('makes the AC tile a toggle: a press shows "AC <n>: <formula>" under the tiles, a second press hides it', async () => {
    const user = userEvent.setup();
    render(vitals(sampleCharacter()));
    const ac = acTile();
    const line = lineOf(ac);
    expect(ac).toHaveAttribute('aria-expanded', 'false');
    expect(line).not.toBeVisible();
    await user.click(ac);
    expect(ac).toHaveAttribute('aria-expanded', 'true');
    expect(line).toBeVisible();
    expect(line.textContent).toBe('AC 12: 10 + DEX');
    await user.click(ac);
    expect(ac).toHaveAttribute('aria-expanded', 'false');
    expect(line).not.toBeVisible();
  });

  it('keeps the AC title for a pointer, which a screen reader reads once, unopened, as the description', () => {
    render(vitals(sampleCharacter()));
    const ac = acTile();
    expect(ac).toHaveAttribute('title', '10 + DEX');
    expect(ac.querySelector('.sr-only')).toBeNull();
    expect(ac).toHaveAccessibleName(/^AC\s*12$/);
    expect(ac).toHaveAccessibleDescription('10 + DEX');
    expect(ac.className).toContain('border-border');
  });

  it('does the same for a Speed lowered by armor: "Speed <n> ft: <why>" (srd:rule:ranger-roving, srd:rule:armor)', async () => {
    // Roving: "Your Speed increases by 10 feet while you aren't wearing Heavy armor." The Armor table's Strength
    // column: "that armor reduces the wearer's speed by 10 feet unless the wearer has a Strength score equal to or
    // higher than the listed score" (Chain Mail lists 13; this Ranger has 8).
    const user = userEvent.setup();
    render(vitals(unarmored(RANGER_6, { inventory: [mail] })));
    const speed = screen.getByRole('button', { name: /^Speed/ });
    const why = 'Roving: no +10 ft in Heavy armor; Chain Mail needs Strength 13: −10 ft';
    expect(speed.textContent).toBe('Speed20base 30');
    expect(speed).toHaveAttribute('title', why);
    expect(speed.className).toContain('border-danger/50');
    expect(speed).toHaveAttribute('aria-expanded', 'false');
    expect(lineOf(speed)).not.toBeVisible();
    await user.click(speed);
    expect(speed).toHaveAttribute('aria-expanded', 'true');
    expect(lineOf(speed)).toBeVisible();
    expect(lineOf(speed).textContent).toBe(`Speed 20 ft: ${why}`);
    await user.click(speed);
    expect(speed).toHaveAttribute('aria-expanded', 'false');
    expect(lineOf(speed)).not.toBeVisible();
  });

  it('explains a Speed Exhaustion lowers on a hero without a Speed feature (srd:condition:exhaustion)', async () => {
    // "Your Speed is reduced by a number of feet equal to 5 times your Exhaustion level."
    const user = userEvent.setup();
    render(vitals(sampleCharacter({ exhaustion: 1 })));
    const speed = screen.getByRole('button', { name: /^Speed/ });
    expect(speed.textContent).toBe('Speed25base 30');
    expect(speed).toHaveAttribute('title', 'Exhaustion 1: −5 ft');
    expect(speed).toHaveAccessibleDescription('Exhaustion 1: −5 ft');
    expect(speed.className).toContain('border-danger/50');
    expect(speed).toHaveAttribute('aria-expanded', 'false');
    await user.click(speed);
    expect(lineOf(speed)).toBeVisible();
    expect(lineOf(speed).textContent).toBe('Speed 25 ft: Exhaustion 1: −5 ft');
  });

  it('explains heavy armor below its Strength on a Fighter, and Exhaustion after it (srd:rule:armor; srd:item:chain-mail)', () => {
    // Chain Mail lists Strength 13; this Fighter has 8.
    render(vitals(unarmored(FIGHTER_5, { inventory: [mail] })));
    let speed = screen.getByRole('button', { name: /^Speed/ });
    expect(speed.textContent).toBe('Speed20base 30');
    expect(speed).toHaveAttribute('title', 'Chain Mail needs Strength 13: −10 ft');
    expect(speed.className).toContain('border-danger/50');
    cleanup();
    render(vitals(unarmored(FIGHTER_5, { inventory: [mail], exhaustion: 1 })));
    speed = screen.getByRole('button', { name: /^Speed/ });
    expect(speed.textContent).toBe('Speed15base 30');
    expect(speed).toHaveAttribute('title', 'Chain Mail needs Strength 13: −10 ft; Exhaustion 1: −5 ft');
  });

  it('explains a Speed of 0 by the condition (srd:condition:grappled)', async () => {
    // "Your Speed is 0 and can't increase."
    const user = userEvent.setup();
    render(vitals(sampleCharacter({ conditions: [{ id: 'grappled' }] })));
    const speed = screen.getByRole('button', { name: /^Speed/ });
    expect(speed.textContent).toBe('Speed0base 30');
    expect(speed).toHaveAttribute('title', 'Grappled: Speed 0');
    await user.click(speed);
    expect(lineOf(speed).textContent).toBe('Speed 0 ft: Grappled: Speed 0');
  });

  it("switches the one line to the other tile's explanation at that tile's press", async () => {
    const user = userEvent.setup();
    render(vitals(unarmored(MONK_6, { armorClass: 13, acFormula: 'Unarmored Defense: 10 + DEX 2 + WIS 1' })));
    const ac = acTile();
    const speed = screen.getByRole('button', { name: /^Speed/ });
    const line = lineOf(ac);
    expect(lineOf(speed)).toBe(line);
    await user.click(ac);
    expect(line.textContent).toBe('AC 13: Unarmored Defense: 10 + DEX 2 + WIS 1');
    await user.click(speed);
    expect(ac).toHaveAttribute('aria-expanded', 'false');
    expect(speed).toHaveAttribute('aria-expanded', 'true');
    expect(line.textContent).toBe('Speed 45 ft: Unarmored Movement: +15 ft');
    await user.click(ac);
    expect([ac.getAttribute('aria-expanded'), speed.getAttribute('aria-expanded')]).toEqual(['true', 'false']);
    expect(line.textContent).toBe('AC 13: Unarmored Defense: 10 + DEX 2 + WIS 1');
    await user.click(ac);
    expect([ac.getAttribute('aria-expanded'), speed.getAttribute('aria-expanded')]).toEqual(['false', 'false']);
    expect(line).not.toBeVisible();
  });

  it('opens and shuts from the keyboard, as any button does (Enter, then Space)', async () => {
    const user = userEvent.setup();
    render(vitals(sampleCharacter()));
    acTile().focus();
    await user.keyboard('{Enter}');
    expect(acTile()).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard(' ');
    expect(acTile()).toHaveAttribute('aria-expanded', 'false');
  });

  it('says the numbers as they stand while open: the DM changes the AC, the line follows', async () => {
    const user = userEvent.setup();
    const { rerender } = render(vitals(sampleCharacter()));
    await user.click(acTile());
    rerender(vitals(sampleCharacter({ armorClass: 13, acFormula: 'Leather Armor 11 + DEX 2' })));
    expect(acTile()).toHaveAttribute('aria-expanded', 'true');
    expect(lineOf(acTile()).textContent).toBe('AC 13: Leather Armor 11 + DEX 2');
  });

  it('leaves a tile with nothing to explain plain: no AC button without a formula, no Speed button with nothing to explain', () => {
    for (const acFormula of [undefined, '', '   ']) {
      render(vitals(sampleCharacter({ acFormula })));
      expect(screen.queryByRole('button', { name: /^AC/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Speed/ })).toBeNull();
      const tile = screen.getByText('AC').parentElement!;
      expect(tile.tagName).toBe('DIV');
      expect(tile).not.toHaveAttribute('title');
      expect(tile).not.toHaveAttribute('aria-expanded');
      expect(tile.querySelector('.sr-only')).toBeNull();
      cleanup();
    }
  });

  it('shuts the line of a tile that loses its explanation, and keeps it shut when the explanation comes back', async () => {
    const user = userEvent.setup();
    const { rerender } = render(vitals(sampleCharacter()));
    await user.click(acTile());
    const line = lineOf(acTile());
    rerender(vitals(sampleCharacter({ acFormula: undefined })));
    expect(line).not.toBeVisible();
    expect(line.textContent).toBe('');
    rerender(vitals(sampleCharacter()));
    expect(acTile()).toHaveAttribute('aria-expanded', 'false');
    expect(line).not.toBeVisible();
  });
});

describe('the other speeds under "Senses & size"', () => {
  const senses = () => screen.getByText('Senses & size').parentElement!.querySelector('dd')!.textContent;

  it("adds Roving's Climb and Swim Speeds at Ranger 6, equal to the Speed, after the stored ones (srd:rule:ranger-roving)", () => {
    // "You also have a Climb Speed and a Swim Speed equal to your Speed."
    render(<ProficienciesList character={unarmored(RANGER_6, { otherSpeeds: { fly: 60 } })} />);
    expect(senses()).toBe('Darkvision 60 ft., Size Medium, fly 60 ft., climb 40 ft., swim 40 ft.');
  });

  it('lists a hero\'s own speeds as stored, in their order', () => {
    render(<ProficienciesList character={sampleCharacter({ otherSpeeds: { swim: 30, fly: 60 } })} />);
    expect(senses()).toBe('Darkvision 60 ft., Size Medium, swim 30 ft., fly 60 ft.');
  });
});
