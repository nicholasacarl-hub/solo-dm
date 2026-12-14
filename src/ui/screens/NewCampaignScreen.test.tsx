import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { sampleCampaign } from '@/test/fixtures';
import { autoCleanup, renderRoute } from '@/ui/shell/testUtils';
import { NewCampaignScreen, newCampaignDraft, toCampaignInput, validatePremiseStep } from './NewCampaignScreen';

vi.mock('@/storage', () => ({
  createCampaign: vi.fn(),
  requestPersistentStorage: vi.fn(),
  useLibrarySources: () => [],
}));

const { createCampaign, requestPersistentStorage } = await import('@/storage');

autoCleanup();

function renderWizard() {
  return renderRoute(<NewCampaignScreen />, { path: '/new' });
}

const nextButton = () => screen.getByRole('button', { name: /^Next/ });
const stepHeading = (name: string) => screen.getByRole('heading', { level: 2, name });

describe('NewCampaignScreen', () => {
  beforeEach(() => {
    vi.mocked(createCampaign).mockReset();
    vi.mocked(requestPersistentStorage).mockReset().mockResolvedValue(false);
  });

  it('requires a campaign name before moving on', async () => {
    const user = userEvent.setup();
    renderWizard();

    await user.click(nextButton());

    expect(screen.getByText('Give your campaign a name.')).toBeInTheDocument();
    expect(stepHeading('Premise & tone')).toBeInTheDocument();
    const name = screen.getByLabelText('Campaign name');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveFocus();

    await user.type(name, 'The Salt Choir');
    expect(screen.queryByText('Give your campaign a name.')).not.toBeInTheDocument();
  });

  it('asks for a description when the tone is custom', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'Odd Tidings');
    await user.click(screen.getByRole('radio', { name: /Custom/ }));
    await user.click(nextButton());

    expect(screen.getByText('Pick a tone, or describe your own.')).toBeInTheDocument();
    expect(stepHeading('Premise & tone')).toBeInTheDocument();
  });

  it('walks through all three steps and creates the campaign', async () => {
    vi.mocked(createCampaign).mockResolvedValue(
      sampleCampaign({ id: 'camp-new', name: 'The Salt Choir', status: 'setup', characterId: null }),
    );
    const user = userEvent.setup();
    renderWizard();

    await user.type(screen.getByLabelText('Campaign name'), '  The Salt Choir ');
    await user.type(screen.getByLabelText('Premise'), 'Drowned bells ring at low tide.');
    await user.click(screen.getByRole('radio', { name: /Cosmic horror/ }));
    await user.click(screen.getByRole('radio', { name: '🔔' }));
    await user.click(nextButton());

    expect(stepHeading('Table rules')).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: /Strict/ }));
    await user.click(screen.getByRole('radio', { name: /Physical dice/ }));
    await user.click(screen.getByRole('radio', { name: /Experience points/ }));
    await user.click(nextButton());

    expect(stepHeading('Safety')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add Torture to Lines' }));
    await user.type(screen.getByLabelText('Veils'), 'Drowning{Enter}');
    expect(screen.getByText('1 line, 1 veil')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(createCampaign).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCampaign).mock.calls[0][0]).toEqual({
      name: 'The Salt Choir',
      premise: 'Drowned bells ring at low tide.',
      coverEmoji: '🔔',
      coverColor: '#e8a33d',
      settings: expect.objectContaining({
        tone: 'Cosmic horror: creeping dread and truths best left unknown.',
        rulesFidelity: 'strict',
        homebrewFreedom: 'moderate',
        difficulty: 'standard',
        narrationLength: 'standard',
        playerRollMode: 'physical',
        milestoneLeveling: false,
        showDmRolls: false,
        enabledSources: ['srd-5.2.1'],
        lines: ['Torture'],
        veils: ['Drowning'],
        // New campaigns offer transformations, play battle maps when they help, and their pictures get an art
        // style that suits the tone.
        transformations: 'offered',
        battleMaps: 'auto',
        artStyle: 'eerie atmospheric illustration, sickly muted colors, deep shadows, fog',
      }),
    });
    expect(await screen.findByTestId('location')).toHaveTextContent('/campaign/camp-new/character');
    // The new save is the only copy: ask the browser not to evict it (a refusal changes nothing).
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
  });

  it('lets the player choose how transformations work and the look of the pictures', async () => {
    vi.mocked(createCampaign).mockResolvedValue(sampleCampaign({ id: 'camp-new', status: 'setup', characterId: null }));
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'Bloodmoon');
    await user.click(screen.getByRole('radio', { name: /Grim & gritty/ }));
    const artStyle = screen.getByLabelText('Art style');
    expect(artStyle).toHaveValue('');
    expect(artStyle).toHaveAttribute('placeholder', expect.stringMatching(/^dark gritty fantasy painting/));
    await user.click(screen.getByRole('button', { name: /^Ink & wash/ }));
    expect(artStyle).toHaveValue('ink and wash illustration, loose linework, limited palette with one accent color');
    await user.click(nextButton());

    expect(screen.getByRole('radio', { name: /Offered — you always choose/ })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: /Consequences can stick/ }));
    await user.click(nextButton());
    expect(screen.getByText('Consequences can stick')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(createCampaign).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCampaign).mock.calls[0][0].settings).toMatchObject({
      transformations: 'consequences',
      artStyle: 'ink and wash illustration, loose linework, limited palette with one accent color',
    });
  });

  it('lets the player choose when fights use a battle map, and shows it in the summary', async () => {
    vi.mocked(createCampaign).mockResolvedValue(sampleCampaign({ id: 'camp-new', status: 'setup', characterId: null }));
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'Siege of Thornwall');
    await user.click(nextButton());

    const group = screen.getByRole('group', { name: 'Battle maps' });
    expect(within(group).getByRole('radio', { name: /When it helps/ })).toBeChecked();
    await user.click(within(group).getByRole('radio', { name: /Every fight/ }));
    await user.click(nextButton());
    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('Battle maps')).toBeInTheDocument();
    expect(within(summary).getByText('Every fight')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(createCampaign).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCampaign).mock.calls[0][0].settings.battleMaps).toBe('always');
  });

  it('asks "One hero or two?" and creates a campaign for two heroes, the summary saying so', async () => {
    vi.mocked(createCampaign).mockResolvedValue(sampleCampaign({ id: 'camp-new', status: 'setup', characterId: null, party: [] }));
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'Two Lanterns');
    const heroes = screen.getByRole('group', { name: 'One hero or two?' });
    expect(heroes).toHaveTextContent('Two players take turns at this device, each playing a hero of their own.');
    expect(within(heroes).getByRole('radio', { name: 'One hero' })).toBeChecked();
    await user.click(within(heroes).getByRole('radio', { name: 'Two heroes' }));
    await user.click(nextButton());
    await user.click(nextButton());

    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('Heroes')).toBeInTheDocument();
    expect(within(summary).getByText('Two, taking turns at this device')).toBeInTheDocument();
    expect(within(summary).getByText('Off with two heroes (for now)')).toBeInTheDocument();
    expect(within(summary).getByText('Next you’ll create the first hero, then the second.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(createCampaign).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCampaign).mock.calls[0][0]).toMatchObject({ name: 'Two Lanterns', twoHeroes: true });
    expect(await screen.findByTestId('location')).toHaveTextContent('/campaign/camp-new/character');
  });

  it('points two devices to Share: the two-hero hint says how (C11)', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'Two Lanterns');
    expect(screen.getByRole('group', { name: 'One hero or two?' })).toHaveTextContent(
      'Two players take turns at this device, each playing a hero of their own. Playing on two devices instead? Pick One ' +
        'hero, then Share the campaign from its card: the second player builds a hero on their own device.',
    );
  });

  it('creates a campaign for one hero by default: no twoHeroes key, and the summary says one', async () => {
    vi.mocked(createCampaign).mockResolvedValue(sampleCampaign({ id: 'camp-new', status: 'setup', characterId: null }));
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'One Lantern');
    await user.click(nextButton());
    await user.click(nextButton());

    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('One')).toBeInTheDocument();
    expect(within(summary).getByText('When it helps')).toBeInTheDocument();
    expect(within(summary).getByText('Next you’ll create your character.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(createCampaign).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCampaign).mock.calls[0][0]).not.toHaveProperty('twoHeroes');
  });

  it('lets the player go back without losing choices', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'Red Salt Road');
    await user.click(nextButton());
    await user.click(screen.getByRole('radio', { name: /Brutal/ }));
    await user.click(screen.getByRole('button', { name: 'Back' }));

    expect(screen.getByLabelText('Campaign name')).toHaveValue('Red Salt Road');
    await user.click(nextButton());
    expect(screen.getByRole('radio', { name: /Brutal/ })).toBeChecked();
  });

  it('fills the first step from an original premise with "Surprise me"', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByRole('button', { name: 'Surprise me' }));

    expect(screen.getByLabelText('Campaign name')).not.toHaveValue('');
    expect(screen.getByLabelText('Premise')).not.toHaveValue('');
  });

  it('keeps the creation error visible and stays on the wizard', async () => {
    vi.mocked(createCampaign).mockRejectedValue(new Error('Disk full'));
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByLabelText('Campaign name'), 'Cinderwake');
    await user.click(nextButton());
    await user.click(nextButton());
    await user.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(createCampaign).toHaveBeenCalled());
    expect(stepHeading('Safety')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create campaign' })).toBeEnabled();
    expect(requestPersistentStorage).not.toHaveBeenCalled();
  });
});

describe('wizard helpers', () => {
  it('validates the premise step', () => {
    const draft = newCampaignDraft();
    expect(validatePremiseStep(draft)).toEqual({ name: 'Give your campaign a name.' });
    expect(validatePremiseStep({ ...draft, name: 'X', settings: { ...draft.settings, tone: ' ' } })).toEqual({
      tone: 'Pick a tone, or describe your own.',
    });
  });

  it('trims text and drops empty notes when building the input', () => {
    const draft = newCampaignDraft();
    const input = toCampaignInput({
      ...draft,
      name: '  Name ',
      premise: ' Pitch ',
      settings: { ...draft.settings, setting: ' Coast ', playerNotes: '   ' },
    });
    expect(input.name).toBe('Name');
    expect(input.premise).toBe('Pitch');
    expect(input.settings.setting).toBe('Coast');
    expect(input.settings.playerNotes).toBeUndefined();
  });

  it('starts with transformations offered and fixes the art style at creation', () => {
    const draft = newCampaignDraft();
    expect(draft.settings.transformations).toBe('offered');
    expect(draft.settings.artStyle).toBeUndefined();

    const fairy = toCampaignInput({ ...draft, settings: { ...draft.settings, tone: 'Fairy-tale whimsy: gentle wonder' } });
    expect(fairy.settings.artStyle).toBe('storybook watercolor illustration, soft pastel palette, gentle glowing light');
    const chosen = toCampaignInput({ ...draft, settings: { ...draft.settings, artStyle: '  woodcut print  ' } });
    expect(chosen.settings.artStyle).toBe('woodcut print');
    const { transformations: _t, ...older } = draft.settings;
    expect(toCampaignInput({ ...draft, settings: older }).settings.transformations).toBe('offered');
  });

  it('starts with battle maps "when it helps" and always writes the rule', () => {
    const draft = newCampaignDraft();
    expect(draft.settings.battleMaps).toBe('auto');
    const { battleMaps: _b, ...older } = draft.settings;
    expect(toCampaignInput({ ...draft, settings: older }).settings.battleMaps).toBe('auto');
    expect(toCampaignInput({ ...draft, settings: { ...draft.settings, battleMaps: 'off' } }).settings.battleMaps).toBe('off');
  });
});
