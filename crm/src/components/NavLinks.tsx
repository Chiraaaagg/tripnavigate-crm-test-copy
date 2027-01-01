'use client';

import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BookCheck,
  Briefcase,
  Building2,
  CalendarClock,
  Circle,
  ClipboardCheck,
  ClipboardList,
  FileText,
  FolderSearch,
  House,
  Inbox,
  KeyRound,
  Landmark,
  ListChecks,
  Map as MapIcon,
  Bell,
  Plane,
  ReceiptText,
  ScrollText,
  Settings,
  Stamp,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  currentMenuKey,
  groupCount,
  type MenuCounts,
  type MenuGroupKey,
  type MenuLink,
  menuFromLinks,
  NOTICES_HREF,
  type SectionIcon,
  type SectionKey,
  type SectionLink,
} from '@/app/app/sections';
import { cn, focusRing } from '@/components/ui/cn';
import { Collapsible } from '@/components/ui/collapsible';
import { NavCount } from '@/components/ui/sidebar-nav';
import { useNotices } from '@/views/notices/provider';
import { noticeBadgeCount } from '@/views/notices/rows';

/** One picture per link name (CQ-6: the name is chosen where the link is built, in sections.ts). */
const ICONS: Record<SectionIcon, LucideIcon> = {
  house: House,
  'list-checks': ListChecks,
  inbox: Inbox,
  briefcase: Briefcase,
  'file-text': FileText,
  map: MapIcon,
  'calendar-clock': CalendarClock,
  'clipboard-list': ClipboardList,
  'receipt-text': ReceiptText,
  plane: Plane,
  stamp: Stamp,
  'building-2': Building2,
  'scroll-text': ScrollText,
  'clipboard-check': ClipboardCheck,
  'arrow-down-to-line': ArrowDownToLine,
  'arrow-up-from-line': ArrowUpFromLine,
  landmark: Landmark,
  'folder-search': FolderSearch,
  'book-check': BookCheck,
  bell: Bell,
  settings: Settings,
};

/** The link that marks the current page: the longest matching address (so /app/purchase/suppliers marks "Suppliers" only). */
export function currentHref(hrefs: string[], path: string | null | undefined): string | undefined {
  const matches = (href: string) => (href === '/app' ? path === '/app' : !!path && (path === href || path.startsWith(`${href}/`)));
  return hrefs.filter(matches).sort((x, y) => y.length - x.length)[0];
}

/**
 * The current item's href: currentHref over the hrefs, plus each item's
 * activePrefix. Longest matching address wins, so an exact item beats a
 * shorter prefix.
 */
export function currentNavHref(items: Array<{ href: string; activePrefix?: string }>, path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  const matches = (prefix: string) => (prefix === '/app' ? path === '/app' : path === prefix || path.startsWith(`${prefix}/`));
  let best: { href: string; length: number } | undefined;
  for (const item of items) {
    for (const prefix of item.activePrefix ? [item.href, item.activePrefix] : [item.href]) {
      if (matches(prefix) && (!best || prefix.length > best.length)) best = { href: item.href, length: prefix.length };
    }
  }
  return best?.href;
}

// ---------------------------------------------------------------------------
// Folded groups, remembered on this device (C11, design plan 1.1)
// ---------------------------------------------------------------------------

/** localStorage key. Holds the folded group keys as a JSON list. */
export const FOLD_STORAGE_KEY = 'tn-nav-folded';
const FOLDABLE: readonly MenuGroupKey[] = ['sales', 'desks', 'accounts'];

/** The folded groups in a stored value; anything unreadable counts as "none folded". */
export function parseFoldedGroups(raw: string | null | undefined): MenuGroupKey[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return FOLDABLE.filter((key) => value.includes(key));
  } catch {
    return [];
  }
}

/** The stored list after folding (open = false) or unfolding (open = true) one group. */
export function withGroupFolded(folded: readonly MenuGroupKey[], key: MenuGroupKey, open: boolean): MenuGroupKey[] {
  const rest = folded.filter((k) => k !== key);
  return open ? rest : FOLDABLE.filter((k) => k === key || rest.includes(k));
}

/**
 * Whether a group shows its links. A group the person folded stays folded on
 * every page, except the group holding the current page, which opens on
 * arrival (so the current link is always visible) until the person folds it
 * again on this page (closedHere).
 */
export function isGroupOpen(key: MenuGroupKey, folded: readonly MenuGroupKey[], currentGroup: MenuGroupKey | undefined, closedHere: readonly MenuGroupKey[] = []): boolean {
  if (key === currentGroup) return !closedHere.includes(key);
  return !folded.includes(key);
}

// One store for every menu in the page (sidebar and phone sheet), so a fold shows in both.
// Storage can be blocked (private mode, policy): the choice then lasts until the page is reloaded.
let memoryFolded: string | null = null;
const foldListeners = new Set<() => void>();

function readFoldedRaw(): string {
  try {
    const stored = window.localStorage.getItem(FOLD_STORAGE_KEY);
    if (stored !== null) return stored;
  } catch {
    // Storage blocked: fall back to this page's memory.
  }
  return memoryFolded ?? '[]';
}

function writeFolded(list: MenuGroupKey[]) {
  const raw = JSON.stringify(list);
  memoryFolded = raw;
  try {
    window.localStorage.setItem(FOLD_STORAGE_KEY, raw);
  } catch {
    // Storage blocked: memoryFolded keeps the choice for this page.
  }
  foldListeners.forEach((listener) => listener());
}

function subscribeFolded(listener: () => void) {
  foldListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === FOLD_STORAGE_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    foldListeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The folded groups; on the server and during hydration nothing is folded (every link is in the page HTML). */
function useFoldedGroups(): MenuGroupKey[] {
  const raw = useSyncExternalStore(subscribeFolded, readFoldedRaw, () => '[]');
  return parseFoldedGroups(raw);
}

// ---------------------------------------------------------------------------
// Counts: given at once (preview), streamed in by the layout, or not read this time
// ---------------------------------------------------------------------------

/**
 * What the frame says about the menu counts. Three separate states:
 *   - counts given: a plain MenuCounts (preview), or MenuCountsRead, whose
 *     promise streams in. A count that could not be read is 'unknown' inside
 *     the value: that is "given", never "not read";
 *   - MenuCountsNotRead: this render did not read them (the answer of a Book
 *     now draft save). The menu keeps the numbers it has, but only numbers
 *     read for the same `viewer`;
 *   - undefined: no counts. No badges.
 * `viewer` is a one-way tag of the person, sign-in, roles and branches
 * (menuCountsViewer in app/app/shell-permissions.ts), so kept numbers never
 * pass to another person, role or branch, or to the next sign-in.
 */
export interface MenuCountsRead {
  state: 'read';
  viewer: string;
  counts: PromiseLike<MenuCounts>;
}
export interface MenuCountsNotRead {
  state: 'not_read';
  viewer: string;
}
export type MenuCountsInput = MenuCounts | MenuCountsRead | MenuCountsNotRead | undefined;

/** The newest counts that finished reading, and whose they are. Page memory only, never on the server. */
interface HeldCounts {
  viewer: string;
  counts: MenuCounts;
  order: number;
}

// Plain counts map an address ("/app/...") to a number or 'unknown', so `state` can hold neither word below.
const isRead = (input: MenuCountsInput): input is MenuCountsRead => input?.state === 'read';
const isNotRead = (input: MenuCountsInput): input is MenuCountsNotRead => input?.state === 'not_read';

/** The badges for one input. A read still on its way (or failed as a whole) shows the same viewer's last numbers. */
export function countsToShow(input: MenuCountsInput, held: Pick<HeldCounts, 'viewer' | 'counts'> | null): MenuCounts {
  if (!input) return {};
  if (isRead(input) || isNotRead(input)) return held && held.viewer === input.viewer ? held.counts : {};
  return input;
}

/**
 * One store for every menu in the page (sidebar and phone sheet). `follow`
 * remembers the order the reads were given in, so a slow older read never
 * replaces a newer one; a read that fails as a whole changes nothing.
 */
export function createCountsStore() {
  let held: HeldCounts | null = null;
  let given = 0;
  const followed = new WeakSet<object>();
  const listeners = new Set<() => void>();
  return {
    get: () => held,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    follow: (read: MenuCountsRead) => {
      if (followed.has(read.counts)) return;
      followed.add(read.counts);
      given += 1;
      const order = given;
      read.counts.then(
        (counts) => {
          if (held && held.order > order) return;
          held = { viewer: read.viewer, counts, order };
          listeners.forEach((listener) => listener());
        },
        () => undefined,
      );
    },
  };
}

const countsStore = createCountsStore();

/**
 * The counts to show. A promise never holds the menu back: links render at
 * once without badges, and the badges appear when the reads finish. A promise
 * that fails shows no new badge (each read already turns its own failure into
 * "count not known").
 */
function useMenuCounts(input: MenuCountsInput): MenuCounts {
  const held = useSyncExternalStore(countsStore.subscribe, countsStore.get, () => null);
  useEffect(() => {
    if (isRead(input)) countsStore.follow(input);
  }, [input]);
  return countsToShow(input, held);
}

// ---------------------------------------------------------------------------
// The menu
// ---------------------------------------------------------------------------

const LINK = cn(
  'group/navlink flex min-h-9 w-full items-center gap-2.5 overflow-hidden rounded-control px-2.5 py-1.5 text-left text-base font-medium text-copy no-underline',
  'transition-[color,background-color] duration-(--ui-duration-quick) motion-reduce:transition-none',
  'hover:bg-wash hover:text-ink',
  'aria-[current=page]:bg-brand-tint aria-[current=page]:font-semibold aria-[current=page]:text-brand-deep',
  focusRing,
  'focus-visible:outline-offset-0',
);

function NavLink({ link, current }: { link: MenuLink; current: boolean }) {
  const Icon = ICONS[link.icon] ?? Circle;
  return (
    <li className="relative m-0">
      <Link href={link.href} aria-current={current ? 'page' : undefined} className={LINK} data-section={link.key} data-tour={`nav:${link.key}`}>
        <Icon aria-hidden="true" className={cn('size-4 shrink-0', current ? 'text-brand' : 'text-quiet')} />
        <span className="min-w-0 flex-1">{link.label}</span>
        <NavCount count={link.count} word={link.countWord} />
      </Link>
    </li>
  );
}

function LinkList({ links, current }: { links: MenuLink[]; current: SectionKey | undefined }) {
  return (
    <ul className="m-0 flex w-full min-w-0 list-none flex-col gap-0.5 p-0">
      {links.map((link) => (
        <NavLink key={link.key} link={link} current={link.key === current} />
      ))}
    </ul>
  );
}

/**
 * The staff frame's menu (C1: shadcn Sidebar look, 21st.dev id 1627, MIT;
 * group folds on Radix Collapsible, C11). Groups: top (no heading), Sales,
 * Desks, Accounts; a group with one link has no heading. Group headings are
 * buttons that fold the group; the choice is remembered on this device and
 * a folded group shows its total count on the heading. Settings is pinned
 * below the scrolling list, so it can never be scrolled out of sight.
 * Server-rendered links with every group open, so the menu works without
 * script; the current page carries aria-current="page", a heavier weight and
 * the tint (never colour alone). No fold animation (motion rule).
 *
 * layout="sidebar": the list scrolls inside the column with Settings pinned
 * under it. layout="sheet" (phone Menu sheet): the whole sheet scrolls.
 */
export function NavLinks({
  links,
  counts,
  currentPath,
  layout = 'sidebar',
}: {
  /** sectionsFor(viewer): the person's links, worked out on the server. */
  links: readonly SectionLink[];
  /** Counts per address, the read the layout streams in, or "not read this time". */
  counts?: MenuCountsInput;
  currentPath?: string;
  layout?: 'sidebar' | 'sheet';
}) {
  const pathname = usePathname();
  const path = currentPath ?? pathname;
  // QU5 (contract 4.3): the Notices link shows the bell badge number, from the same store; no server count.
  // No count until the inbox is loaded (and none while notices are switched off or the frame has no bell).
  const notices = useNotices();
  const serverCounts = useMenuCounts(counts);
  const noticeCount = notices?.state.loaded && notices.state.inbox?.enabled ? noticeBadgeCount(notices) : null;
  const menu = menuFromLinks(links, noticeCount === null ? serverCounts : { ...serverCounts, [NOTICES_HREF]: noticeCount });
  const current = currentMenuKey([...menu.groups.flatMap((g) => g.links), ...(menu.settings ? [menu.settings] : [])], path);
  const currentGroup = menu.groups.find((g) => g.label && g.links.some((l) => l.key === current))?.key;
  const folded = useFoldedGroups();
  // Groups the person folded on this page although they hold the current page (forgotten on the next page).
  const [closedHere, setClosedHere] = useState<{ path: string | null | undefined; keys: MenuGroupKey[] }>({ path, keys: [] });
  const closed = closedHere.path === path ? closedHere.keys : [];

  const toggle = (key: MenuGroupKey, open: boolean) => {
    writeFolded(withGroupFolded(folded, key, open));
    if (key === currentGroup) setClosedHere({ path, keys: open ? closed.filter((k) => k !== key) : [...closed, key] });
  };

  const groups = (
    <div className="flex flex-col gap-1 font-sans">
      {menu.groups.map((group) => {
        if (!group.label) {
          return (
            <div key={group.key} className="relative flex w-full min-w-0 flex-col py-1" data-group={group.key}>
              <LinkList links={group.links} current={current} />
            </div>
          );
        }
        const open = isGroupOpen(group.key, folded, currentGroup, closed);
        return (
          <div
            key={group.key}
            role="group"
            aria-label={group.label}
            className="relative flex w-full min-w-0 flex-col py-1"
            data-group={group.key}
            /* Walkthrough (views/walkthrough/targets.ts): the group, and the place of its links while it is folded. */
            data-tour={`nav-group:${group.key}`}
            data-tour-has={group.links.map((l) => `nav:${l.key}`).join(' ')}
          >
            <Collapsible open={open} onOpenChange={(next) => toggle(group.key, next)} trigger={group.label} meta={open ? null : <NavCount count={groupCount(group)} />}>
              <LinkList links={group.links} current={current} />
            </Collapsible>
          </div>
        );
      })}
    </div>
  );

  const settings = menu.settings ? (
    <div role="group" aria-label="Settings" data-group="settings">
      <LinkList links={[menu.settings]} current={current} />
    </div>
  ) : null;

  if (layout === 'sheet') {
    return (
      <nav aria-label="Main" className="flex flex-col gap-1">
        {groups}
        {settings ? <div className="border-t border-line pt-2">{settings}</div> : null}
      </nav>
    );
  }
  return (
    <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col" data-tour="nav">
      <div className="relative min-h-24 flex-1 overflow-y-auto overscroll-contain px-2 pb-2" data-slot="nav-scroll">
        {groups}
        {/* Soft edge: a hint that the list goes on when it is taller than the column. */}
        <div aria-hidden="true" className="pointer-events-none sticky bottom-0 -mb-2 h-3 bg-linear-to-t from-card to-transparent" />
      </div>
      {settings ? (
        <div className="shrink-0 border-t border-line px-2 py-1.5" data-slot="nav-pinned">
          {settings}
        </div>
      ) : null}
    </nav>
  );
}

/**
 * "My access" in the account panel (plan T5: it left the menu; /app/access
 * still opens). Marked as the current page while the person is on it.
 */
export function AccountAccessLink({ currentPath }: { currentPath?: string }) {
  const pathname = usePathname();
  const path = currentPath ?? pathname;
  const isCurrent = path === '/app/access' || !!path?.startsWith('/app/access/');
  return (
    <Link
      href="/app/access"
      aria-current={isCurrent ? 'page' : undefined}
      className={cn(
        'flex min-h-9 w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 font-sans text-base font-medium text-copy no-underline',
        'hover:bg-wash hover:text-ink',
        'aria-[current=page]:bg-brand-tint aria-[current=page]:font-semibold aria-[current=page]:text-brand-deep',
        focusRing,
        'focus-visible:outline-offset-0',
      )}
    >
      <KeyRound aria-hidden="true" className="size-4 shrink-0 text-quiet" />
      My access
    </Link>
  );
}
