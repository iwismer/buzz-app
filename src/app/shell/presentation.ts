import {
  BellIcon,
  BookmarkIcon,
  BrowserIcon,
  ChatsCircleIcon,
  ClockIcon,
  NoteIcon,
  GearIcon,
  LightningIcon,
  RobotIcon,
  SendIcon,
  StorefrontIcon,
  UsersIcon,
  WebhooksLogoIcon,
} from "../../shared/design-system/icons/index";
import type { RegisteredPage } from "../../features/pages/service";

// Shell-owned presentation keeps plugin content independent of navigation chrome.
// Add page identities here; unknown plugins inherit a consistent layout default.
export const shellPresentation = {
  settings: { label: "Settings", icon: GearIcon, tone: "lavender" },
  channels: { label: "Messages", icon: ChatsCircleIcon, tone: "lime" },
} as const;

// Navigation order is host policy, never plugin activation timing. Match full
// contribution keys so an external page's local ID cannot claim a bundled slot.
const bundledOrder = [
  "buzz.channels/channels",
  "buzz.inbox/inbox",
  "buzz.drafts-and-sent/drafts-sent",
  "buzz.scheduled/scheduled",
  "buzz.reminders/reminders",
  "buzz.bestie/bestie",
];
export function orderPages(pages: readonly RegisteredPage[]) {
  const rank = (page: RegisteredPage) => {
    const slot = bundledOrder.indexOf(page.key);
    return slot === -1 ? bundledOrder.length : slot;
  };
  return [...pages].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      pagePresentation(a).label.localeCompare(
        pagePresentation(b).label,
        "en",
      ) ||
      a.key.localeCompare(b.key, "en"),
  );
}

const bundledIcons = new Map<string, typeof BrowserIcon>([
  ["buzz.inbox/inbox", BellIcon],
  ["buzz.drafts-and-sent/drafts-sent", SendIcon],
  ["buzz.scheduled/scheduled", ClockIcon],
  ["buzz.reminders/reminders", BookmarkIcon],
  ["buzz.agents/agents", RobotIcon],
  ["buzz.workflows/workflows", LightningIcon],
  ["buzz.groups/groups", UsersIcon],
  ["buzz.relay-notes/notes", NoteIcon],
  ["buzz.docs/docs", NoteIcon],
  ["buzz.community-marketplace/marketplace", StorefrontIcon],
  ["buzz.webhooks/webhooks", WebhooksLogoIcon],
]);
/** The plugins pinned to the sidebar's Plugins card, in the person's order.
 * Before they ever choose, every built-in plugin that's on is a pin, A–Z,
 * whether or not its page has arrived yet; undefined while it isn't known
 * which plugins are built in. */
export function resolvePluginPins(
  saved: readonly string[] | undefined,
  builtInOn: readonly string[] | undefined,
  pages: readonly RegisteredPage[],
): readonly string[] | undefined {
  if (saved) return saved;
  if (!builtInOn) return undefined;
  return sortPinsByLabel([...new Set(builtInOn)], pages);
}

function pinLabels(pages: readonly RegisteredPage[]) {
  const labels = new Map<string, string>();
  for (const page of pages)
    if (!labels.has(page.pluginId))
      labels.set(page.pluginId, pagePresentation(page).label);
  return labels;
}

const byLabel =
  (labels: ReadonlyMap<string, string>) => (a: string, b: string) =>
    (labels.get(a) ?? "").localeCompare(labels.get(b) ?? "", "en", {
      sensitivity: "base",
    }) || a.localeCompare(b, "en");

/** Pins A–Z by their page's label; pins without a page here (off or not
 * installed) keep their saved order after them. */
export function sortPinsByLabel(
  pins: readonly string[],
  pages: readonly RegisteredPage[],
): readonly string[] {
  const labels = pinLabels(pages);
  const shown = pins.filter((id) => labels.has(id)).sort(byLabel(labels));
  return [...shown, ...pins.filter((id) => !labels.has(id))];
}

/** Adds pins where they fall A–Z: before the first shown pin that sorts after
 * each one, else after the last shown pin; pins without a page go last. Pins
 * people have dragged keep their order; an untouched list stays A–Z. */
export function addPinsByLabel(
  pins: readonly string[],
  ids: readonly string[],
  pages: readonly RegisteredPage[],
): readonly string[] {
  const labels = pinLabels(pages);
  const compare = byLabel(labels);
  const next = [...pins];
  for (const id of ids) {
    if (next.includes(id)) continue;
    // Without a page there is no label to place it by.
    if (!labels.has(id)) {
      next.push(id);
      continue;
    }
    const after = next.findIndex(
      (pin) => labels.has(pin) && compare(pin, id) > 0,
    );
    let end = next.length;
    while (end > 0 && !labels.has(next[end - 1] ?? "")) end -= 1;
    next.splice(after === -1 ? end : after, 0, id);
  }
  return next;
}

/** The card's rows: pinned plugins' pages in pin order, then the open page
 * while it isn't pinned, so the open destination always shows. Without pins,
 * every page. */
export function pinnedPages(
  pages: readonly RegisteredPage[],
  pins: readonly string[] | undefined,
  selected: string,
) {
  const ordered = orderPages(pages);
  if (!pins) return ordered;
  const rank = new Map(pins.map((id, index) => [id, index]));
  const pinned = ordered
    .filter((page) => rank.has(page.pluginId))
    .sort((a, b) => (rank.get(a.pluginId) ?? 0) - (rank.get(b.pluginId) ?? 0));
  const open = ordered.find(
    (page) => page.key === selected && !rank.has(page.pluginId),
  );
  return open ? [...pinned, open] : pinned;
}

/** Every primary app is a row in the Messages sidebar's Plugins card,
 * whatever placement it registered. Messages itself is the sidebar, so it
 * needs no row. */
export function listsInSidebar(page: RegisteredPage) {
  return Boolean(page.primary) && page.key !== "buzz.channels/channels";
}

/** The app whose navigation lists a destination: the shell shows that app's
 * sidebar unless the page supplies its own. Pages listed in
 * the Messages sidebar belong to Messages while it is registered;
 * conversations already select the Messages page. Every other destination,
 * including Settings and unlisted pages, owns itself. */
export function navigationOwner(
  pages: readonly RegisteredPage[],
  selected: string,
) {
  const messages = "buzz.channels/channels";
  const page = pages.find((page) => page.key === selected);
  return page &&
    (page.conversationNavigation || listsInSidebar(page)) &&
    pages.some((page) => page.key === messages)
    ? messages
    : selected;
}

type PagePresentation = Readonly<{
  label: string;
  icon: typeof BrowserIcon;
  tone: string;
  image?: string;
}>;
export function pagePresentation(page: RegisteredPage): PagePresentation {
  if (page.key === "buzz.channels/channels") return shellPresentation.channels;
  const tone = page.layout === "workspace" ? "lime" : "sky";
  const bundledIcon = bundledIcons.get(page.key);
  if (bundledIcon) return { label: page.title, icon: bundledIcon, tone };
  return {
    label: page.title,
    icon: BrowserIcon,
    tone,
    ...(page.icon === undefined ? {} : { image: page.icon }),
  };
}

/** Visibility compatibility for callers of AppShell predating registered sidebar contexts. */
export function legacySidebarAvailable(
  pages: readonly RegisteredPage[],
  selected: string,
) {
  return (
    navigationOwner(pages, selected) === "buzz.channels/channels" ||
    pages.some((page) => page.key === selected && !!page.sidebar)
  );
}
