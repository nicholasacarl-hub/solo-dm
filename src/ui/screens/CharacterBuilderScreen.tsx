/**
 * Route #/campaign/:id/character — build the campaign's character (2024 rules), or, when it already
 * has one, edit their details (with an explicit "Rebuild from scratch"). With ?seat=2, build a second hero for the
 * second player (two heroes at one device).
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useShallow } from 'zustand/react/shallow';
import { ArrowLeft } from 'lucide-react';
import { useBuilderData } from '@/data';
import { heroIds } from '@/engine/party';
import { useGame } from '@/state/gameStore';
import { addHeroRefusal, heroArgs } from '@/state/heroes';
import type { Character } from '@/types';
import { CharacterBuilder } from '@/ui/builder/CharacterBuilder';
import { EditCharacterDetails } from '@/ui/builder/EditCharacterDetails';
import { useSpellOptions } from '@/ui/builder/useSpellOptions';
import { EmptyState, Spinner } from '@/ui/components/ui';
import { classSummary } from '@/ui/sheet/SheetHeader';
import { Page, PageHeader, useDocumentTitle } from '@/ui/shell/Page';

function Loading({ label }: { label: string }) {
  return (
    <div className="flex flex-1 items-center justify-center gap-3 px-4 py-24 text-sm text-muted">
      <Spinner label={label} />
      <span aria-hidden>{label}</span>
    </div>
  );
}

function Problem({ title, back, children }: { title: string; back?: { to: string; label: string }; children: string }) {
  return (
    <Page width="narrow">
      <EmptyState
        title={title}
        action={
          <Link to={back?.to ?? '/'} className="text-sm font-medium text-accent underline-offset-2 hover:underline">
            {back?.label ?? 'Back to your campaigns'}
          </Link>
        }
      >
        {children}
      </EmptyState>
    </Page>
  );
}

export function CharacterBuilderScreen() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const rebuilding = search.get('rebuild') === '1';
  // Two heroes: the second player's hero.
  const seat2 = search.get('seat') === '2';
  const { campaignId, campaign, character, loading, loadError } = useGame(
    useShallow((s) => ({ campaignId: s.campaignId, campaign: s.campaign, character: s.character, loading: s.loading, loadError: s.loadError })),
  );
  // Why a second hero can't be added now (null: it can).
  const refusal = useGame((s) => addHeroRefusal(s));
  // Set while the second hero is saved: the refusal it brings ("already has two heroes") must not replace the builder.
  const [adding, setAdding] = useState(false);
  const builder = useBuilderData();
  // This campaign's homebrew and shared homebrew, never another campaign's.
  const spells = useSpellOptions(id ?? null);
  // A campaign made for two heroes, before its first hero.
  const firstOfTwo = !character && campaign?.party !== undefined;
  useDocumentTitle(
    seat2
      ? 'Create the second hero'
      : character && !rebuilding
        ? `Edit ${character.name}`
        : firstOfTwo
          ? 'Create the first hero'
          : 'Create your hero',
  );

  useEffect(() => {
    if (id && campaignId !== id) {
      useGame
        .getState()
        .loadCampaign(id)
        .catch(() => undefined); // loadError carries the message
    }
  }, [id, campaignId]);

  if (!id) return <Problem title="No campaign selected">Pick a campaign from your save slots first.</Problem>;
  if (loading || campaignId !== id) return <Loading label="Opening the campaign…" />;
  if (loadError) return <Problem title="We couldn't open this campaign">{loadError}</Problem>;
  if (!campaign) return <Problem title="Campaign not found">This campaign may have been deleted or moved to another browser.</Problem>;

  const back = (
    <Link to={character ? `/play/${id}` : '/'} className="inline-flex items-center gap-1 text-sm text-muted hover:text-text">
      <ArrowLeft className="size-4" aria-hidden /> {character ? 'Back to the table' : 'Campaigns'}
    </Link>
  );

  if (seat2 && refusal && !adding) {
    return (
      <Problem title="You can't add a hero right now" back={character ? { to: `/play/${id}`, label: 'Back to the table' } : undefined}>
        {refusal}
      </Problem>
    );
  }

  if (character && !rebuilding && !seat2) {
    return (
      <Page width="narrow">
        <PageHeader eyebrow={back} title={`Edit ${character.name}`} description={`${campaign.name} · ${classSummary(character)}`} />
        <EditCharacterDetails
          character={character}
          campaignId={id}
          onSaved={() => navigate(`/play/${id}`)}
          onRebuild={() => setSearch({ rebuild: '1' })}
        />
      </Page>
    );
  }

  if (builder.loading) return <Loading label="Unrolling a fresh character sheet…" />;
  if (builder.error || !builder.data) {
    return <Problem title="The character builder couldn't load">{builder.error ?? 'The rules data is missing.'}</Problem>;
  }

  if (seat2) {
    const saveSecond = async (built: Character) => {
      setAdding(true);
      try {
        await useGame.getState().addHero(built);
        navigate(`/play/${id}`);
      } catch (err) {
        setAdding(false);
        throw err;
      }
    };
    return (
      <Page>
        <PageHeader
          eyebrow={back}
          title="Create the second hero"
          description={`For ${campaign.name}. The second player builds a hero of their own: you take turns at this device.`}
        />
        <CharacterBuilder key={`${id}:2`} campaign={campaign} data={builder.data} spells={spells} draftFor={`${id}:2`} onSave={saveSecond} />
      </Page>
    );
  }

  const save = async (built: Character) => {
    const { setCharacter, updateCampaign, queueDmNotice } = useGame.getState();
    await setCharacter(built);
    await updateCampaign({ status: 'active' });
    if (character && campaign.activeSessionId) {
      queueDmNotice(
        `Player rebuilt their character from scratch: ${built.name}, ${built.species} ${classSummary(built)} (level 1). Treat the new sheet as canon: get_character_sheet has it.`,
        ...heroArgs(useGame.getState(), built.id),
      );
    }
    // A campaign made for two heroes: the second player builds next.
    navigate(firstOfTwo ? `/campaign/${id}/character?seat=2` : `/play/${id}`);
  };

  return (
    <Page>
      <PageHeader
        eyebrow={back}
        title={rebuilding ? 'Rebuild your hero' : firstOfTwo ? 'Create the first hero' : 'Create your hero'}
        description={`For ${campaign.name}. Fifth-edition 2024 rules (SRD 5.2.1) — every choice can be left to the DM.`}
      />
      <CharacterBuilder
        campaign={campaign}
        data={builder.data}
        spells={spells}
        characterId={character?.id}
        // A rebuild of the second hero keeps that hero's own draft.
        draftFor={character && heroIds(campaign).indexOf(character.id) > 0 ? `${id}:2` : undefined}
        onSave={save}
      />
    </Page>
  );
}
