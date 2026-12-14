import { useEffect, useId, type ReactNode } from 'react';
import { Swords } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { dm } from '@/dm';
import { awaitingSecondHero } from '@/engine/party';
import { useGame } from '@/state/gameStore';
import { Button, EmptyState } from '@/ui/components/ui';
import { CharacterSheet } from '@/ui/sheet/CharacterSheet';
import { CombatTracker } from './CombatTracker';
import { Composer } from './composer/Composer';
import { DmActivityBar } from './composer/DmActivityBar';
import { isBusyPhase, runDm } from './dmStatus';
import { PlayHeader } from './header/PlayHeader';
import { HeroSwitcher } from './HeroSwitcher';
import { InteractionHost } from './InteractionHost';
import { JournalPanel } from './JournalPanel';
import { NarrativeLog } from './log/NarrativeLog';
import { BattleChip, CombatTabPanel, MapDock, useMappedFight, useMapPlanExpiry } from './map';
import { MobileTabBar } from './MobileTabBar';
import { PanelBoundary } from './PanelBoundary';
import { PartyPanel } from './PartyPanel';
import { usePlayView } from './playView';
import { RulesPanel } from './RulesPanel';
import { SceneCard } from './SceneCard';
import { AddSecondHeroLink, WaitingForSecondHero } from './SecondHero';
import { SharedWaiting } from './share/SharedWaiting';
import { useIsSharedTable } from './share/table';
import { TableStatus } from './share/TableStatus';
import { useHeroEditsOff, usePlayedElsewhere } from './share/useEditsOff';
import { useTableDraft } from './share/useTableDraft';
import { sendOff, useTableStatus } from './share/useTableStatus';
import { useIsDesktop } from './useMediaQuery';

/**
 * The table: header, story (log + composer), scene/journal and character panels, and whatever the
 * DM is waiting on. Expects a loaded campaign with a character (see PlayScreen).
 */
export function PlayTable() {
  const isDesktop = useIsDesktop();
  // A shared campaign keeps the message box in this browser (C7), so a reload keeps the message.
  const campaignId = useGame((s) => s.campaignId);
  useTableDraft(useIsSharedTable() ? campaignId : null);
  useEffect(() => () => usePlayView.getState().reset(), []);
  useMapPlanExpiry();
  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-bg text-text">
      <PlayHeader isDesktop={isDesktop} />
      {isDesktop ? <DesktopTable /> : <MobileTable />}
      <InteractionHost />
    </div>
  );
}

function DesktopTable() {
  const combatActive = useGame((s) => s.combat?.active ?? false);
  return (
    <div className="grid min-h-0 flex-1 grid-cols-[16rem_minmax(0,1fr)_20rem] xl:grid-cols-[18rem_minmax(0,1fr)_24rem] 2xl:grid-cols-[20rem_minmax(0,1fr)_28rem]">
      <aside
        aria-label="Scene and journal"
        className="min-h-0 space-y-3 overflow-y-auto border-r border-border p-3 scroll-thin xl:space-y-4 xl:p-4"
      >
        <PanelBoundary name="scene card">
          <SceneCard />
        </PanelBoundary>
        <PanelBoundary name="party">
          <PartyPanel />
        </PanelBoundary>
        <PanelBoundary name="journal">
          <JournalPanel compact />
        </PanelBoundary>
      </aside>
      <main className="flex min-h-0 min-w-0 flex-col">
        {/* The battle map's dock sits above the story; the composer always stays in view (D59). */}
        <MapDock />
        <StoryColumn />
      </main>
      <aside
        aria-label="Character"
        className="min-h-0 space-y-3 overflow-y-auto border-l border-border p-3 scroll-thin xl:space-y-4 xl:p-4"
      >
        {combatActive && (
          <PanelBoundary name="combat tracker">
            <CombatTracker />
          </PanelBoundary>
        )}
        <SheetPanel />
      </aside>
    </div>
  );
}

function MobileTable() {
  const tab = usePlayView((s) => s.mobileTab);
  const combatActive = useGame((s) => s.combat?.active ?? false);
  const mapped = useMappedFight();
  const panel = (id: string, children: ReactNode) => (
    <section
      id={`play-panel-${id}`}
      role="tabpanel"
      aria-labelledby={`play-tab-${id}`}
      className="h-full overflow-y-auto overscroll-contain px-3 pt-3 pb-6 scroll-thin"
    >
      {children}
    </section>
  );

  return (
    <>
      <div className="min-h-0 flex-1 pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
        {/* The story stays mounted (hidden) so its scroll position and draft survive tab switches. */}
        <section
          id="play-panel-story"
          role="tabpanel"
          aria-labelledby="play-tab-story"
          hidden={tab !== 'story'}
          className="flex h-full flex-col"
        >
          <StoryColumn chip />
        </section>
        {tab === 'sheet' && panel('sheet', <SheetPanel />)}
        {/* A fight on a battle map: the map, its action bar and the tracker (D58). */}
        {tab === 'combat' && mapped && <CombatTabPanel />}
        {tab === 'combat' &&
          !mapped &&
          panel(
            'combat',
            combatActive ? (
              <PanelBoundary name="combat tracker">
                <CombatTracker />
              </PanelBoundary>
            ) : (
              <EmptyState icon={<Swords className="size-8" aria-hidden />} title="No combat right now">
                When a fight breaks out, the initiative order appears here.
              </EmptyState>
            ),
          )}
        {tab === 'journal' &&
          panel(
            'journal',
            <div className="flex flex-col gap-3">
              <PanelBoundary name="scene card">
                <SceneCard />
              </PanelBoundary>
              <PanelBoundary name="party">
                <PartyPanel />
              </PanelBoundary>
              <PanelBoundary name="journal">
                <JournalPanel />
              </PanelBoundary>
            </div>,
          )}
        {tab === 'rules' &&
          panel(
            'rules',
            <PanelBoundary name="rules lookup">
              <RulesPanel />
            </PanelBoundary>,
          )}
      </div>
      <MobileTabBar />
    </>
  );
}

function SheetPanel() {
  const character = useGame((s) => s.character);
  // A shared campaign: why this sheet can't change here now (C6), the other hero's sheet included (C8).
  const lock = useHeroEditsOff(character?.id);
  const elsewhere = usePlayedElsewhere(character?.id);
  if (!character) return null;
  return (
    <PanelBoundary name="character sheet">
      <HeroSwitcher />
      {elsewhere ? (
        <p className="mb-3 text-sm text-muted">{`${elsewhere} is played on the other device: you can read ${elsewhere}'s sheet here.`}</p>
      ) : (
        lock && <p className="mb-3 text-sm text-muted">{lock}</p>
      )}
      <CharacterSheet character={character} variant="full" editable lock={lock} />
    </PanelBoundary>
  );
}

/** The narrative log with the composer (or "start the next session") underneath; on phones, the battle-map chip. */
function StoryColumn({ chip = false }: { chip?: boolean }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <NarrativeLog />
      <div className="mx-auto flex w-full max-w-[42rem] shrink-0 flex-col gap-2 px-3 pt-1 pb-3 sm:px-6 lg:pb-4">
        {chip && <BattleChip />}
        <StoryFooter />
      </div>
    </div>
  );
}

function StoryFooter() {
  const { hasSession, busy, sessionCount, waiting } = useGame(
    useShallow((s) => ({
      hasSession: s.activeSession !== null,
      busy: isBusyPhase(s.dm.phase),
      sessionCount: s.campaign?.sessionCount ?? 0,
      waiting: awaitingSecondHero(s.campaign),
    })),
  );
  // A shared campaign (C4, C11): the status line above, and the second player builds their hero on their own device.
  const shared = useIsSharedTable();
  return (
    <>
      <DmActivityBar />
      {shared && <TableStatus />}
      {!hasSession && !busy ? (
        waiting ? (
          shared ? (
            <SharedWaiting />
          ) : (
            <WaitingForSecondHero />
          )
        ) : (
          <NextSessionCard ended={sessionCount} shared={shared} />
        )
      ) : (
        <Composer />
      )}
    </>
  );
}

function NextSessionCard({ ended, shared }: { ended: number; shared: boolean }) {
  // A shared campaign: the start button waits for the "No session in progress." row (C5).
  const off = sendOff(useTableStatus());
  const offId = useId();
  return (
    <div className="flex flex-col items-center gap-3 rounded-2xl border border-border bg-surface px-4 py-5 text-center shadow-card">
      <p className="text-sm text-muted">
        {ended > 0
          ? `Session ${ended} is over. Take a break, or pick up where you left off.`
          : 'Your first session is ready to begin.'}
      </p>
      <Button
        variant="primary"
        disabled={off !== null}
        title={off ?? undefined}
        aria-describedby={off ? offId : undefined}
        onClick={() => void runDm(() => dm.beginOrResume())}
      >
        {ended > 0 ? `Start session ${ended + 1}` : 'Begin the adventure'}
      </Button>
      {off && (
        <span id={offId} className="sr-only">
          {off}
        </span>
      )}
      {!shared && <AddSecondHeroLink />}
    </div>
  );
}
