/**
 * Inventory tab: items (quantity, equip, attune, remove), adding items, and the coin purse.
 * Equipping or removing armor or a shield recomputes AC with the builder's equipment catalog (merged: the SRD plus
 * the player's books, so accepting a book's armor updates AC without a reload). Items from a book carry
 * their numbers (armor, bonuses, attunement) and show the book's text live from the rules index.
 */
import { useEffect, useId, useState, type FormEvent } from 'react';
import { Coins, Minus, Plus, Shield, Sparkles, Trash2 } from 'lucide-react';
import { useBuilderData, useRulesIndex } from '@/data';
import { weaponBonusState } from '@/engine';
import { describeBonuses } from '@/data/options/describe';
import { linkInventoryItem } from '@/data/options/inventory';
import { newId } from '@/lib/id';
import { cn } from '@/lib/cn';
import { isImportedPlaceholder } from '@/lib/importedContent';
import { useGame } from '@/state/gameStore';
import type { Character, CompendiumEntry, Currency, EquipmentOption, InventoryItem, ItemCategory } from '@/types';
import { Markdown } from '@/ui/components/Markdown';
import { Badge, Button, Input, Select } from '@/ui/components/ui';
import { BookBadge } from '@/ui/builder/BookBadges';
import {
  MAX_ATTUNED,
  addItemChange,
  currencyChange,
  itemAttuneChange,
  itemEquipChange,
  itemQuantityChange,
  removeItemChange,
} from './sheetChanges';
import { FromBookLine } from './FromBook';
import { SheetSection } from './SheetParts';
import { lockedProps, useSheetLock } from './sheetLock';
import type { SheetChange } from './useSheetActions';

type Edit = (change: (c: Character) => SheetChange) => void;

/**
 * The builder's equipment catalog (for AC), following the library (D28): null until it loads or if it is
 * unavailable — equipping still works then, and AC falls back to the SRD armor table.
 */
function useEquipmentCatalog(): EquipmentOption[] | null {
  return useBuilderData().data?.equipment ?? null;
}

/** Whether the Attune button shows: an explicit flag (imported items) wins over today's heuristic. */
export function attunable(item: InventoryItem): boolean {
  return item.requiresAttunement ?? Boolean(item.magic || item.category === 'magic-item' || item.attuned);
}

/** "Requires attunement (by a Wizard)": who may attune is shown, never enforced. */
function attunementLine(item: InventoryItem): string | null {
  if (!item.requiresAttunement) return null;
  return `Requires attunement${item.attunementBy ? ` (by ${item.attunementBy})` : ''}`;
}

/**
 * Where a magic weapon's attack and damage +N stands (weaponBonusState): counted on the hero's attack of its weapon
 * (now, or once equipped or attuned; or another one is, which equipping or attuning this one wouldn't change), or the
 * DM's to add (a book's numbers for a weapon the sheet has no attack for), so the player never adds it twice. Null for
 * an item without one, and for a name's +N no sheet attack is for.
 */
function weaponLine(c: Character, item: InventoryItem): string | null {
  const s = weaponBonusState(c, item);
  const own = item.bonuses;
  const rolls = (attack?: number, damage?: number) => describeBonuses({ attack: attack || undefined, damage: damage || undefined }).join(', ');
  if (!s) return own?.attack || own?.damage ? `${rolls(own.attack, own.damage)} — your DM adds it` : null;
  const text = rolls(s.bonus.attack, s.bonus.damage);
  if (s.state === 'no-attack') return `${text} — your DM adds it`;
  const attack = `your ${s.attack.name} attack`;
  if (s.state === 'counted') return `${text} — counted on ${attack}`;
  if (s.state === 'not-wielded') return `${text} — counted on ${attack} once equipped`;
  if (s.state === 'needs-attunement') return `${text} — counted on ${attack} once attuned${item.equipped === false ? ' and equipped' : ''}`;
  return `${text} — ${attack} counts ${s.by.item.name}`;
}

/** The bonuses on the item: those the app applies, and where a magic weapon's attack and damage +N stands. */
function bonusLines(c: Character, item: InventoryItem): string[] {
  const applied = item.bonuses ? describeBonuses({ ...item.bonuses, attack: undefined, damage: undefined }) : [];
  const weapon = weaponLine(c, item);
  return weapon ? [...applied, weapon] : applied;
}

/**
 * The index entry an item's text comes from: its book's (by ref) or an index-only magic item's. The item's own entry
 * comes first: on an SRD or homebrew item, a ref only marks the DM's words as a book's (a book's item has
 * compendiumId === ref.entryId); on a custom item it names the entry those words came from.
 */
function itemEntry(item: InventoryItem, index: ReturnType<typeof useRulesIndex>): CompendiumEntry | undefined {
  if (!index) return undefined;
  const id = item.compendiumId ?? item.ref?.entryId;
  const entry = id ? index.get(id) : undefined;
  if (item.ref && id === item.ref.entryId) return entry;
  return entry?.kind === 'magic-item' ? entry : undefined;
}

const CATEGORY_LABELS: Record<ItemCategory, string> = {
  weapon: 'Weapon',
  armor: 'Armor',
  shield: 'Shield',
  gear: 'Gear',
  tool: 'Tool',
  consumable: 'Consumable',
  treasure: 'Treasure',
  'magic-item': 'Magic item',
  other: 'Other',
};

const EQUIPPABLE: ItemCategory[] = ['weapon', 'armor', 'shield', 'magic-item'];

/**
 * The item's text: what the player or DM wrote, and (book items, index-only magic items) the entry's text, live.
 * Words written over a pulled placeholder show as written, even where a stale `ref.redacted` is still stored.
 */
function ItemDetails({ c, item }: { c: Character; item: InventoryItem }) {
  const index = useRulesIndex();
  const entry = itemEntry(item, index);
  const own = item.description && !isImportedPlaceholder(item.description) ? item.description : '';
  // A book's item (or a custom one in a book's words) whose entry the index doesn't have: say where its text is
  // (switched off, or not on this device). Not for an SRD item whose description merely quotes a book.
  const bookRef = item.ref && !entry && index && (!item.compendiumId || item.compendiumId === item.ref.entryId) ? item.ref : null;
  const lines = [attunementLine(item), ...bonusLines(c, item)].filter((l): l is string => Boolean(l));
  if (!own && !entry && !bookRef && !lines.length) return null;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted">
      {lines.length > 0 && <p>{lines.join(' · ')}</p>}
      {bookRef && <FromBookLine bookRef={bookRef} />}
      {(own || entry) && (
        <details>
          <summary className="cursor-pointer text-faint hover:text-text">Details</summary>
          {own && <p className="mt-1 whitespace-pre-line">{own}</p>}
          {entry && <Markdown className="mt-1 text-sm text-text">{entry.text}</Markdown>}
        </details>
      )}
    </div>
  );
}

function ItemRow({ c, item, editable, onEdit, catalog }: { c: Character; item: InventoryItem; editable: boolean; onEdit: Edit; catalog: EquipmentOption[] | null }) {
  const [confirming, setConfirming] = useState(false);
  const lock = useSheetLock();
  useEffect(() => {
    if (!confirming) return;
    const id = window.setTimeout(() => setConfirming(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirming]);
  // Items with armor numbers or bonuses of their own (a book's magic cloak) can be worn whatever their category, and a
  // weapon with a +N the app reads (a "+1 Longsword" added as Gear) wielded.
  const equippable = EQUIPPABLE.includes(item.category ?? 'gear') || item.equipped || Boolean(item.armor || item.bonuses) || weaponBonusState(c, item) !== null;
  const canAttune = attunable(item);
  const weight = item.weight ? `${+(item.weight * item.quantity).toFixed(2)} lb.` : null;
  return (
    <li className="flex flex-col gap-1 py-2">
      {/* Top-aligned, as the tracker's rows are: "Remove?" is wider than the bin, so the name column narrows and can
          gain a line, and centred buttons would slide out from under the pointer before the second press. */}
      <div className="flex items-start gap-2">
        {/* The padding sets the name's first line level with the buttons beside it. */}
        <div className={cn('min-w-0 flex-1', editable && 'pt-1.5')}>
          {/* Wraps instead of squeezing the name (as the tracker's rows do, E1): a badge that doesn't fit beside the
              name goes under it, and a name too long for the column beside the buttons wraps instead of being cut. */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className={cn('min-w-0 text-sm font-medium [overflow-wrap:anywhere]', item.magic && 'text-arcane')}>{item.name}</span>
            {item.equipped && <Badge tone="accent" className="shrink-0">Equipped</Badge>}
            {item.attuned && <Badge tone="arcane" className="shrink-0">Attuned</Badge>}
          </div>
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-faint">
            {[item.category ? CATEGORY_LABELS[item.category] : null, weight].filter(Boolean).join(' · ')}
            {item.ref && <BookBadge title={item.ref.sourceTitle} />}
          </span>
        </div>
        {editable ? (
          <div className="flex shrink-0 items-center rounded-lg border border-border" role="group" aria-label={`${item.name} quantity`}>
            {/* At 1 the last one goes through Remove and its confirmation, so its details aren't lost by a stray tap. */}
            <button
              type="button"
              aria-label={`One fewer ${item.name}`}
              disabled={item.quantity <= 1}
              title={item.quantity <= 1 ? 'Use Remove to take the last one off your sheet' : undefined}
              onClick={() => onEdit((c) => itemQuantityChange(c, item.id, item.quantity - 1))}
              className="grid size-7 place-items-center text-muted hover:text-text disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-muted"
              {...lockedProps(lock)}
            >
              <Minus className="size-3.5" aria-hidden />
            </button>
            <span className="w-7 text-center text-sm tabular-nums" aria-live="polite">
              {item.quantity}
            </span>
            <button
              type="button"
              aria-label={`One more ${item.name}`}
              onClick={() => onEdit((c) => itemQuantityChange(c, item.id, item.quantity + 1))}
              className="grid size-7 place-items-center text-muted hover:text-text"
              {...lockedProps(lock)}
            >
              <Plus className="size-3.5" aria-hidden />
            </button>
          </div>
        ) : (
          <span className="text-sm text-muted tabular-nums">×{item.quantity}</span>
        )}
        {editable && equippable && (
          <button
            type="button"
            aria-pressed={Boolean(item.equipped)}
            aria-label={item.equipped ? `Unequip ${item.name}` : `Equip ${item.name}`}
            title={item.equipped ? 'Unequip' : 'Equip'}
            onClick={() => onEdit((c) => itemEquipChange(c, item.id, !item.equipped, catalog))}
            className={cn('grid size-8 shrink-0 place-items-center rounded-lg', item.equipped ? 'bg-accent-soft text-accent' : 'text-faint hover:bg-surface-2 hover:text-text')}
            {...lockedProps(lock)}
          >
            <Shield className="size-4" aria-hidden />
          </button>
        )}
        {editable && canAttune && (
          <button
            type="button"
            aria-pressed={Boolean(item.attuned)}
            aria-label={item.attuned ? `End attunement to ${item.name}` : `Attune to ${item.name}`}
            title={item.attuned ? 'End attunement' : 'Attune'}
            onClick={() => onEdit((c) => itemAttuneChange(c, item.id, !item.attuned, catalog))}
            className={cn('grid size-8 shrink-0 place-items-center rounded-lg', item.attuned ? 'bg-arcane-soft text-arcane' : 'text-faint hover:bg-surface-2 hover:text-text')}
            {...lockedProps(lock)}
          >
            <Sparkles className="size-4" aria-hidden />
          </button>
        )}
        {editable && (
          <button
            type="button"
            aria-label={confirming ? `Confirm removing ${item.name}` : `Remove ${item.name}`}
            title={confirming ? 'Click again to remove' : 'Remove'}
            onClick={() => (confirming ? onEdit((c) => removeItemChange(c, item.id, catalog)) : setConfirming(true))}
            className={cn(
              'grid h-8 shrink-0 place-items-center rounded-lg px-2 text-xs font-medium',
              confirming ? 'bg-danger text-danger-ink' : 'text-faint hover:bg-danger-soft hover:text-danger',
            )}
            {...lockedProps(lock)}
          >
            {confirming ? 'Remove?' : <Trash2 className="size-4" aria-hidden />}
          </button>
        )}
      </div>
      <ItemDetails c={c} item={item} />
    </li>
  );
}

/**
 * Add an item. An exact name that matches a catalog option (the SRD's or a book's) or a magic item in the
 * rules index is linked: its numbers (armor, bonuses, attunement) come with it, as is an SRD magic armor
 * named with its armor ("Elven Chain (Chain Shirt)"). Anything else is added as typed, as before.
 */
function AddItemForm({ onEdit, catalog }: { onEdit: Edit; catalog: EquipmentOption[] | null }) {
  const index = useRulesIndex();
  const campaignId = useGame((s) => s.campaignId);
  const [name, setName] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [category, setCategory] = useState<ItemCategory>('gear');
  const nameId = useId();
  const qtyId = useId();
  const catId = useId();
  const lock = useSheetLock();
  const qty = Number(quantity);
  const valid = name.trim() !== '' && Number.isInteger(qty) && qty >= 1;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || lock) return;
    const findEntry = (n: string) => index?.findByName(n, { kind: 'magic-item', campaignId }) ?? index?.findByName(n, { kind: 'item', campaignId });
    const getEntry = index ? (id: string) => index.get(id) : undefined;
    const linked = linkInventoryItem(name.trim(), qty, catalog ?? [], index ? findEntry : undefined, undefined, getEntry);
    const chosen = { category, ...(category === 'magic-item' ? { magic: true } : {}) };
    // A link that knows no category (an index-only item, or the catalog still loading) keeps the player's (B9).
    const item: InventoryItem = linked
      ? { id: newId(), ...linked, ...(linked.category ? {} : chosen) }
      : { id: newId(), name: name.trim(), quantity: qty, ...chosen };
    onEdit((c) => addItemChange(c, item));
    setName('');
    setQuantity('1');
  };
  return (
    <form onSubmit={submit} className="grid grid-cols-[1fr_4rem] gap-2 @md:grid-cols-[1fr_4rem_8rem_auto]">
      <div>
        <label htmlFor={nameId} className="sr-only">
          Item name
        </label>
        <Input id={nameId} value={name} onChange={(e) => setName(e.target.value)} placeholder="Add an item…" className="h-9" {...lockedProps(lock)} />
      </div>
      <div>
        <label htmlFor={qtyId} className="sr-only">
          Quantity
        </label>
        <Input
          id={qtyId}
          type="number"
          inputMode="numeric"
          min={1}
          value={quantity}
          onChange={(e) => setQuantity(e.target.value)}
          className="h-9 tabular-nums"
          {...lockedProps(lock)}
        />
      </div>
      <div>
        <label htmlFor={catId} className="sr-only">
          Category
        </label>
        <Select id={catId} value={category} onChange={(e) => setCategory(e.target.value as ItemCategory)} className="h-9" {...lockedProps(lock)}>
          {(Object.keys(CATEGORY_LABELS) as ItemCategory[]).map((k) => (
            <option key={k} value={k}>
              {CATEGORY_LABELS[k]}
            </option>
          ))}
        </Select>
      </div>
      <Button type="submit" size="sm" disabled={!valid} icon={<Plus className="size-4" aria-hidden />} className="h-9" {...lockedProps(lock)}>
        Add
      </Button>
    </form>
  );
}

const COINS: { key: keyof Currency; label: string; className: string }[] = [
  { key: 'pp', label: 'Platinum', className: 'text-text' },
  { key: 'gp', label: 'Gold', className: 'text-gold' },
  { key: 'ep', label: 'Electrum', className: 'text-muted' },
  { key: 'sp', label: 'Silver', className: 'text-muted' },
  { key: 'cp', label: 'Copper', className: 'text-accent' },
];

function CoinPurse({ character: c, editable, onEdit }: { character: Character; editable: boolean; onEdit: Edit }) {
  const [draft, setDraft] = useState<Record<keyof Currency, string>>(() => toDraft(c.currency));
  const baseId = useId();
  const lock = useSheetLock();
  useEffect(() => setDraft(toDraft(c.currency)), [c.currency]);
  const commit = () => {
    const next = { ...c.currency };
    for (const { key } of COINS) {
      const n = Number(draft[key]);
      next[key] = Number.isInteger(n) && n >= 0 ? n : c.currency[key];
    }
    setDraft(toDraft(next));
    if (COINS.some(({ key }) => next[key] !== c.currency[key])) onEdit((cur) => currencyChange(cur, next));
  };
  return (
    <div className="grid grid-cols-5 gap-1.5">
      {COINS.map(({ key, label, className }) => (
        <div key={key} className="flex flex-col items-center gap-1 rounded-xl border border-border bg-surface-2 px-1 py-1.5">
          <label htmlFor={`${baseId}-${key}`} className={cn('text-[10px] font-semibold tracking-wider uppercase', className)} title={label}>
            {key}
          </label>
          {editable ? (
            <input
              id={`${baseId}-${key}`}
              type="number"
              inputMode="numeric"
              min={0}
              value={draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit();
              }}
              aria-label={`${label} pieces`}
              className="w-full rounded-md bg-transparent text-center text-base font-semibold tabular-nums focus:bg-surface focus:outline-none"
              {...lockedProps(lock)}
            />
          ) : (
            <span className="text-base font-semibold tabular-nums">{c.currency[key]}</span>
          )}
        </div>
      ))}
    </div>
  );
}

function toDraft(currency: Currency): Record<keyof Currency, string> {
  return { pp: String(currency.pp), gp: String(currency.gp), ep: String(currency.ep), sp: String(currency.sp), cp: String(currency.cp) };
}

export function InventoryPanel({ character: c, editable, onEdit }: { character: Character; editable: boolean; onEdit: Edit }) {
  const catalog = useEquipmentCatalog();
  const weight = c.inventory.reduce((sum, i) => sum + (i.weight ?? 0) * i.quantity, 0);
  const attuned = c.inventory.filter((i) => i.attuned).length;
  return (
    <div className="flex flex-col gap-4">
      <SheetSection title="Coins" action={<Coins className="size-4 text-gold" aria-hidden />}>
        <CoinPurse character={c} editable={editable} onEdit={onEdit} />
      </SheetSection>
      <SheetSection
        title="Equipment"
        action={
          <span className="text-xs text-faint tabular-nums">
            {+weight.toFixed(1)} lb. · attuned {attuned}/{MAX_ATTUNED}
          </span>
        }
      >
        {c.inventory.length === 0 ? (
          <p className="text-sm text-muted">Your pack is empty.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60">
            {c.inventory.map((item) => (
              <ItemRow key={item.id} c={c} item={item} editable={editable} onEdit={onEdit} catalog={catalog} />
            ))}
          </ul>
        )}
        {editable && <AddItemForm onEdit={onEdit} catalog={catalog} />}
      </SheetSection>
    </div>
  );
}
