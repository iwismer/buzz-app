import type { LinkedInstalledDetails } from "./LinkedPluginOverview";
import { MobileSettings } from "../features/pairing/MobileApp";
import { builderlabPhone } from "../features/identity/builderlab-account";
import { useInstalledPluginUpdates } from "./InstalledPluginUpdates";
import { PluginRowPreviewGroup } from "../features/marketplace/PluginRowPreview";
import {
  PluginListingIcon,
  pluginRowAction,
  PluginListingRow,
} from "../features/marketplace/PluginListingRow";
import shelfStyles from "./PluginShelf.module.css";
import { PluginDetailHeader } from "./PluginDetailHeader";
import {
  PluginProductDialog,
  PluginSetupDialog,
  pluginSetup,
  type PluginSetup,
} from "../features/marketplace/PluginProductDialog";
import { behindModal } from "../shared/design-system/overlayLayer";
import {
  PublisherCategoryIcon,
  PublisherMarketplace,
  PublisherPluginOverview,
  PluginOverview,
  type PublisherSort,
  sortPublisherListings,
  usePublisherCatalog,
  usePublisherInstallCounts,
} from "./PublisherMarketplace";
import {
  type PublisherMarketplaceListing,
  publisherCatalogEnabled,
  matchesPublisherRelease,
  publisherCatalogName,
  publisherListingLink,
  marketplaceCategory,
  marketplaceSlug,
} from "../features/marketplace/publisher-catalog";
import type { UrlPluginSource } from "../features/navigation/targets";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../shared/design-system/ui/PanelHeader";
import type {
  AdminAccessReader,
  AdminAccessState,
} from "../bundled/admin-access";
import {
  AnimatePresence,
  motion,
  useIsPresent,
  useReducedMotion,
  type HTMLMotionProps,
} from "motion/react";
import { SidebarNavigation } from "../shared/design-system/ui/SidebarNavigation";
import { CommunityAddress } from "./CommunityAddress";
import type { Agents } from "../features/agents/service";
import type {
  DecisionsService,
  RegisteredProvider,
} from "../features/decisions/service";
import { DecisionsSettings } from "./DecisionsSettings";
import type {
  RegisteredSpeechProvider,
  SpeechService,
} from "../features/speech/service";
import { SpeechSettings } from "./SpeechSettings";
import { Header, InlineHeader } from "../shared/design-system/ui/Header";
import { writeClipboardText } from "../shared/clipboard";
import {
  ToastNotice,
  useToastNotification,
} from "../shared/design-system/ui/Toast";
import { Panel } from "../shared/design-system/ui/Panel";
import { NavigationItem } from "../shared/design-system/ui/NavigationItem";
import { NavigationSection } from "../shared/design-system/ui/NavigationSection";
import { Button } from "../shared/design-system/ui/Button";
import {
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuPopup,
  MenuItem,
  MenuIcon,
} from "../shared/design-system/ui/Menu";
import {
  PopoverRoot,
  PopoverTrigger,
  PopoverPopup,
} from "../shared/design-system/ui/Popover";
import { PluginMenu } from "./PluginMenu";
import { Tooltip } from "../shared/design-system/ui/Tooltip";
import { IconButton } from "../shared/design-system/ui/IconButton";
import { CountBadge } from "../shared/design-system/ui/CountBadge";
import { Tabs } from "../shared/design-system/ui/Tabs";
import { Select } from "../shared/design-system/ui/Select";
import { SearchField } from "../shared/design-system/ui/SearchField";
import { EmptyState } from "../shared/design-system/ui/EmptyState";
import {
  Fragment,
  forwardRef,
  type RefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { RecoveryScreen } from "./RecoveryScreen";
import styles from "./Settings.module.css";
import type { PluginPageTab } from "./navigation";
import {
  CaretDownIcon,
  CaretLeftIcon,
  LinkIcon,
  PauseIcon,
  PlayIcon,
  CaretRightIcon,
  CheckCircleIcon,
  SparklesIcon,
  MagnifyingGlassIcon,
  SquaresFourIcon,
  PuzzleIcon,
  SidebarRightIcon,
} from "../shared/design-system/icons/index";
import {
  sharedPluginUpdateChecks,
  pluginUpdateAvailable,
  type PluginUpdateChecks,
} from "../plugins/update-checks";
import {
  canRetryPlugin,
  pluginEnabled,
  type PluginManager,
} from "../plugins/manager";
import { DRAFTS_AND_SENT } from "../features/messages/draft-places";
import type { Catalog, PluginInfo } from "../plugins/types";
import type { Communities, Membership } from "../features/communities/service";
import { PluginImport } from "./PluginImport";
import { PluginUpdateFailure, PluginUpdateNoticeMenu } from "./PluginUpdates";
import { AgentPluginRequests } from "./AgentPluginRequests";
import {
  ManagedPluginReview,
  searchManagedPlugins,
  managedPluginListing,
  ManagedPlugins,
  UrlPluginInstallReview,
  UrlPluginDetails,
} from "./ManagedPlugins";
import {
  managedBy,
  managedLabel,
  offeredManaged,
  pendingManaged,
} from "../plugins/managed";
import {
  PluginRows,
  CategoryShelves,
  type DiscoveryCard,
  shelfPicks,
  PluginShelf,
  PluginCardRows,
  useShelfSize,
  type PluginCard,
  formatInstallCount,
  publisherRow,
} from "./PluginShelf";
import { RecommendationCount } from "./RecommendationCount";
import {
  isUrlInstallSource,
  type PluginInstallRequest,
  type PluginInstallRequests,
} from "../plugins/installer";
import { PluginReadme } from "./PluginReadme";
import { PluginCredentials } from "./PluginCredentials";
import { isTauri } from "@tauri-apps/api/core";
import {
  type SavedCredentials,
  savedCredentials,
} from "../features/host/secrets";
import {
  accessMessage,
  isRequiredPlugin,
  listedPlugin,
  pluginToggleDisabled,
  restrictedPlugin,
} from "./plugin-rules";
import { bundledReadmes, bundledPluginLinks } from "../bundled/readmes";
import { bundledIcons } from "../bundled/icons";
import { bundledPluginScreenshots } from "../bundled/screenshots";
import type { Identity } from "../features/identity/service";
import { ProfileSettings } from "./ProfileSettings";
import { IdentitySettings } from "./IdentitySettings";
import { SecuritySettings } from "./SecuritySettings";
import type { FederatedIdentity } from "../features/federated-identity/service";
import { CommunityLocalSettings } from "./CommunityLocalSettings";

import type { Appearance } from "../shared/theme/service";
import { AppearanceSettings } from "./AppearanceSettings";
import { NotificationSettings } from "./NotificationSettings";
import type { NotificationsService } from "../features/notifications/service";
import type { ShortcutsService } from "../features/shortcuts/service";
import type { ShortcutBindings } from "../features/shortcuts/preferences";
import { ShortcutSettings } from "./ShortcutSettings";
import { DeveloperSettings } from "./DeveloperSettings";
import type { ShadowReportRegistry } from "../features/relay/activity-shadow";
import { AgentSettings } from "./AgentSettings";
import { pluginSection as replaceableSection } from "../features/agent-harness/sections";
import type { SettingsCards } from "../features/settings/service";
import { OwnedContribution } from "../plugins/OwnedContribution";
import type { Updates } from "../features/updates/updates";
import type { InstallSchedule } from "../features/updates/schedule";
import { UpdateSettings } from "../features/updates/UpdateSettings";
import { CommunityDepartureSettings } from "./CommunityDepartureSettings";
import {
  developerMode,
  mobileSection,
  settingsSections,
  type SettingsSection,
} from "./settings-sections";
import { SettingsSectionLink } from "../features/navigation/SettingsSectionLink";

import {
  pluginCategory,
  categoryRank,
  pluginCategoryDefinitions,
  pluginCategoryLabel,
  pluginCategoryIcon,
} from "./plugin-categories";
import { scrollport } from "./scrollport";

const EMPTY_PLUGIN_GROUPS: ReturnType<typeof groupPlugins> = [];

// Exit animations retain DOM briefly; retired results must stop accepting focus.
const PluginListEntry = forwardRef<HTMLDivElement, HTMLMotionProps<"div">>(
  function PluginListEntry(props, ref) {
    const present = useIsPresent();
    return (
      <motion.div {...props} ref={ref} aria-hidden={!present || undefined} />
    );
  },
);

const pluginTabs = [
  {
    value: "marketplace",
    label: "Browse",
    panelId: "plugin-results-marketplace",
  },
  {
    value: "installed",
    label: "Your plugins",
    panelId: "plugin-results-installed",
  },
] as const;

const nativePluginTabs = [
  { value: "all", label: "All", panelId: "plugin-results-all" },
  {
    value: "installed",
    label: "Your plugins",
    panelId: "plugin-results-installed",
  },
] as const;

const marketplaceTitle = publisherCatalogEnabled
  ? publisherCatalogName
  : "Marketplace";

const nativePluginPanels = [
  ...nativePluginTabs,
  { value: "core", label: "Core", panelId: "plugin-results-core" },
  {
    value: "marketplace",
    label: marketplaceTitle,
    panelId: "plugin-results-marketplace",
  },
] as const;

const browseOrders = [
  {
    label: "",
    options: [
      { value: "popularity", label: "Most adopted" },
      { value: "alphabetical", label: "Alphabetical" },
      { value: "firstPublished", label: "Newest" },
      { value: "latestRelease", label: "Recently updated" },
    ],
  },
] as const;

const pluginOrders = [
  {
    label: "",
    options: [
      { value: "category", label: "By category" },
      { value: "alphabetical", label: "Alphabetical" },
    ],
  },
] as const;

/** The names of the plugins that are on and can replace `section` of the
 * agents' base instructions in the chats they manage. Safe mode pauses the
 * external ones. */
export const sectionPlugins = (
  plugins: readonly PluginInfo[],
  section: string,
  externalPaused = false,
) =>
  plugins
    .filter(
      (plugin) =>
        plugin.enabled &&
        !(externalPaused && plugin.source === "external") &&
        plugin.manifest.host?.agentPromptSections?.some(
          (id) => replaceableSection(id)?.id === section,
        ),
    )
    .map((plugin) => plugin.manifest.name);

function isEssentialsTag(tag: string) {
  return tag.trim().toLowerCase() === "essentials";
}

function comparePluginNames(a: string, b: string) {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function compareDiscovery(a: PluginCard, b: PluginCard) {
  return (
    Number(!!a.installed) - Number(!!b.installed) ||
    comparePluginNames(a.name, b.name)
  );
}

function isEssential(plugin: PluginInfo) {
  return (
    plugin.source === "bundled" &&
    !!plugin.manifest.discovery?.tags?.some(isEssentialsTag)
  );
}

function EssentialIcon() {
  return (
    <SparklesIcon
      size={14}
      role="img"
      aria-label="Essential"
      aria-hidden={false}
      title="Essential"
      className="shrink-0"
    />
  );
}

function comparePlugins(a: PluginInfo, b: PluginInfo) {
  return (
    Number(isRequiredPlugin(b)) - Number(isRequiredPlugin(a)) ||
    a.manifest.name.localeCompare(b.manifest.name)
  );
}

function compareCore(a: PluginInfo, b: PluginInfo) {
  return (
    Number(isEssential(b)) - Number(isEssential(a)) || comparePlugins(a, b)
  );
}

type PluginGroup = {
  id: string;
  label: string;
  plugins: PluginInfo[];
  categories?: PluginGroup[];
};

function groupPlugins(
  plugins: readonly PluginInfo[],
  {
    core = false,
    updateIds,
  }: { core?: boolean; updateIds?: ReadonlySet<string> } = {},
): PluginGroup[] {
  const compare = core ? compareCore : comparePlugins;
  const groups = new Map<string, PluginInfo[]>();
  const updates: PluginInfo[] = [];
  for (const plugin of plugins) {
    // Diagnostics are offered through agent requests in this panel.
    if (!listedPlugin(plugin)) continue;
    if (updateIds?.has(plugin.manifest.id)) {
      updates.push(plugin);
      continue;
    }
    const { id } = pluginCategory(plugin.manifest.discovery?.category);
    const entries = groups.get(id) ?? [];
    entries.push(plugin);
    groups.set(id, entries);
  }
  return [
    ...(updates.length
      ? [{ id: "updates", label: "", plugins: updates.sort(compare) }]
      : []),
    ...pluginCategoryDefinitions.flatMap((category) => {
      const entries = groups.get(category.id);
      return entries ? [{ ...category, plugins: entries.sort(compare) }] : [];
    }),
  ];
}

function PluginIcon({
  plugin,
  category = plugin.manifest.discovery?.category,
  size = 24,
}: {
  plugin: PluginInfo;
  category?: string;
  size?: number;
}) {
  const url =
    plugin.source === "bundled"
      ? bundledIcons.get(plugin.manifest.id)
      : undefined;
  const [failedUrl, setFailedUrl] = useState<string>();
  if (plugin.source === "external") {
    return (
      <span className={styles.pluginIcon}>
        <PluginListingIcon />
      </span>
    );
  }
  const branded = Boolean(url && url !== failedUrl);
  const categorized =
    !branded && pluginCategoryDefinitions.some(({ id }) => id === category);
  const FallbackIcon = categorized
    ? pluginCategoryIcon(category)
    : SquaresFourIcon;
  return (
    <span
      className={styles.pluginIcon}
      data-branded={branded || undefined}
      data-category={category}
      data-category-glyph={categorized || undefined}
      aria-hidden="true"
    >
      {url && url !== failedUrl ? (
        <img src={url} alt="" onError={() => setFailedUrl(url)} />
      ) : (
        <FallbackIcon size={size} />
      )}
    </span>
  );
}

const pluginShortcuts = [
  { label: "agents", category: "agents", icon: "buzz.agents" },
  { label: "docs", category: "docs-files", icon: "buzz.docs" },
  { label: "workflows", category: "tasks-projects", icon: "buzz.workflows" },
];

function pluginSettingsLink(id: string) {
  return `buzz://settings?section=plugins&pluginId=${encodeURIComponent(id)}`;
}

// Newly installed plugins stay in the browse list for this visit. Track successful
// catalog transitions, including installs and changes made from details.
function useRecentInstalls(
  section: string | undefined,
  active: ReadonlySet<string>,
) {
  const [visit, setVisit] = useState(() => ({
    section,
    active,
    recent: new Map<string, number>(),
    order: 0,
  }));
  if (visit.section !== section || visit.active !== active) {
    const recent = new Map<string, number>();
    let order = 0;
    if (section && visit.section === section) {
      order = visit.order;
      for (const id of active) {
        const previous = visit.recent.get(id);
        if (!visit.active.has(id)) recent.set(id, ++order);
        else if (previous !== undefined) recent.set(id, previous);
      }
    }
    setVisit({ section, active, recent, order });
  }
  return visit.recent;
}

function belongsToYourPlugins(plugin: PluginInfo) {
  return (
    plugin.enabled || plugin.source === "external" || isRequiredPlugin(plugin)
  );
}

function InstalledPreview({
  section,
  onViewAll,
  statusFor,
  plugins,
  busy,
  listingFor,
  onOpen,
  onToggle,
}: {
  section: RefObject<HTMLElement | null>;
  onViewAll: () => void;
  statusFor: (plugin: PluginInfo) => string | undefined;
  plugins: readonly PluginInfo[];
  busy: boolean;
  listingFor: (plugin: PluginInfo) => PublisherMarketplaceListing | undefined;
  onOpen: (key: string) => void;
  onToggle: (plugin: PluginInfo) => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLButtonElement>(null);
  // The menu may return focus before the catalog removes its tile. WebKit
  // can drop focus without a focusout event, so move it before removal.
  const trackTile = useCallback((tile: HTMLLIElement | null) => {
    if (!tile) return;
    return () => {
      if (tile.contains(document.activeElement)) footer.current?.focus();
    };
  }, []);
  // Removing the last tile unmounts the trigger as well as the popup.
  useLayoutEffect(
    () => () => {
      if (content.current?.contains(document.activeElement))
        section.current?.focus({ preventScroll: true });
    },
    [section],
  );
  const reducedMotion = useReducedMotion();
  const transition = {
    duration: reducedMotion ? 0 : 0.18,
    ease: "easeOut" as const,
  };
  const notify = useToastNotification();
  async function copyLink(plugin: PluginInfo) {
    const id = plugin.manifest.id;
    const source = plugin.updateSource;
    const listing = listingFor(plugin);
    const link =
      plugin.source === "external" && listing && source && "url" in source
        ? publisherListingLink(listing, {
            id,
            url: source.url,
            sha256: source.sha256,
          })
        : pluginSettingsLink(id);
    try {
      await writeClipboardText(link);
      notify("Link copied", "success");
    } catch {
      notify("Couldn’t copy the link. Try again.", "error");
    }
  }
  return (
    <PopoverPopup
      align="center"
      size="fit"
      padding="cards"
      aria-label="Your plugins"
      style={{ width: "49rem" }}
    >
      <div ref={content} className={styles.installedPreview}>
        <ul className={styles.installedGrid}>
          {plugins.map((plugin, index) => {
            const status = statusFor(plugin);
            const delay = reducedMotion ? 0 : Math.min(index, 5) * 0.045;
            const { id, name } = plugin.manifest;
            return (
              <motion.li
                key={id}
                ref={trackTile}
                className={styles.installedRow}
                layout={reducedMotion ? false : "position"}
                initial={reducedMotion ? false : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{
                  default: { ...transition, delay },
                  layout: transition,
                }}
              >
                <ContextMenuRoot>
                  <ContextMenuTrigger
                    render={
                      <NavigationItem
                        variant="tile"
                        icon={<PluginIcon plugin={plugin} />}
                        label={
                          <>
                            <span className="block truncate text-body">
                              {name}
                            </span>
                            {status && (
                              <span className="block text-caption text-muted">
                                {status}
                              </span>
                            )}
                          </>
                        }
                        onClick={() => onOpen(`installed:${id}`)}
                      />
                    }
                  />
                  <MenuPopup>
                    <MenuItem onClick={() => void copyLink(plugin)}>
                      <MenuIcon>
                        <LinkIcon size={16} />
                      </MenuIcon>
                      Copy link
                    </MenuItem>
                    {!isRequiredPlugin(plugin) && (
                      <MenuItem
                        disabled={busy}
                        onClick={() => onToggle(plugin)}
                      >
                        <MenuIcon>
                          {plugin.enabled ? (
                            <PauseIcon size={16} />
                          ) : (
                            <PlayIcon size={16} />
                          )}
                        </MenuIcon>
                        {plugin.enabled ? "Disable" : "Enable"}
                      </MenuItem>
                    )}
                  </MenuPopup>
                </ContextMenuRoot>
              </motion.li>
            );
          })}
        </ul>
        <Button ref={footer} size="sm" variant="link" onClick={onViewAll}>
          View all your plugins
          <CaretRightIcon size={16} aria-hidden="true" />
        </Button>
      </div>
    </PopoverPopup>
  );
}

function PluginCategoryTiles({
  core,
  listings,
  onBrowse,
}: {
  core: readonly PluginInfo[];
  listings: readonly PublisherMarketplaceListing[];
  onBrowse: (category: string) => void;
}) {
  const groups = pluginCategoryDefinitions
    .map(({ id, label }) => {
      const bundled = core.filter(
        (plugin) =>
          pluginCategory(plugin.manifest.discovery?.category).id === id,
      );
      const published = listings.filter((item) => item.category === id);
      const previews = new Set<string>();
      for (const plugin of bundled) {
        const icon = bundledIcons.get(plugin.manifest.id);
        if (icon) previews.add(icon);
      }
      const icons = previews.size > 0;
      if (!icons) {
        for (const plugin of bundled) {
          const url = bundledPluginScreenshots(plugin.manifest.id)[0]?.url;
          if (url) previews.add(url);
        }
        for (const item of published) {
          const url = item.artwork ?? item.screenshots?.[0]?.url;
          if (url) previews.add(url);
        }
      }
      return {
        id,
        label,
        count: new Set([
          ...bundled.map((plugin) => plugin.manifest.id),
          ...published.map((item) => item.artifact.id),
        ]).size,
        icons,
        previews: [...previews].slice(0, 3),
      };
    })
    .filter(({ count }) => count)
    .sort((a, b) => categoryRank(b.id, b.count) - categoryRank(a.id, a.count));
  if (!groups.length) return null;
  return (
    <section aria-label="Categories">
      <ul className={shelfStyles.categoryList}>
        {groups.map(({ id, label, previews, icons }) => {
          const Icon = pluginCategoryIcon(id);
          return (
            <li key={id}>
              <button
                type="button"
                className={`${shelfStyles.categoryRow} ${styles.pluginCategoryTile}`}
                data-category={id}
                onClick={() => onBrowse(id)}
              >
                <Icon size={20} aria-hidden="true" />
                <span className="text-body font-semibold">{label}</span>
                {previews.length > 0 && (
                  <span
                    className={shelfStyles.rowPreviews}
                    data-icons={icons || undefined}
                    aria-hidden="true"
                  >
                    {previews.map((url) => (
                      <span key={url} className={shelfStyles.categoryPreview}>
                        <img
                          src={url}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          onError={(event) => {
                            event.currentTarget.hidden = true;
                          }}
                        />
                      </span>
                    ))}
                  </span>
                )}
                <CaretRightIcon size={16} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function PluginIntro({
  core,
  categories,
  onBrowse,
}: {
  core: readonly PluginInfo[];
  categories: ReadonlySet<string>;
  onBrowse: (category: string) => void;
}) {
  const shortcuts = pluginShortcuts.filter(
    ({ category }) =>
      categories.has(category) ||
      core.some(
        (plugin) =>
          listedPlugin(plugin) &&
          plugin.manifest.discovery?.category === category,
      ),
  );
  return (
    <header className={styles.pluginIntro}>
      <p className="m-0 text-label text-secondary">Buzz Plugins</p>
      <h1 className={styles.pluginHeadline}>
        Make Buzz your own{shortcuts.length === 0 && "."}
        {shortcuts.length > 0 && (
          <span className={styles.pluginShortcuts}>
            {shortcuts.map(({ label, category, icon }, index) => {
              const plugin = core.find((item) => item.manifest.id === icon);
              return (
                <span key={category} className={styles.pluginPhrase}>
                  {index === 0 && "with "}
                  <button
                    type="button"
                    className={styles.pluginShortcut}
                    onClick={() => onBrowse(category)}
                  >
                    <span className={styles.pluginShortcutIcon}>
                      {plugin ? (
                        <PluginIcon plugin={plugin} category={category} />
                      ) : (
                        <PublisherCategoryIcon category={category} />
                      )}
                    </span>
                    {label}
                  </button>
                  {shortcuts.length > 1 && ","}
                </span>
              );
            })}
            <span className={styles.pluginPhrase}>and more.</span>
          </span>
        )}
      </h1>
    </header>
  );
}

const noAccessSubscription = () => () => {};
const noInstallRequest = () => undefined;
const noIdentity = () => undefined;
const noProviders: readonly RegisteredProvider[] = [];
const noDecisionProviders = () => noProviders;
const noSpeechChoices: readonly RegisteredSpeechProvider[] = [];
const noSpeechProviders = () => noSpeechChoices;
/** The plugin whose details a Manage plugins visit shows, for Back/Forward. */
const PLUGIN_DETAILS = "settings.pluginDetails";
const PLUGIN_SCROLL = "settings.pluginScroll";

function pluginActionLabel(plugin: PluginInfo, access: AdminAccessState) {
  if (plugin.enabled) return "Disable";
  if (restrictedPlugin(plugin) && access !== "allowed")
    return access === "checking" ? "Enable" : "Unavailable";
  return "Enable";
}

/** Narrow containers cover the catalog with details (Settings.module.css). */
function covered(element: Element | null) {
  return !!element && getComputedStyle(element).visibility === "hidden";
}

/** Whether any scrollport around `element` has scrolled past its start. */
function startHidden(element: Element) {
  const top = element.getBoundingClientRect().top;
  for (let port = scrollport(element); port; port = scrollport(port))
    if (top < port.getBoundingClientRect().top) return true;
  return false;
}

function PluginDetails({
  plugin,
  setup,
  listing,
  installedUpdates,
  managed,
  failure,
  retryable,
  busy,
  plugins,
  onToggle,
  close,
  onClose,
  access,
  onCheckAccess,
  catalog,
  authorizeGit,
  reviewRequested,
  onReviewHandled,
  initialUpdateAvailable,
  updateChecks,
  holdReview,
  openUpdateSettings = false,
  inDialog = false,
  sections,
  openSection,
  credentials,
  viewer,
  revealSecret,
  onSecretRevealed,
}: {
  plugin: PluginInfo;
  listing: PublisherMarketplaceListing | undefined;
  setup: PluginSetup | undefined;
  installedUpdates: Pick<
    ReturnType<typeof useInstalledPluginUpdates>,
    "updates" | "current" | "disabled" | "review"
  >;
  managed?: ReturnType<typeof managedBy>;
  failure: string | null;
  retryable: boolean;
  busy: boolean;
  plugins: PluginManager;
  onToggle(): void;
  close: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  access: AdminAccessState;
  catalog: Catalog;
  authorizeGit: Parameters<typeof PluginImport>[0]["authorizeGit"];
  onCheckAccess(): void;
  reviewRequested: boolean;
  onReviewHandled(): void;
  initialUpdateAvailable: boolean;
  updateChecks: PluginUpdateChecks;
  holdReview: (() => () => void) | undefined;
  openUpdateSettings?: boolean;
  inDialog?: boolean;
  sections: readonly SettingsSection[];
  openSection: ((section: string) => void) | undefined;
  credentials: SavedCredentials | undefined;
  /** The native identity, once ready; credentials show only for it. */
  viewer: string | undefined;
  revealSecret: string | undefined;
  onSecretRevealed(): void;
}) {
  const secretSlots = plugin.manifest.host?.secrets ?? [];
  const detailsId = useId();
  const accessId = inDialog ? `${detailsId}-access` : "plugin-detail-access";
  const metadataId = inDialog
    ? `${detailsId}-metadata`
    : "plugin-metadata-title";
  const detailBody = useRef<HTMLElement>(null);
  const [productDialog, setProductDialog] = useState<HTMLElement>();
  const accessReason = restrictedPlugin(plugin)
    ? accessMessage(plugin, access)
    : null;
  const [installedStatus, setInstalledStatus] =
    useState<HTMLSpanElement | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!inDialog) close.current?.focus({ preventScroll: true });
    // Keep nested reviews in the details portal so Base UI doesn't hide
    // them from assistive technology when both dialogs open together.
    setProductDialog(
      inDialog
        ? (detailBody.current?.closest<HTMLElement>("[data-base-ui-portal]") ??
            undefined)
        : undefined,
    );
  }, [close, inDialog]);
  // READMEs ship with Buzz; never attach one to an external plugin.
  const readme =
    plugin.source === "bundled" && bundledReadmes.get(plugin.manifest.id);
  const otherTags = (plugin.manifest.discovery?.tags ?? []).filter(
    (tag) => !isEssentialsTag(tag),
  );
  const core = inDialog && plugin.source === "bundled";
  const coreBadges = (
    <>
      <span className={styles.pluginInstallBadge}>
        <span className={shelfStyles.coreTitle}>Core</span>
      </span>
      {isEssential(plugin) && (
        <span className={styles.pluginInstallBadge}>
          <SparklesIcon size={14} aria-hidden="true" />
          Essentials
        </span>
      )}
    </>
  );
  const localCategory =
    !core && !listing && inDialog && plugin.manifest.discovery?.category;
  const metadata = (
    <section className={styles.pluginAsideSection} aria-labelledby={metadataId}>
      <h3 id={metadataId}>Details</h3>
      <table className={styles.pluginMetadata} aria-labelledby={metadataId}>
        <tbody>
          {localCategory && (
            <tr>
              <th scope="row">Category</th>
              <td>{pluginCategoryLabel(localCategory)}</td>
            </tr>
          )}
          <tr>
            <th scope="row">Identifier</th>
            <td>
              <code>{plugin.manifest.id}</code>
            </td>
          </tr>
          <tr>
            <th scope="row">Plugin API</th>
            <td>{plugin.manifest.apiVersion}</td>
          </tr>
          {otherTags.length > 0 && (
            <tr>
              <th scope="row">Tags</th>
              <td>{otherTags.join(", ")}</td>
            </tr>
          )}
          {plugin.source === "external" && (
            <>
              <tr>
                <th scope="row">Revision</th>
                <td>
                  <code>{plugin.revision}</code>
                </td>
              </tr>
              <tr>
                <th scope="row">Signature</th>
                <td>{plugin.hasSignature ? "Signed" : "Unsigned"}</td>
              </tr>
              {plugin.publisher && (
                <tr>
                  <th scope="row">Publisher</th>
                  <td>
                    <code title={plugin.publisher}>{plugin.publisher}</code>
                  </td>
                </tr>
              )}
            </>
          )}
        </tbody>
      </table>
    </section>
  );
  const source =
    plugin.source === "external" &&
    plugin.updateSource &&
    "url" in plugin.updateSource
      ? plugin.updateSource
      : undefined;
  const sourceDetails = source && !managed && (
    <UrlPluginDetails source={source} />
  );
  const installedBadges = plugin.source === "external" && (
    <>
      <span className={styles.pluginInstallBadge}>
        <CheckCircleIcon size={14} aria-hidden="true" />
        Installed
      </span>
      {managed && (
        <span className={styles.pluginInstallBadge}>
          Managed by {managedLabel(managed)}
        </span>
      )}
      {plugin.publisher && (
        <span className={styles.pluginProvenance}>
          <span>{plugin.publisher}</span>
        </span>
      )}
      {!source && (
        <span ref={setInstalledStatus} className={styles.pluginInstallBadge} />
      )}
    </>
  );
  const offer = listing && installedUpdates.updates.get(plugin.manifest.id);
  const reinstall = listing && installedUpdates.current.get(plugin.manifest.id);
  const managedSource =
    plugin.source === "external" && plugins.imports ? managed : undefined;
  const managedUpdate = managedSource?.entry.state === "outdated";
  const reviewTrigger = useRef<HTMLButtonElement>(null);
  const [reviewingManaged, setReviewingManaged] = useState(false);
  useEffect(() => {
    if (!managedSource || !reviewRequested) return;
    if (managedUpdate) setReviewingManaged(true);
    onReviewHandled();
  }, [managedSource, managedUpdate, reviewRequested, onReviewHandled]);
  const actions = (
    <div className={styles.pluginStatus}>
      {plugin.enabled && accessReason && (
        <span className="text-caption text-muted">
          {access === "checking" ? "Checking…" : "Unavailable"}
        </span>
      )}
      <div className={styles.pluginPrimaryActions}>
        {managedUpdate ? (
          <Button
            ref={reviewTrigger}
            size="sm"
            variant="prominent"
            disabled={busy}
            onClick={() => setReviewingManaged(true)}
          >
            Update
          </Button>
        ) : offer ? (
          <Button
            size="sm"
            variant="prominent"
            disabled={installedUpdates.disabled}
            onClick={(event) =>
              installedUpdates.review(offer, event.currentTarget)
            }
          >
            Update
          </Button>
        ) : null}
        <div className="flex flex-auto gap-2">
          <div className={styles.pluginPrimaryAction}>
            {/* Channels is required and has no enable/disable control. */}
            {plugin.manifest.id === "buzz.channels" ? (
              <Button variant="outline" size="sm" disabled>
                Required
              </Button>
            ) : (
              <Tooltip
                content={
                  access === "error"
                    ? "Could not check access. Try again."
                    : accessReason
                }
                {...(accessReason ? {} : { open: false })}
                disableHoverablePopup
              >
                <Button
                  variant={
                    plugin.enabled || managedUpdate || offer
                      ? "subtle"
                      : accessReason
                        ? "outline"
                        : "prominent"
                  }
                  size="sm"
                  disabled={pluginToggleDisabled(plugin, access, busy)}
                  loading={
                    !plugin.enabled &&
                    restrictedPlugin(plugin) &&
                    access === "checking"
                  }
                  aria-describedby={accessReason ? accessId : undefined}
                  focusableWhenDisabled
                  ref={toggle}
                  onClick={onToggle}
                >
                  {pluginActionLabel(plugin, access)}
                </Button>
              </Tooltip>
            )}
          </div>
          <PluginMenu
            productDialog={productDialog}
            setup={setup}
            plugin={plugin}
            plugins={plugins}
            busy={busy}
            openUpdateSettings={openUpdateSettings}
            onReinstall={
              reinstall && !installedUpdates.disabled
                ? (trigger) => installedUpdates.review(reinstall, trigger)
                : undefined
            }
            onRemoved={onClose}
          />
        </div>
      </div>
      {!listing && !core && !managedSource && (
        <div ref={setActionTarget} className={styles.pluginExtraActions} />
      )}
      {accessReason && access === "error" && (
        <Button
          size="sm"
          onClick={() => {
            onCheckAccess();
            toggle.current?.focus();
          }}
        >
          Check access again
        </Button>
      )}

      {plugin.rollbackBlockedReason && (
        <span className="text-body-sm text-muted">
          {plugin.rollbackBlockedReason}
        </span>
      )}
    </div>
  );
  const readmeSection = (readme || inDialog) && (
    <section
      className={styles.pluginAsideSection}
      aria-label={readme ? `${plugin.manifest.name} README` : undefined}
    >
      <PluginReadme
        key={plugin.manifest.id}
        text={readme || ""}
        previewRem={inDialog ? 10 : 20}
        details={inDialog ? metadata : undefined}
      />
    </section>
  );
  const settingsLinks = sections.length > 0 && (
    // biome-ignore lint/a11y/useSemanticElements: This names links to Settings sections, not a fieldset of form controls.
    <p
      role="group"
      aria-label={`${plugin.manifest.name} settings`}
      className="m-0 text-body-sm text-secondary"
    >
      Settings:{" "}
      {sections.map((section, index) => (
        <Fragment key={section.id}>
          {index > 0 && ", "}
          <SettingsSectionLink section={section.id} open={openSection}>
            {section.label}
          </SettingsSectionLink>
        </Fragment>
      ))}
    </p>
  );
  return (
    <aside
      ref={detailBody}
      id={inDialog ? undefined : "plugin-details"}
      tabIndex={inDialog ? -1 : undefined}
      className={styles.pluginAside}
      aria-label={`${plugin.manifest.name} details`}
      onKeyDown={(event) => {
        if (
          inDialog ||
          event.defaultPrevented ||
          event.key !== "Escape" ||
          event.shiftKey
        )
          return;
        event.stopPropagation();
        onClose();
      }}
    >
      {core ? (
        <PluginOverview
          bundled
          icon={<PluginIcon plugin={plugin} size={40} />}
          listing={{
            name: plugin.manifest.name,
            tagline: plugin.manifest.description ?? "",
            category: plugin.manifest.discovery?.category ?? "other",
            screenshots: bundledPluginScreenshots(plugin.manifest.id),
            demo: undefined,
            artwork: undefined,
            ...bundledPluginLinks.get(plugin.manifest.id),
          }}
          link={pluginSettingsLink(plugin.manifest.id)}
          provenance={coreBadges}
          action={actions}
        >
          {settingsLinks}
          {readmeSection}
        </PluginOverview>
      ) : listing && source ? (
        <PublisherPluginOverview
          listing={listing}
          installed
          pinned={{
            id: plugin.manifest.id,
            url: source.url,
            sha256: source.sha256,
          }}
          provenance={installedBadges}
          action={actions}
          details={
            <div className="grid gap-4">
              {sourceDetails}
              {metadata}
            </div>
          }
        />
      ) : (
        <>
          <div className={styles.pluginAsideHeader}>
            <PluginDetailHeader
              name={plugin.manifest.name}
              icon={
                inDialog && plugin.source === "external" ? null : (
                  <PluginIcon
                    key={plugin.manifest.id}
                    plugin={plugin}
                    size={48}
                  />
                )
              }
              description={plugin.manifest.description}
              provenance={
                plugin.source === "bundled" ? coreBadges : installedBadges
              }
            />
            {!inDialog && (
              <IconButton
                ref={close}
                aria-label="Close plugin details"
                size="sm"
                icon={<SidebarRightIcon size={16} aria-hidden="true" />}
                onClick={onClose}
              />
            )}
          </div>
          {actions}
        </>
      )}
      {managedSource && (
        <p className="m-0 text-body-sm text-muted">
          {managedUpdate
            ? `${managedSource.source} recommends a different version of this plugin.`
            : `Updates follow the recommendation from ${managedSource.source}.`}
        </p>
      )}
      {reviewingManaged && (
        <ManagedPluginReview
          productDialog={productDialog}
          plugins={plugins}
          catalog={catalog}
          busy={busy}
          source={managedSource?.source ?? ""}
          entry={managedSource?.entry}
          authorizeGit={authorizeGit}
          holdReview={holdReview}
          returnFocus={() =>
            reviewTrigger.current ?? close.current ?? detailBody.current
          }
          onClose={() => setReviewingManaged(false)}
        />
      )}
      {!listing && sourceDetails}
      {plugin.source === "external" &&
        plugins.imports &&
        !managed &&
        !(plugin.updateSource && "url" in plugin.updateSource) && (
          <PluginImport
            key={`${plugin.revision}:${JSON.stringify(plugin.updateSource)}`}
            productDialog={productDialog}
            initialUpdateAvailable={initialUpdateAvailable}
            actionTarget={actionTarget}
            updateChecks={updateChecks}
            reviewRequested={reviewRequested}
            onReviewHandled={onReviewHandled}
            holdReview={holdReview}
            statusTarget={installedStatus}
            returnFocus={() => close.current ?? detailBody.current}
            updateId={plugin.manifest.id}
            plugins={plugins}
            catalog={catalog}
            busy={busy}
            {...(authorizeGit ? { authorizeGit } : {})}
          />
        )}
      {!core && settingsLinks}
      {accessReason && (
        <p id={accessId} className="sr-only">
          {access === "error"
            ? "Could not check access. Try again."
            : accessReason}
        </p>
      )}
      {credentials && plugin.enabled && secretSlots.length > 0 && (
        <PluginCredentials
          key={JSON.stringify([viewer, plugin.manifest.id, plugin.revision])}
          id={plugin.manifest.id}
          revision={plugin.revision}
          slots={secretSlots}
          viewer={viewer}
          credentials={credentials}
          reveal={revealSecret}
          onRevealed={onSecretRevealed}
        />
      )}
      {!inDialog && readmeSection}
      {(!inDialog || (!core && !listing)) && metadata}
      {failure && (
        <div className={styles.pluginStatus}>
          <p className="m-0 error text-body-sm">{failure}</p>
          {retryable && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                if (plugins.retryPlugin(plugin.manifest.id))
                  (close.current ?? detailBody.current)?.focus({
                    preventScroll: true,
                  });
              }}
            >
              Retry
            </Button>
          )}
        </div>
      )}
    </aside>
  );
}

export function Settings({
  agents,
  decisions,
  speech,
  cards,
  plugins,
  adminAccess,
  communities,
  identity,
  federatedIdentity,
  builderlabIdentity,
  appearance,
  shortcuts,
  shortcutBindings,
  notifications,
  shadowReports,
  updates,
  installSchedule,
  navigation,
  installRequests,
  onSection,
  onProvider,
  onPluginImportClosed,
  onPluginDetailsClosed,
  navigationPane = false,
  pluginsPage = false,
  linkedDetails,
  activePluginTab = "installed",
  onPluginTabChange,
  onInstalledRoute,
  onMarketplaceRoute,
  onMarketplaceCategory,
  onMarketplaceClosed,
  onDeparturePending,
  onUnsavedChange,
  credentials = isTauri() ? savedCredentials : undefined,
}: {
  agents?: Agents | undefined;
  decisions?: DecisionsService | undefined;
  speech?: SpeechService | undefined;
  cards: SettingsCards;
  plugins: PluginManager;
  adminAccess?: AdminAccessReader;
  communities: Communities;
  identity?: Identity | undefined;
  federatedIdentity?: FederatedIdentity | undefined;
  /** The session as the Builderlab plugin's bundled installation, for its account reads. */
  builderlabIdentity?: FederatedIdentity | undefined;
  appearance: Appearance;
  shortcuts: ShortcutsService;
  shortcutBindings: ShortcutBindings;
  notifications: NotificationsService;
  shadowReports?: ShadowReportRegistry | undefined;
  updates: Updates;
  installSchedule?: InstallSchedule | undefined;
  navigation?:
    | import("../features/navigation/service").PageNavigation
    | undefined;
  installRequests?: PluginInstallRequests | undefined;
  onSection?: (section: string) => void;
  onProvider?: ((provider?: string) => void) | undefined;
  onPluginImportClosed?: (() => void) | undefined;
  onPluginDetailsClosed?: (() => void) | undefined;
  navigationPane?: boolean;
  pluginsPage?: boolean;
  linkedDetails?: LinkedInstalledDetails | undefined;
  activePluginTab?: PluginPageTab;
  onPluginTabChange?: (tab: PluginPageTab) => void;
  onInstalledRoute?: (pluginId?: string) => void;
  onMarketplaceRoute?: (slug: string | null, source?: UrlPluginSource) => void;
  onMarketplaceCategory?: (category: string | null) => void;
  onMarketplaceClosed?: () => void;
  onDeparturePending?: (pending: boolean) => void;
  onUnsavedChange?: (unsaved: boolean) => void;
  /** Saved plugin credentials; only the desktop app has them. */
  credentials?: SavedCredentials | undefined;
}) {
  useEffect(() => cards.retainVisibility(), [cards]);
  useEffect(() => adminAccess?.ensure(), [adminAccess]);
  const installRequest = useSyncExternalStore(
    installRequests?.subscribe ?? noAccessSubscription,
    installRequests?.snapshot ?? noInstallRequest,
  );
  // Native's own identity, never the relay client's.
  const identityState = useSyncExternalStore(
    identity?.subscribe ?? noAccessSubscription,
    identity?.snapshot ?? noIdentity,
  );
  const viewer =
    identityState?.status === "ready" ? identityState.viewer : undefined;
  const linkedPlugin =
    navigation?.target.kind === "settings"
      ? navigation.target.pluginImport
      : undefined;
  // Linked details share update reviews but do not own pending installs.
  const ownsInstallRequest = !linkedDetails;
  const settingsMounted = useRef(false);
  useEffect(() => {
    if (!ownsInstallRequest) return;
    settingsMounted.current = true;
    return () => {
      settingsMounted.current = false;
      queueMicrotask(() => {
        const waiting = installRequests?.snapshot();
        if (!settingsMounted.current && waiting)
          installRequests?.end(waiting.id);
      });
    };
  }, [installRequests, ownsInstallRequest]);
  const membershipAccess = useSyncExternalStore(
    adminAccess?.subscribe ?? noAccessSubscription,
    () => adminAccess?.status("buzz.moderation") ?? "unavailable",
  );
  const moderationAccess = useSyncExternalStore(
    adminAccess?.subscribe ?? noAccessSubscription,
    () => adminAccess?.status("buzz.relay-staff") ?? "unavailable",
  );
  const pluginAccess = (plugin: PluginInfo) =>
    plugin.manifest.id === "buzz.moderation"
      ? membershipAccess
      : moderationAccess;
  useEffect(() => communities.retainPresentation(), [communities]);
  const contributed = useSyncExternalStore(cards.subscribe, cards.snapshot);
  const decisionProviders = useSyncExternalStore(
    decisions?.subscribe ?? noAccessSubscription,
    decisions?.providers ?? noDecisionProviders,
  );
  const speechProviders = useSyncExternalStore(
    speech?.subscribe ?? noAccessSubscription,
    speech?.providers ?? noSpeechProviders,
  );
  const identityCards = contributed.filter((card) => card.identityRow);
  const client = useSyncExternalStore(
    communities.subscribe,
    communities.snapshot,
  );
  const selectedCommunity = client.memberships.find(
    (membership) => membership.id === client.selected,
  );
  // Local removal drops the saved membership before session disposal/purge
  // settles. Retain only this action's context so its modal can finish.
  const [departure, setDeparture] = useState<{
    community: Membership;
    viewer: string | undefined;
  } | null>(null);
  const departureCommunity =
    departure?.viewer === client.viewer
      ? (departure?.community ?? selectedCommunity)
      : selectedCommunity;
  const phone = useMemo(
    () => builderlabIdentity && builderlabPhone(builderlabIdentity, identity),
    [builderlabIdentity, identity],
  );
  const { groups, sections, defaultSection } = useMemo(
    () => settingsSections(contributed, departureCommunity),
    [contributed, departureCommunity],
  );
  const [selected, setSelected] = useState(
    pluginsPage ? "plugins" : defaultSection,
  );
  const [profileDirty, setProfileDirty] = useState(false);
  const [localDirty, setLocalDirty] = useState(false);
  const unsaved = profileDirty || localDirty;
  useLayoutEffect(() => {
    if (!unsaved) return;
    onUnsavedChange?.(true);
    return () => onUnsavedChange?.(false);
  }, [unsaved, onUnsavedChange]);
  // Sections are built on first visit rather than with every Settings open,
  // then kept mounted like the rest so switching back preserves local state.
  const [visited, setVisited] = useState<ReadonlySet<string>>(
    () => new Set([pluginsPage ? "plugins" : defaultSection]),
  );
  if (!visited.has(selected)) setVisited(new Set([...visited, selected]));
  // Sections share one scrollport, so each would open at the last one's
  // offset. Side by side, keep each section's place while Settings is open, and
  // start one not yet shown at its start. Stacked navigation scrolls with the
  // content, and the sidebar starts sections there (Dialog).
  const detailElement = useRef<HTMLDivElement>(null);
  const sectionPlaces = useRef(new Map<string, number>());
  const placedSection = useRef(selected);
  // The section a switch made from inside the content opened (effect below).
  const contentFocus = useRef<string>(undefined);
  useLayoutEffect(() => {
    const content = detailElement.current;
    // Standalone Settings scrolls its own detail; App mounts only the pane.
    if (!navigationPane || !content) return;
    // The layout can change at any time; stacked, the port leads with the nav.
    const stacked = (port: Element) => !!port.querySelector(":scope > nav");
    // Side by side, the plugin catalog scrolls in the detail instead, which the
    // pane holds to the port's height (Settings.module.css).
    const detailScrolls = selected === "plugins";
    // A restore waits for content that renders late, until the user scrolls.
    // A link starts its section at the top (contentFocus, below).
    const shown = placedSection.current;
    placedSection.current = selected;
    let pending =
      shown === selected || contentFocus.current === selected
        ? undefined
        : sectionPlaces.current.get(selected);
    const restore = () => {
      const port = scrollport(content);
      if (port && !stacked(port))
        (detailScrolls ? content : port).scrollTop = pending ?? 0;
    };
    if (shown !== selected) restore();
    const keep = ({ target }: Event) => {
      if (!(target instanceof Node) || !target.contains(content)) return;
      const port = scrollport(content);
      if (!port) return;
      const side = !stacked(port);
      const at = side && detailScrolls ? content : port;
      if (target !== at) return;
      // A clamped restore rests at the bottom edge, where the only way out is
      // up, so the user's first scroll there clears it.
      const clamped = at.scrollTop >= at.scrollHeight - at.clientHeight - 1;
      if (side && pending !== undefined && at.scrollTop < pending && clamped)
        return;
      pending = undefined;
      if (side) sectionPlaces.current.set(selected, at.scrollTop);
    };
    const grown = new ResizeObserver(() => pending !== undefined && restore());
    grown.observe(content);
    // The held detail keeps its size while the catalog grows inside it.
    if (detailScrolls && pluginSection.current)
      grown.observe(pluginSection.current);
    document.addEventListener("scroll", keep, { capture: true, passive: true });
    return () => {
      grown.disconnect();
      document.removeEventListener("scroll", keep, { capture: true });
    };
  }, [selected, navigationPane]);
  // A switch made from inside the content hides or removes the control that
  // made it, so focus moves into the section it opened. This effect must stay
  // after the scroll-place one, so a link starts its section at the top.
  useLayoutEffect(() => {
    if (selected !== contentFocus.current) return;
    contentFocus.current = undefined;
    const target =
      selected === "plugins"
        ? pluginSection.current
        : document.getElementById(
            navigationPane ? "settings-content" : "main-content",
          );
    target?.focus({ preventScroll: true });
    // Stacked navigation shares one scrollport with the content, which keeps
    // the previous section's offset; start the new one where the sidebar does.
    if (target && startHidden(target))
      target.scrollIntoView({ block: "start" });
  }, [selected, navigationPane]);
  const openSection =
    onSection &&
    ((id: string) => {
      contentFocus.current = id;
      onSection(id);
    });
  useEffect(() => {
    if (
      departure &&
      (selected !== "leave-community" ||
        departure.viewer !== client.viewer ||
        (client.selected !== null &&
          client.selected !== departure.community.id))
    )
      setDeparture(null);
  }, [client.selected, client.viewer, departure, selected]);
  const requestedSection =
    navigation?.target.kind === "settings"
      ? (navigation.target.section ?? defaultSection)
      : undefined;
  // A visit naming a part lands on it as its section mounts. That wins over
  // any scroll place Settings restores for the section, so a restore must
  // skip such a visit.
  const landing =
    navigation?.target.kind === "settings" && navigation.target.part
      ? navigation.entryId
      : undefined;
  useEffect(() => {
    if (
      requestedSection &&
      sections.some((section) => section.id === requestedSection)
    )
      setSelected(requestedSection);
    else if (!sections.some((section) => section.id === selected)) {
      setSelected(defaultSection);
      if (requestedSection === selected) onSection?.(defaultSection);
    }
  }, [defaultSection, onSection, requestedSection, selected, sections]);
  useEffect(() => {
    if (requestedSection === selected)
      navigation?.complete({ status: "opened" });
  }, [navigation, requestedSection, selected]);
  const { configuration, activation, busy, error, refreshError } =
    useSyncExternalStore(plugins.subscribe, plugins.snapshot);
  const ready = configuration.status === "ready" ? configuration : undefined;
  const catalog = ready?.catalog;
  const externalPluginsPaused = ready?.externalPluginsPaused;
  const managed = ready?.managed;
  const pendingCount = pendingManaged(managed).length;
  // Opening Settings after a failed first policy fetch retries once on open,
  // even while the Plugins section is lazily unmounted, so the recommended
  // count on Manage plugins updates without waiting for the native retry.
  const retriedManaged = useRef(false);
  const managedUnavailable =
    !!catalog && !!plugins.imports && managed?.status === "unavailable";
  useEffect(() => {
    if (!managedUnavailable || busy || retriedManaged.current) return;
    retriedManaged.current = true;
    void plugins.refreshManaged();
  }, [managedUnavailable, busy, plugins]);
  const focusedToggle = useRef<
    | {
        plugin: PluginInfo;
        button: HTMLElement;
      }
    | undefined
  >(undefined);
  const [activationAttempt, setActivationAttempt] = useState<{
    id: string;
    revision: string;
  }>();
  const attemptedPlugin = catalog?.plugins.find(
    (plugin) =>
      plugin.manifest.id === activationAttempt?.id &&
      plugin.revision === activationAttempt?.revision &&
      plugin.enabled,
  );
  const attemptedRunning =
    attemptedPlugin && activation[attemptedPlugin.manifest.id];
  const activationFailure =
    attemptedRunning?.revision === activationAttempt?.revision
      ? attemptedRunning?.error
      : null;
  // Keep a toggled row in place until the next tab selection.
  const [tabPlacements, setTabPlacements] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
  const togglePlugin = (plugin: PluginInfo) => {
    if (
      busy ||
      (!plugin.enabled &&
        restrictedPlugin(plugin) &&
        adminAccess?.status(plugin.manifest.id) !== "allowed")
    )
      return;
    if (
      pluginsPage &&
      plugin.source === "bundled" &&
      !isRequiredPlugin(plugin)
    ) {
      const id = plugin.manifest.id;
      setTabPlacements((prior) =>
        prior.has(id) ? prior : new Map(prior).set(id, plugin.enabled),
      );
    }
    setActivationAttempt(
      plugin.enabled
        ? undefined
        : { id: plugin.manifest.id, revision: plugin.revision },
    );
    void plugins.change(
      plugin.enabled ? "disable" : "enable",
      plugin.manifest.id,
    );
  };
  const publisherSlug =
    publisherCatalogEnabled && !linkedPlugin
      ? marketplaceSlug(navigation?.target)
      : undefined;
  const publisherCategory = pluginsPage
    ? marketplaceCategory(navigation?.target)
    : undefined;
  const marketplaceVisit = publisherSlug !== undefined;
  const [localPluginFilter, setLocalPluginFilter] = useState<
    (typeof pluginTabs)[number]["value"]
  >(marketplaceVisit ? "marketplace" : "installed");
  const pluginFilter = pluginsPage ? activePluginTab : localPluginFilter;
  const exploringPlugins = pluginsPage && activePluginTab !== "installed";
  const browseActive = pluginFilter === "all" || pluginFilter === "marketplace";
  // biome-ignore lint/correctness/useExhaustiveDependencies: Plugin placement resets when the visible list changes.
  useLayoutEffect(() => {
    setTabPlacements((placements) =>
      placements.size ? new Map() : placements,
    );
  }, [pluginFilter]);
  useLayoutEffect(() => {
    if (!pluginsPage && marketplaceVisit) setLocalPluginFilter("marketplace");
  }, [pluginsPage, marketplaceVisit]);
  useLayoutEffect(() => {
    const toggle = focusedToggle.current;
    if (!toggle || busy) return;
    focusedToggle.current = undefined;
    const changed = catalog?.plugins.find(
      ({ manifest }) => manifest.id === toggle.plugin.manifest.id,
    );
    if (
      selected === "plugins" &&
      changed &&
      changed.enabled !== toggle.plugin.enabled &&
      document.activeElement === toggle.button
    )
      document.getElementById(`plugin-results-${pluginFilter}-tab`)?.focus();
  }, [busy, catalog, pluginFilter, selected]);
  const coreSearch = useState("");
  const installedSearch = useState("");
  const marketplaceSearch = useState("");
  const [browseOrder, setBrowseOrder] = useState<PublisherSort>("popularity");
  const [coreOrder, setCoreOrder] = useState<"category" | "alphabetical">(
    "category",
  );
  const flatAll =
    pluginsPage && pluginFilter === "all" && !publisherCatalogEnabled;
  const coreView = pluginsPage && pluginFilter === "core";
  const [installedOrder, setInstalledOrder] = useState<
    "category" | "alphabetical"
  >("alphabetical");
  const installedView = pluginsPage && pluginFilter === "installed";
  const marketplaceView = pluginsPage && pluginFilter === "marketplace";
  const openMarketplace = () => onPluginTabChange?.("marketplace");
  const sortingCore = coreView || flatAll;
  const pluginOrder = sortingCore ? coreOrder : installedOrder;
  const alphabetical =
    (sortingCore || installedView) && pluginOrder === "alphabetical";
  const intro = publisherCategory
    ? {
        title: pluginCategoryLabel(publisherCategory),
        description: pluginCategory(publisherCategory).description,
      }
    : coreView
      ? {
          title: "Core",
          description: "Explore the plugins that come with Buzz.",
        }
      : installedView
        ? {
            title: "Your plugins",
            description: "Manage your plugins and check for updates.",
          }
        : marketplaceView
          ? {
              title: marketplaceTitle,
              description: "Discover plugins built by the Buzz community.",
            }
          : undefined;
  const pluginSearch = useRef<HTMLElement>(null);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  useLayoutEffect(() => {
    if (searchOpen) pluginSearch.current?.focus();
  }, [searchOpen]);
  const [currentPluginQuery, setCurrentPluginQuery] = coreView
    ? coreSearch
    : browseActive
      ? marketplaceSearch
      : installedSearch;
  const [marketplaceQuery] = marketplaceSearch;
  const searchExpanded = searchOpen || currentPluginQuery.length > 0;
  const pluginSearchField = (
    <SearchField
      inputRef={pluginSearch}
      onFocus={() => {
        if (pluginsPage) setSearchOpen(true);
      }}
      onBlur={() => setSearchOpen(false)}
      onKeyDown={(event) => {
        if (
          !pluginsPage ||
          event.key !== "Escape" ||
          currentPluginQuery ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        setSearchOpen(false);
        requestAnimationFrame(() => searchTrigger.current?.focus());
      }}
      label="Search plugins"
      placeholder="Search plugins…"
      value={currentPluginQuery}
      onValueChange={setCurrentPluginQuery}
    />
  );
  const showPluginBack = !!publisherCategory || coreView || marketplaceView;
  const pluginSortControl = (
    <Select
      label={sortingCore ? "Core order" : "Your plugins order"}
      variant="compact"
      appearance="subtle"
      size="md"
      align="end"
      value={pluginOrder}
      groups={pluginOrders}
      onValueChange={(value) => {
        if (value === "category" || value === "alphabetical")
          (sortingCore ? setCoreOrder : setInstalledOrder)(value);
      }}
    />
  );
  const browseSortControl = (
    <Select
      label="Explore order"
      variant="compact"
      appearance="subtle"
      size="md"
      align="end"
      value={browseOrder}
      groups={browseOrders}
      onValueChange={(value) => {
        const order = browseOrders[0].options.find(
          (option) => option.value === value,
        );
        if (order) setBrowseOrder(order.value);
      }}
    />
  );
  // Categories hide search and leave the All query intact for Back.
  const pluginFiltersActive =
    !publisherCategory && currentPluginQuery.trim() !== "";
  const publisherOnly = marketplaceView && !pluginFiltersActive;
  const showBrowseRows = !pluginsPage || pluginFiltersActive || flatAll;
  const reducedMotion = useReducedMotion();
  const pluginsVisited = visited.has("plugins");
  const pluginInventory = useMemo(() => {
    const installed: PluginInfo[] = [];
    const bundled: PluginInfo[] = [];
    const core: PluginInfo[] = [];
    for (const plugin of catalog?.plugins ?? []) {
      const inInstalledTab =
        (pluginsPage ? tabPlacements.get(plugin.manifest.id) : undefined) ??
        belongsToYourPlugins(plugin);
      (inInstalledTab ? installed : bundled).push(plugin);
      if (plugin.source === "bundled" && listedPlugin(plugin))
        core.push(plugin);
    }
    return { installed, bundled, core };
  }, [catalog?.plugins, pluginsPage, tabPlacements]);
  const imports = plugins.imports;
  const updateChecks = useMemo(
    () => sharedPluginUpdateChecks(imports),
    [imports],
  );
  const updateSnapshot = useSyncExternalStore(
    updateChecks.subscribe,
    updateChecks.snapshot,
  );
  const [pluginProduct, setPluginProduct] = useState<string>();
  const [checkout, setCheckout] = useState<PublisherMarketplaceListing>();
  const [completedSetup, setCompletedSetup] = useState<PluginSetup>();
  const [productHost, setProductHost] = useState<HTMLDivElement | null>(null);
  const productContent = useRef<HTMLDivElement>(null);
  const productOpener = useRef<HTMLElement | null>(null);
  const routedPublisherOpener = useRef<
    | {
        slug: string;
        element: HTMLElement;
      }
    | undefined
  >(undefined);
  const returningToProduct = useRef(false);
  const urlLink =
    linkedPlugin && "url" in linkedPlugin ? linkedPlugin : undefined;
  const showCategories =
    pluginsPage &&
    activePluginTab === "all" &&
    !pluginFiltersActive &&
    !publisherCategory;
  const marketplacePreview = showCategories && !flatAll;
  const showRecommendationMetadata =
    browseActive &&
    managed?.status === "ready" &&
    managed.plugins.some(
      (entry) => "url" in entry && offeredManaged(entry, managed.source),
    );
  const hasInstalledReleases =
    pluginsPage &&
    pluginInventory.installed.some(
      ({ updateSource }) => updateSource && "url" in updateSource,
    );
  const localPublisher = usePublisherCatalog(
    !linkedDetails &&
      publisherCatalogEnabled &&
      selected === "plugins" &&
      (showRecommendationMetadata ||
        ((browseActive || hasInstalledReleases) && !!onMarketplaceRoute) ||
        !!urlLink ||
        !!pluginProduct?.match(/^(?:publisher|recommended):/)),
  );
  const publisherCatalog = linkedDetails?.publisher ?? localPublisher;
  const installedUpdates = useInstalledPluginUpdates({
    productHost: linkedDetails?.container ?? productHost,
    plugins,
    catalog,
    managed,
    requests: installRequests,
    publisher: publisherCatalog,
    checkPackages: !!(
      hasInstalledReleases &&
      publisherCatalogEnabled &&
      onMarketplaceRoute &&
      imports &&
      installRequests
    ),
    active: installedView && selected === "plugins",
    busy,
    updateSnapshot,
    view:
      pluginsPage && selected === "plugins"
        ? (pluginProduct ?? pluginFilter)
        : undefined,
  });
  // Count the full inventory even while browsing All or searching Your plugins.
  const installedUpdateIds = useMemo(() => {
    const ids = new Set<string>();
    if (!pluginsPage || !imports) return ids;
    for (const plugin of pluginInventory.installed) {
      if (!listedPlugin(plugin)) continue;
      const id = plugin.manifest.id;
      const policy = managedBy(managed, id);
      if (
        policy
          ? policy.entry.state === "outdated"
          : installedUpdates.updates.has(id) ||
            pluginUpdateAvailable(updateSnapshot, plugin)
      )
        ids.add(id);
    }
    return ids;
  }, [
    pluginsPage,
    imports,
    pluginInventory.installed,
    installedUpdates.updates,
    managed,
    updateSnapshot,
  ]);
  const updateCount = installedUpdateIds.size;
  const updateSummary =
    updateCount === 1 ? "1 update" : `${updateCount} updates`;
  const updateLabel = updateCount
    ? `${updateSummary} available`
    : "Plugins are up to date";
  const installedIds = useMemo(() => {
    const ids = new Set<string>();
    if (!showPluginBack) return ids;
    for (const plugin of catalog?.plugins ?? []) {
      if (listedPlugin(plugin) && belongsToYourPlugins(plugin))
        ids.add(plugin.manifest.id);
    }
    return ids;
  }, [showPluginBack, catalog?.plugins]);
  function previewStatus(plugin: PluginInfo) {
    const running = activation[plugin.manifest.id];
    if (
      plugin.error ||
      (running?.revision === plugin.revision && running.error)
    )
      return "Failed";
    if (!plugin.enabled) return "Disabled";
    if (externalPluginsPaused && plugin.source === "external") return "Paused";
  }
  const recent = useRecentInstalls(
    selected === "plugins" && showPluginBack && catalog
      ? JSON.stringify([catalog.profile, pluginFilter, publisherCategory])
      : undefined,
    installedIds,
  );
  const excludedIds = useMemo(() => {
    const ids = new Set<string>();
    if (!pluginFiltersActive) {
      for (const id of installedIds) if (!recent.has(id)) ids.add(id);
    }
    return ids;
  }, [installedIds, recent, pluginFiltersActive]);
  const pluginGroups = useMemo(() => {
    if (
      !pluginsVisited ||
      (browseActive &&
        (!showBrowseRows || (pluginsPage && pluginFilter === "marketplace")))
    )
      return EMPTY_PLUGIN_GROUPS;
    const query = currentPluginQuery.trim().toLowerCase();
    const searchingCore =
      pluginsPage && (pluginFilter === "all" || pluginFilter === "core");
    const matches = (
      searchingCore
        ? pluginInventory.core
        : browseActive
          ? pluginInventory.bundled
          : pluginInventory.installed
    ).filter(
      ({ manifest }) =>
        !(coreView && excludedIds.has(manifest.id)) &&
        [
          manifest.name,
          manifest.id,
          manifest.description,
          ...(searchingCore
            ? [
                "Core",
                "Bundled",
                pluginCategoryLabel(manifest.discovery?.category ?? "other"),
              ]
            : []),
          ...(manifest.discovery?.tags ?? []),
        ].some((value) => value?.toLowerCase().includes(query)),
    );
    if (pluginsPage && pluginFilter === "all" && !flatAll) {
      const plugins = matches.filter(listedPlugin).sort(compareCore);
      return plugins.length ? [{ id: "core", label: "Core", plugins }] : [];
    }
    if (flatAll && !alphabetical) {
      const categories = groupPlugins(matches, { core: true });
      return query
        ? categories
        : categories.sort(
            (a, b) =>
              categoryRank(b.id, b.plugins.length) -
              categoryRank(a.id, a.plugins.length),
          );
    }
    if (!installedView && !alphabetical)
      return groupPlugins(matches, { core: searchingCore });
    const installed: PluginInfo[] = [];
    const core: PluginInfo[] = [];
    for (const plugin of matches) {
      if (!listedPlugin(plugin)) continue;
      (plugin.source === "bundled" ? core : installed).push(plugin);
    }
    const groups: PluginGroup[] = [
      { id: "installed", label: "Added by you", plugins: installed },
      { id: "core", label: installedView ? "Core" : "", plugins: core },
    ];
    for (const group of groups) {
      if (!alphabetical)
        group.categories = groupPlugins(group.plugins, {
          core: group.id === "core",
          updateIds: installedUpdateIds,
        });
      else
        group.plugins.sort(
          (a, b) =>
            Number(installedUpdateIds.has(b.manifest.id)) -
              Number(installedUpdateIds.has(a.manifest.id)) ||
            a.manifest.name.localeCompare(b.manifest.name, undefined, {
              sensitivity: "base",
              numeric: true,
            }),
        );
    }
    return groups.filter(({ plugins }) => plugins.length);
  }, [
    flatAll,
    coreView,
    excludedIds,
    installedView,
    installedUpdateIds,
    pluginsVisited,
    pluginsPage,
    alphabetical,
    pluginInventory,
    pluginFilter,
    browseActive,
    showBrowseRows,
    currentPluginQuery,
  ]);
  const listMotion = {
    layout: reducedMotion ? (false as const) : ("position" as const),
    layoutDependency: pluginGroups,
    initial: reducedMotion ? (false as const) : { opacity: 0, y: 8 },
    animate: { opacity: 1, y: 0 },
    ...(reducedMotion ? {} : { exit: { opacity: 0 } }),
    transition: {
      duration: reducedMotion ? 0 : 0.16,
      layout: { type: "spring" as const, stiffness: 420, damping: 38 },
    },
  };
  const layoutMotion = {
    layout: listMotion.layout,
    layoutDependency: listMotion.layoutDependency,
    transition: listMotion.transition,
  };
  const [selectedPluginId, setSelectedPluginId] = useState<string>();
  const shownPluginId = useRef(selectedPluginId);
  shownPluginId.current = selectedPluginId;
  const addressedPlugin = useRef(false);
  // Set while Settings dismisses its own visit: the visit it lands on keeps
  // what is shown rather than what it last showed.
  const closingVisit = useRef(false);
  // Open in Buzz and a finished install can call back after the visit changed.
  const currentNavigation = useRef(navigation);
  useLayoutEffect(() => {
    currentNavigation.current = navigation;
  }, [navigation]);
  const requestedPluginId =
    navigation?.target.kind === "settings"
      ? navigation.target.pluginId
      : undefined;
  // A link's credential slot is shown once per visit, never on Back/Forward.
  const [revealSecret, setRevealSecret] = useState<string>();
  const revealedVisit = useRef<string>(undefined);
  const requestedSecret =
    navigation?.target.kind === "settings"
      ? navigation.target.secretSlot
      : undefined;
  useEffect(() => {
    const visit = navigation?.entryId;
    if (!requestedSecret || !visit || revealedVisit.current === visit) return;
    revealedVisit.current = visit;
    if (!navigation.traversal) setRevealSecret(requestedSecret);
  }, [navigation, requestedSecret]);
  useEffect(() => {
    if (
      selected !== "plugins" ||
      requestedSection !== "plugins" ||
      !navigation?.entryId
    )
      return;
    const leftAddressed = addressedPlugin.current;
    const closed = closingVisit.current;
    addressedPlugin.current = !!requestedPluginId;
    closingVisit.current = false;
    if (requestedPluginId) setSelectedPluginId(requestedPluginId);
    else if (navigation.traversal && !closed) {
      const shown = navigation.position(PLUGIN_DETAILS);
      setSelectedPluginId(typeof shown === "string" ? shown : undefined);
    } else {
      // A visit records what it starts with; addressed details don't carry over.
      const shown = leftAddressed ? undefined : shownPluginId.current;
      setSelectedPluginId(shown);
      navigation.savePosition(PLUGIN_DETAILS, shown ?? null);
    }
  }, [requestedPluginId, requestedSection, navigation, selected]);
  const clearRevealSecret = useCallback(() => setRevealSecret(undefined), []);
  // A storefront listing can describe this link only if it refers to the exact release.
  const linkedListing =
    urlLink &&
    publisherCatalog.listings?.find((listing) =>
      matchesPublisherRelease(listing, urlLink),
    );
  const waitingForLinkedListing =
    pluginsPage &&
    !!urlLink &&
    publisherCatalogEnabled &&
    !publisherCatalog.unavailable &&
    !publisherCatalog.listings;
  const matchingRecommendations = searchManagedPlugins(
    plugins.imports && browseActive ? managed : undefined,
    publisherCatalog.listings,
    marketplaceQuery,
  );
  const openPluginProduct = useCallback(
    (key: string, trigger?: HTMLElement | null) => {
      returningToProduct.current = false;
      const element = trigger ?? document.activeElement;
      productOpener.current =
        element instanceof HTMLElement &&
        element !== document.body &&
        !element.closest('[aria-modal="true"]')
          ? element
          : null;
      setCheckout(undefined);
      setCompletedSetup(undefined);
      setPluginProduct(key);
    },
    [],
  );
  const installedById = new Map(
    catalog?.plugins.map((plugin) => [plugin.manifest.id, plugin]),
  );
  const recommendations =
    plugins.imports && managed?.status === "ready"
      ? managed.plugins.filter(
          (entry) =>
            offeredManaged(entry, managed.source) ||
            (entry.install !== "manual" && installedById.has(entry.id)),
        )
      : [];
  const sectionCore = publisherCategory
    ? pluginInventory.core.filter(
        ({ manifest }) =>
          pluginCategory(manifest.discovery?.category).id === publisherCategory,
      )
    : coreView
      ? pluginInventory.core
      : [];
  const categoryCore = publisherCategory
    ? sectionCore
        .filter(({ manifest }) => !excludedIds.has(manifest.id))
        .sort(compareCore)
    : [];
  const sectionIds = new Set(sectionCore.map(({ manifest }) => manifest.id));
  if (publisherCategory || marketplaceView) {
    for (const listing of publisherCatalog.listings ?? []) {
      if (
        !publisherCategory ||
        (listing.category || "other") === publisherCategory
      )
        sectionIds.add(listing.artifact.id);
    }
    if (!publisherCategory) {
      for (const entry of recommendations) sectionIds.add(entry.id);
    }
  }
  const previewPlugins = (catalog?.plugins ?? [])
    .filter(
      ({ manifest }) =>
        !pluginFiltersActive &&
        installedIds.has(manifest.id) &&
        sectionIds.has(manifest.id),
    )
    .sort(
      (a, b) =>
        (recent.get(a.manifest.id) ?? 0) - (recent.get(b.manifest.id) ?? 0) ||
        Number(b.source === "bundled") - Number(a.source === "bundled") ||
        compareCore(a, b),
    );
  const previewIds = new Set(previewPlugins.map(({ manifest }) => manifest.id));
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const previewSection =
    selected === "plugins" && previewPlugins.length > 0
      ? JSON.stringify([catalog?.profile, pluginFilter, publisherCategory])
      : null;
  const [openPreviewSection, setOpenPreviewSection] = useState<string | null>(
    null,
  );
  if (openPreviewSection && openPreviewSection !== previewSection)
    setOpenPreviewSection(null);
  const previewOpen = !!previewSection && openPreviewSection === previewSection;
  const recommendationRows =
    showBrowseRows && !publisherCategory ? matchingRecommendations : [];
  const installCounts = usePublisherInstallCounts(
    publisherCatalogEnabled &&
      selected === "plugins" &&
      !!onMarketplaceRoute &&
      !publisherSlug &&
      (browseActive || (pluginsPage && activePluginTab === "installed")),
    browseOrder,
  );
  const installedListing = (plugin: PluginInfo) =>
    installedUpdates.matched.get(plugin.manifest.id);
  const pluginCard = (plugin: PluginInfo) => {
    const { manifest } = plugin;
    const bundled = plugin.source === "bundled";
    const listing = pluginsPage ? installedListing(plugin) : undefined;
    const row = listing && publisherRow(listing, installCounts);
    const metadata = row?.metadata ?? [
      pluginCategoryLabel(manifest.discovery?.category || "other"),
    ];
    if (previewIds.has(manifest.id)) metadata.unshift("Installed");
    if (bundled) metadata.push("Bundled", "By Buzz");
    else {
      if (!row) {
        const installs = formatInstallCount(installCounts?.get(manifest.id));
        if (installs) metadata.push(installs);
        if (plugin.publisher) metadata.push(`By ${plugin.publisher}`);
      }
      const manager = managedLabel(managedBy(managed, manifest.id));
      if (manager) metadata.push(`Managed by ${manager}`);
    }
    return {
      product: `installed:${manifest.id}`,
      metadata,
      name: row?.title ?? manifest.name,
      titleAccessory: isEssential(plugin) ? <EssentialIcon /> : undefined,
      description: row?.subtitle || manifest.description,
      installed: plugin.enabled,
      showFallbackBadge: bundled,
      listing,
      previewMedia: bundled
        ? { screenshots: bundledPluginScreenshots(manifest.id) }
        : listing,
      icon: <PluginIcon plugin={plugin} />,
    };
  };
  const recommendationCards =
    marketplacePreview || publisherOnly
      ? recommendations
          .filter((entry) => !excludedIds.has(entry.id))
          .map((entry) => {
            const action =
              entry.state === "missing"
                ? "Install"
                : entry.state === "outdated" &&
                    managed?.status === "ready" &&
                    offeredManaged(entry, managed.source)
                  ? "Update"
                  : "Manage";
            // Manage describes the installed copy. Install and Update must
            // describe the exact package offered by the policy.
            const installed =
              action === "Manage" && installedById.get(entry.id);
            const listing = managedPluginListing(
              entry,
              publisherCatalog.listings,
            );
            const card = installed
              ? pluginCard(installed)
              : {
                  product: `recommended:${entry.id}`,
                  name: listing?.name ?? entry.id,
                  description: listing?.tagline || listing?.description,
                  listing,
                  icon: <PluginListingIcon logo={listing?.logo} />,
                };
            return {
              ...card,
              id: entry.id,
              // The installed manifest can have a different display name.
              sortName: listing?.name ?? entry.id,
              inPreview: previewIds.has(entry.id),
              installed: installedById.has(entry.id),
              rowAction: pluginRowAction(
                action,
                card.name,
                (event) => openPluginProduct(card.product, event.currentTarget),
                busy,
              ),
            };
          })
      : [];
  const splitMarketplace =
    marketplaceView &&
    (recommendationCards.length > 0 || recommendationRows.length > 0);
  const coreCards = marketplacePreview
    ? pluginInventory.core
        .map((plugin) => ({
          ...pluginCard(plugin),
          sourceLabel: "Core",
          id: plugin.manifest.id,
          category: pluginCategory(plugin.manifest.discovery?.category).id,

          installed: plugin.enabled || isRequiredPlugin(plugin),
          essential: isEssential(plugin),
        }))
        .sort(
          (a, b) =>
            Number(b.essential) - Number(a.essential) || compareDiscovery(a, b),
        )
    : [];
  const pluginSection = useRef<HTMLElement>(null);
  const shelfSize = useShelfSize(pluginSection, marketplacePreview);
  const featured = new Set<string>();
  const bundledCards = shelfPicks(coreCards, featured, shelfSize);
  const recommendedIds = new Set(recommendationCards.map((card) => card.id));
  const publisherCards: DiscoveryCard[] = marketplacePreview
    ? sortPublisherListings(
        [...(publisherCatalog.listings ?? [])],
        "popularity",
        installCounts,
      ).map((listing) => ({
        id: listing.artifact.id,
        category: listing.category,
        name: listing.name,
        installed: installedById.has(listing.artifact.id),
        sourceLabel: marketplaceTitle,
        product: `publisher:${listing.slug}`,
        description: listing.tagline,
        listing,
        icon: <PluginListingIcon logo={listing.logo} />,
      }))
    : [];
  const publisherPicks = marketplacePreview
    ? shelfPicks(
        [
          ...recommendationCards,
          ...publisherCards.filter((card) => !recommendedIds.has(card.id)),
        ],
        featured,
        shelfSize,
      )
    : [];
  const openPreview = (product: string, trigger: HTMLButtonElement) => {
    if (product.startsWith("publisher:") && onMarketplaceRoute) {
      const slug = product.slice("publisher:".length);
      routedPublisherOpener.current = { slug, element: trigger };
      onMarketplaceRoute(slug);
    } else openPluginProduct(product, trigger);
  };
  const categoryShelves = marketplacePreview && onMarketplaceCategory && (
    <CategoryShelves
      cards={[...coreCards, ...publisherCards]}
      featured={featured}
      previewLimit={shelfSize}
      onOpen={openPreview}
      installCounts={installCounts}
      onBrowse={onMarketplaceCategory}
    />
  );
  const coreShelf = marketplacePreview && pluginInventory.core.length > 0 && (
    <PluginShelf
      title="Core"
      description="Explore the plugins that come with Buzz."
      titleClassName={shelfStyles.coreTitle}
      onShowMore={() => onPluginTabChange?.("core")}
      count={pluginInventory.core.length}
      cards={bundledCards}
      onOpen={openPluginProduct}
    />
  );
  const showPublisherCatalog =
    selected === "plugins" && publisherCatalogEnabled && !!onMarketplaceRoute;
  const sectionComplete =
    previewSection &&
    (coreView || !showPublisherCatalog || publisherCatalog.listings) &&
    [...sectionIds].every((id) => excludedIds.has(id));
  const addressedProduct = !pluginsPage
    ? undefined
    : publisherSlug || linkedListing
      ? `publisher:${publisherSlug || linkedListing?.slug}`
      : requestedPluginId
        ? `installed:${requestedPluginId}`
        : undefined;
  const previousAddressedProduct = useRef<string | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new visit can reopen the same product.
  useLayoutEffect(() => {
    const previous = previousAddressedProduct.current;
    previousAddressedProduct.current = addressedProduct;
    if (addressedProduct) {
      const opener = routedPublisherOpener.current;
      routedPublisherOpener.current = undefined;
      openPluginProduct(
        addressedProduct,
        opener && addressedProduct === `publisher:${opener.slug}`
          ? opener.element
          : undefined,
      );
    } else if (previous) {
      setPluginProduct((current) =>
        current === previous ? undefined : current,
      );
      setCheckout(undefined);
      setCompletedSetup(undefined);
    }
  }, [addressedProduct, navigation?.entryId, openPluginProduct]);
  const closePluginProduct = () => {
    setCheckout(undefined);
    setCompletedSetup(undefined);
    setPluginProduct(undefined);
    setReviewPluginId(undefined);
    if (pluginProduct === addressedProduct) {
      if (requestedPluginId) onPluginDetailsClosed?.();
      else onMarketplaceClosed?.();
    }
  };
  const showPluginDetails = (
    id: string | undefined,
    trigger?: HTMLButtonElement | null,
  ) => {
    if (pluginsPage && id) {
      openPluginProduct(`installed:${id}`, trigger);
      return;
    }
    setSelectedPluginId(id);
    currentNavigation.current?.savePosition(PLUGIN_DETAILS, id ?? null);
  };
  const [reviewPluginId, setReviewPluginId] = useState<string>();
  const [pluginImportActions, setPluginImportActions] =
    useState<HTMLSpanElement | null>(null);
  const pluginTrigger = useRef<HTMLButtonElement>(null);
  const restorePluginFocus = useRef(false);
  const pluginTabControl = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only changing catalogs moves focus and scroll. Product visits overlay the same list.
  useLayoutEffect(() => {
    if (!pluginsPage) return;
    if (detailElement.current) detailElement.current.scrollTop = 0;
    if (!pluginTabControl.current?.contains(document.activeElement))
      pluginSection.current?.focus({ preventScroll: true });
  }, [pluginsPage, activePluginTab, publisherCategory]);
  // The visit can arrive after the catalog mounts. A product overlay has no
  // saved offset of its own and should leave the underlying list in place.
  useLayoutEffect(() => {
    if (!pluginsPage || !navigation?.traversal || !detailElement.current)
      return;
    const saved = navigation.position(PLUGIN_SCROLL);
    if (typeof saved === "number") detailElement.current.scrollTop = saved;
  }, [pluginsPage, navigation]);
  const layout = useRef<HTMLDivElement>(null);
  const setPluginLayout = useCallback(
    (element: HTMLDivElement | null) => {
      layout.current = element;
      if (pluginsPage) setProductHost(element);
    },
    [pluginsPage],
  );
  const detailsClose = useRef<HTMLButtonElement>(null);
  const detailFocusTarget = () => detailsClose.current;
  // Opening or closing details can resize the catalog column and reflow rows
  // above the chosen one. Browser scroll anchoring does not reliably hold it
  // (it can jump on close), so keep the chosen row where the user saw it.
  const heldPluginRow = useRef<{ row: Element; top: number }>(undefined);
  const holdPluginRow = (row: Element | null) => {
    heldPluginRow.current = row
      ? { row, top: row.getBoundingClientRect().top }
      : undefined;
  };
  const selectedPlugin = catalog?.plugins.find(
    (plugin) => plugin.manifest.id === selectedPluginId,
  );
  const showingDetails =
    !pluginsPage && selected === "plugins" && !!selectedPlugin;
  const visibleReturn = (target: HTMLElement | null) =>
    covered(pluginSection.current) ? (detailFocusTarget() ?? target) : target;
  useEffect(() => {
    if (selected !== "plugins") {
      setSelectedPluginId(undefined);
      addressedPlugin.current = closingVisit.current = false;
    }
  }, [selected]);
  useEffect(() => {
    const element = layout.current;
    if (!showingDetails || !element) return;
    // Resizing can hide the focused catalog control; keep focus in details.
    // A hidden control's focus falls back to a container: the page, or the
    // Settings modal that hosts this layout.
    const observer = new ResizeObserver(() => {
      const active = document.activeElement;
      const close = detailsClose.current;
      const details = close?.closest("aside");
      if (
        covered(pluginSection.current) &&
        active &&
        (active.contains(element) ||
          (element.contains(active) && !details?.contains(active)))
      )
        close?.focus({ preventScroll: true });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [showingDetails]);
  useEffect(() => {
    if (selectedPluginId && catalog && !selectedPlugin) {
      pluginSection.current?.focus();
      setSelectedPluginId(undefined);
      navigation?.savePosition(PLUGIN_DETAILS, null);
    }
  }, [catalog, navigation, selectedPlugin, selectedPluginId]);
  const closePluginImport = () => {
    // "Open in Buzz" and "Open plugin" show their plugin before this dismissal
    // lands. An install finishing after Back closes nothing.
    if (
      navigation?.target.kind === "settings" &&
      navigation.target.pluginImport &&
      navigation.entryId === currentNavigation.current?.entryId
    )
      closingVisit.current = true;
    onPluginImportClosed?.();
  };
  const pluginRow = (id: string) =>
    [
      ...(pluginSection.current?.querySelectorAll<HTMLButtonElement>(
        "button[data-plugin-id]",
      ) ?? []),
    ].find((button) => button.dataset.pluginId === id) ?? null;
  const openInstalledPlugin = (id: string) => {
    if (pluginsPage && exploringPlugins && onInstalledRoute) {
      onInstalledRoute(id);
      return;
    }
    if (!pluginsPage) setLocalPluginFilter("installed");
    pluginTrigger.current = pluginRow(id);
    setActivationAttempt(undefined);
    showPluginDetails(id, pluginTrigger.current);
  };
  const closePluginDetails = () => {
    holdPluginRow(pluginTrigger.current);
    restorePluginFocus.current = true;
    setReviewPluginId(undefined);
    showPluginDetails(undefined);
    if (requestedPluginId) {
      closingVisit.current = true;
      onPluginDetailsClosed?.();
    }
  };
  useLayoutEffect(() => {
    const held = heldPluginRow.current;
    heldPluginRow.current = undefined;
    const port = held?.row.isConnected && scrollport(held.row);
    // Whole pixels: WebKit truncates a fractional scrollTop, so a sub-pixel
    // drift left after its own anchoring would otherwise move the row by 1px.
    const shift =
      held && port
        ? Math.round(held.row.getBoundingClientRect().top - held.top)
        : 0;
    if (port && shift) port.scrollTop += shift;
  });
  useLayoutEffect(() => {
    if (!selectedPlugin && restorePluginFocus.current) {
      restorePluginFocus.current = false;
      const visible = pluginGroups.some((group) =>
        group.plugins.some(
          (plugin) =>
            plugin.manifest.id === pluginTrigger.current?.dataset.pluginId,
        ),
      );
      (visible ? pluginTrigger.current : pluginSection.current)?.focus({
        preventScroll: true,
      });
    }
  }, [selectedPlugin, pluginGroups]);
  const selectedRunning = selectedPlugin
    ? activation[selectedPlugin.manifest.id]
    : undefined;
  const selectedFailure = selectedPlugin
    ? (selectedPlugin.error ??
      (selectedRunning?.revision === selectedPlugin.revision
        ? selectedRunning.error
        : null))
    : null;
  // Only what the sidebar shows now: an inactive plugin registers no cards or
  // providers, and community sections need a selected community. A decision
  // provider's settings are under Decisions API.
  const pluginSections = (id: string) =>
    sections.filter((section) =>
      section.id === "decisions"
        ? decisionProviders.some((provider) => provider.pluginId === id)
        : section.id === "speech"
          ? speechProviders.some((provider) => provider.pluginId === id)
          : contributed.some(
              (card) => card.key === section.id && card.pluginId === id,
            ),
    );
  const updateControls = installedView && plugins.imports && (
    <div className="flex items-center gap-1 @max-sm:gap-0">
      <span role="status" className="text-caption text-secondary">
        {installedUpdates.checked && (
          <span className={styles.pluginUpdateResult}>
            <span className="@max-md:sr-only">{updateLabel}</span>
            <span aria-hidden="true" className="@md:hidden">
              {updateCount ? updateSummary : "No updates found"}
            </span>
          </span>
        )}
      </span>
      {installedUpdates.checkButton}
      <PluginUpdateNoticeMenu />
    </div>
  );
  function renderInstalledRow(plugin: PluginInfo) {
    const id = plugin.manifest.id;
    const {
      name,
      description,
      metadata,
      listing,
      previewMedia,
      icon,
      titleAccessory,
    } = pluginCard(plugin);
    const active = id === selectedPluginId;
    const access = pluginAccess(plugin);
    const accessReason = restrictedPlugin(plugin)
      ? accessMessage(plugin, access)
      : null;
    const running = activation[id];
    const failure =
      plugin.error ??
      (running?.revision === plugin.revision ? running.error : null);
    const offer = installedUpdates.updates.get(id);
    const updateAvailable = installedView
      ? installedUpdateIds.has(id)
      : !!plugins.imports &&
        !managedBy(managed, id) &&
        pluginUpdateAvailable(updateSnapshot, plugin);
    return (
      <>
        <PluginListingRow
          buttonProps={{
            ref: active
              ? (target) => {
                  if (target) pluginTrigger.current = target;
                }
              : undefined,
            "data-plugin-id": id,
            "data-enabled": plugin.enabled,
            "aria-description": [description, metadata.join(", ")]
              .filter(Boolean)
              .join(" "),
            "aria-expanded": pluginsPage
              ? pluginProduct === `installed:${id}`
              : active,
            "aria-controls":
              !pluginsPage && active ? "plugin-details" : undefined,
          }}
          label={`View ${name} details`}
          onOpen={(event) => {
            pluginTrigger.current = event.currentTarget;
            holdPluginRow(event.currentTarget);
            if (!active) setActivationAttempt(undefined);
            showPluginDetails(
              !pluginsPage && active ? undefined : id,
              event.currentTarget,
            );
          }}
          logo={plugin.source === "bundled" ? undefined : listing?.logo}
          media={listing}
          previewMedia={pluginsPage ? previewMedia : undefined}
          fallbackIcon={icon}
          title={name}
          titleAccessory={
            plugin.source === "bundled" && (
              <>
                <CheckCircleIcon
                  size={14}
                  strokeWidth={2.5}
                  aria-hidden="true"
                />
                {titleAccessory}
              </>
            )
          }
          subtitle={description}
          metadata={metadata}
          action={
            <>
              {plugin.enabled && accessReason && (
                <span className="text-caption text-muted self-center">
                  {access === "checking" ? "Checking…" : "Unavailable"}
                </span>
              )}
              {updateAvailable ? (
                <Tooltip content={null} open={false} disableHoverablePopup>
                  <Button
                    size="sm"
                    variant="prominent"
                    disabled={busy || (!!offer && installedUpdates.disabled)}
                    aria-label={`Update ${name}`}
                    onClick={(event) => {
                      setActivationAttempt(undefined);
                      if (offer)
                        return installedUpdates.review(
                          offer,
                          event.currentTarget,
                        );
                      holdPluginRow(event.currentTarget);
                      showPluginDetails(id, event.currentTarget);
                      setReviewPluginId(id);
                    }}
                  >
                    Update
                  </Button>
                </Tooltip>
              ) : isRequiredPlugin(plugin) ? (
                <Button variant="outline" size="sm" disabled>
                  Required
                </Button>
              ) : (
                <Tooltip
                  content={accessReason}
                  {...(accessReason ? {} : { open: false })}
                  disableHoverablePopup
                >
                  <Button
                    variant={
                      plugin.enabled
                        ? "subtle"
                        : accessReason
                          ? "outline"
                          : "prominent"
                    }
                    size="sm"
                    aria-label={`${pluginActionLabel(plugin, access)} ${name}`}
                    disabled={pluginToggleDisabled(plugin, access, busy)}
                    loading={
                      !plugin.enabled &&
                      restrictedPlugin(plugin) &&
                      access === "checking"
                    }
                    aria-describedby={
                      accessReason ? `plugin-access-${id}` : undefined
                    }
                    focusableWhenDisabled
                    onClick={(event) => {
                      if (!pluginsPage && plugin.source === "bundled")
                        focusedToggle.current = {
                          plugin,
                          button: event.currentTarget,
                        };
                      togglePlugin(plugin);
                    }}
                  >
                    {pluginActionLabel(plugin, access)}
                  </Button>
                </Tooltip>
              )}
            </>
          }
        />
        {accessReason && (
          <p id={`plugin-access-${id}`} className="sr-only">
            {accessReason}
          </p>
        )}
        {failure && (
          <p className={`${styles.pluginRowError} error text-body-sm`}>
            {failure}
          </p>
        )}
        <PluginUpdateFailure
          pluginId={id}
          className={styles.pluginRowStatus}
          returnFocus={() =>
            Array.from(
              pluginSection.current?.querySelectorAll<HTMLElement>(
                "[data-plugin-id]",
              ) ?? [],
            ).find((row) => row.dataset.pluginId === id)
          }
        />
      </>
    );
  }
  const renderPluginGroup = (
    group: PluginGroup,
    parent?: string,
  ): ReactNode => {
    const CategoryIcon = pluginCategoryIcon(group.id);
    const key = parent ? `${parent}-${group.id}` : group.id;
    const heading = `plugin-category-${key}`;
    const updates = group.id === "installed" ? installedUpdates : undefined;
    const openCategory =
      flatAll && !publisherCategory && !alphabetical && onMarketplaceCategory
        ? () => onMarketplaceCategory(group.id)
        : undefined;
    const title = (
      <span
        className={
          updates?.checked
            ? `${styles.pluginCategoryTitle} @max-[22rem]:sr-only`
            : styles.pluginCategoryTitle
        }
      >
        <span
          className={group.id === "core" ? shelfStyles.coreTitle : undefined}
        >
          {group.label}
        </span>
        <span className={styles.pluginCount}>
          {group.plugins.length}
          <span className="sr-only">
            {group.plugins.length === 1 ? " plugin" : " plugins"}
          </span>
        </span>
      </span>
    );
    const header =
      parent && group.label ? (
        <InlineHeader
          flush={pluginsPage}
          level={4}
          id={heading}
          title={group.label}
        />
      ) : (
        group.label && (
          <InlineHeader
            flush={pluginsPage}
            size="large"
            id={heading}
            actions={updates && updateControls}
            icon={
              sortingCore ||
              installedView ||
              group.id === "core" ? undefined : (
                <CategoryIcon size={18} />
              )
            }
            title={
              openCategory ? (
                <button
                  type="button"
                  className={styles.pluginCategoryLink}
                  onClick={openCategory}
                >
                  {title}
                </button>
              ) : (
                title
              )
            }
          />
        )
      );
    if (group.categories) {
      return (
        <PluginListEntry {...listMotion} key={key}>
          <section aria-labelledby={heading}>
            {header}
            {updates?.status}
            <div className="grid gap-6">
              {group.categories.map((category) =>
                renderPluginGroup(category, group.id),
              )}
            </div>
          </section>
        </PluginListEntry>
      );
    }
    const rowMotion =
      installedUpdates.checking && (parent ?? group.id) === "installed"
        ? { ...listMotion, animate: { ...listMotion.animate, opacity: 0.5 } }
        : listMotion;
    return (
      <PluginListEntry {...listMotion} key={key}>
        <PluginRows
          labelledBy={group.label ? heading : undefined}
          layout={pluginsPage ? "plain" : "rows"}
          header={header}
          notice={updates?.status}
        >
          <AnimatePresence initial={false} mode="popLayout" propagate>
            {group.plugins.map((plugin) => (
              <PluginListEntry key={plugin.manifest.id} {...rowMotion}>
                {renderInstalledRow(plugin)}
              </PluginListEntry>
            ))}
          </AnimatePresence>
        </PluginRows>
      </PluginListEntry>
    );
  };
  // The current community supplies the profile shown on the identity card.
  const relay = useSyncExternalStore(
    communities.relay.subscribe,
    communities.relay.snapshot,
  );
  const authorizePluginGit = useCallback(
    async (repository: string) => {
      const connection = communities.relay.snapshot();
      return connection.status === "ready"
        ? ((await connection.session.authorizeGit?.(repository)) ?? null)
        : null;
    },
    [communities.relay],
  );
  // Keep announcements outside filtered rows and the covered narrow catalog.
  const announcement = (
    <div
      role={selected === "plugins" ? "alert" : undefined}
      className="sr-only"
    >
      {selected === "plugins" && activationFailure && attemptedPlugin
        ? `${attemptedPlugin.manifest.name}: ${activationFailure}`
        : selected === "plugins" && selectedFailure && selectedPlugin
          ? `${selectedPlugin.manifest.name}: ${selectedFailure}`
          : null}
    </div>
  );
  const renderPluginDetails = (
    plugin: PluginInfo,
    catalog: Catalog,
    close: () => void,
    inDialog = false,
  ) => {
    const id = plugin.manifest.id;
    const running = activation[id];
    const listing = inDialog ? installedListing(plugin) : undefined;
    const instructions =
      listing && listing.artifact.sha256 === plugin.revision
        ? listing
        : undefined;
    return (
      <PluginDetails
        key={`${id}:${requestedPluginId ? navigation?.entryId : ""}`}
        plugin={plugin}
        credentials={credentials}
        viewer={viewer}
        revealSecret={requestedPluginId === id ? revealSecret : undefined}
        onSecretRevealed={clearRevealSecret}
        listing={listing}
        setup={
          instructions?.setup?.length
            ? pluginSetup(id, instructions)
            : undefined
        }
        installedUpdates={installedUpdates}
        inDialog={inDialog}
        openUpdateSettings={requestedPluginId === id}
        managed={managedBy(managed, id)}
        catalog={catalog}
        initialUpdateAvailable={
          !managedBy(managed, id) &&
          pluginUpdateAvailable(updateSnapshot, plugin)
        }
        updateChecks={updateChecks}
        authorizeGit={authorizePluginGit}
        reviewRequested={reviewPluginId === id}
        onReviewHandled={() => setReviewPluginId(undefined)}
        holdReview={installRequests?.holdReview}
        failure={
          plugin.error ??
          (running?.revision === plugin.revision ? running.error : null)
        }
        retryable={canRetryPlugin(plugin, running, !!externalPluginsPaused)}
        busy={busy}
        access={pluginAccess(plugin)}
        onCheckAccess={() => adminAccess?.retry(id)}
        plugins={plugins}
        onToggle={() => togglePlugin(plugin)}
        close={detailsClose}
        onClose={close}
        sections={pluginSections(id)}
        openSection={openSection}
      />
    );
  };
  if (linkedDetails) {
    const plugin = installedById.get(linkedDetails.id);
    return plugin && catalog ? (
      <>
        {announcement}
        {renderPluginDetails(plugin, catalog, linkedDetails.onClose, true)}
        {installedUpdates.dialog}
      </>
    ) : null;
  }
  const detail = (
    <>
      {pluginsPage && visited.has("plugins") && (
        <PanelHeader
          title={
            <PanelHeaderLabel title="Plugins" icon={<PuzzleIcon size={16} />} />
          }
          actions={
            plugins.imports && catalog ? (
              <span ref={setPluginImportActions} />
            ) : undefined
          }
        />
      )}
      <div
        ref={detailElement}
        onScroll={
          pluginsPage
            ? (event) =>
                navigation?.savePosition(
                  PLUGIN_SCROLL,
                  event.currentTarget.scrollTop,
                )
            : undefined
        }
        className={`${styles.detail} buzz-settings-page`}
        data-integrated={navigationPane || undefined}
      >
        <div hidden={selected !== "notifications"}>
          {visited.has("notifications") && (
            <NotificationSettings
              notifications={notifications}
              active={selected === "notifications"}
            />
          )}
        </div>
        <div hidden={selected !== "appearance"}>
          {visited.has("appearance") && (
            <AppearanceSettings
              appearance={appearance}
              active={selected === "appearance"}
              communities={communities}
            />
          )}
        </div>
        <div hidden={selected !== "shortcuts"}>
          {visited.has("shortcuts") && (
            <ShortcutSettings
              shortcuts={shortcuts}
              bindings={shortcutBindings}
              plugins={plugins}
            />
          )}
        </div>
        <div hidden={selected !== "agents"}>
          {visited.has("agents") && (
            <AgentSettings
              agents={agents}
              active={selected === "agents"}
              sectionPlugins={(section) =>
                sectionPlugins(
                  catalog?.plugins ?? [],
                  section,
                  externalPluginsPaused,
                )
              }
              navigation={navigation}
              onProvider={onProvider}
            />
          )}
        </div>
        {decisions && (
          <div hidden={selected !== "decisions"}>
            {visited.has("decisions") && (
              <DecisionsSettings
                decisions={decisions}
                active={() => selected === "decisions"}
                onSection={openSection}
                memberships={client.memberships}
              />
            )}
          </div>
        )}
        {speech && (
          <div hidden={selected !== "speech"}>
            {visited.has("speech") && (
              <SpeechSettings
                speech={speech}
                community={relay.status === "ready" ? relay.origin : undefined}
                active={() => selected === "speech"}
                onSection={openSection}
              />
            )}
          </div>
        )}
        <div hidden={selected !== "updates"}>
          {visited.has("updates") && (
            <UpdateSettings
              updates={updates}
              schedule={installSchedule}
              agentStorage={agents?.storage}
              onSection={openSection}
              draftsListed={pluginEnabled(configuration, DRAFTS_AND_SENT)}
              active={selected === "updates"}
            />
          )}
        </div>
        {contributed.map(
          (card) =>
            selected === card.key && (
              <OwnedContribution key={card.key} entry={card} registry={cards}>
                {(entry, active) => {
                  const Card = entry.component;
                  return (
                    <Card
                      active={active}
                      navigation={navigation}
                      {...(!card.group && selectedCommunity
                        ? { community: selectedCommunity }
                        : {})}
                    />
                  );
                }}
              </OwnedContribution>
            ),
        )}
        {departureCommunity && selected === "leave-community" && (
          <CommunityDepartureSettings
            key={`${client.viewer}:${departureCommunity.id}`}
            communities={communities}
            community={departureCommunity}
            onPending={(pending) => {
              onDeparturePending?.(pending);
              setDeparture(
                pending
                  ? { community: departureCommunity, viewer: client.viewer }
                  : null,
              );
            }}
            onRemoved={() => {
              contentFocus.current = "profile";
              if (onSection) onSection("profile");
              else setSelected("profile");
            }}
          />
        )}
        <div hidden={selected !== "profile"}>
          {visited.has("profile") && (
            <ProfileSettings
              key={`${client.viewer}:${selectedCommunity?.id ?? "local"}`}
              communities={communities}
              community={selectedCommunity}
              onUnsavedChange={setProfileDirty}
            />
          )}
        </div>
        {selectedCommunity && (
          <div hidden={selected !== "local-settings"}>
            {visited.has("local-settings") && (
              <CommunityLocalSettings
                onUnsavedChange={setLocalDirty}
                key={`${client.viewer}:${selectedCommunity.id}`}
                communities={communities}
                community={selectedCommunity}
                viewer={client.viewer}
              />
            )}
          </div>
        )}
        {selected === mobileSection.id && (
          <MobileSettings
            communities={communities}
            federatedIdentity={builderlabIdentity}
            phone={phone}
          />
        )}
        {selected === "identity" && (
          <IdentitySettings
            key={client.viewer}
            viewer={client.viewer}
            identity={identity}
            federatedIdentity={federatedIdentity}
            memberships={client.memberships}
            builderlabIdentity={builderlabIdentity}
            openBuilderlab={
              openSection &&
              contributed.some((card) => card.key === "block.builderlab/login")
                ? () => openSection("block.builderlab/login")
                : undefined
            }
            profileSession={
              relay.viewer === client.viewer &&
              (relay.status === "ready" || relay.cached)
                ? relay.session
                : undefined
            }
            community={selectedCommunity}
            accountRows={
              identityCards.length
                ? identityCards.map(
                    (card) =>
                      card.identityRow && (
                        <OwnedContribution
                          key={card.key}
                          entry={card}
                          registry={cards}
                        >
                          {(entry, active) => {
                            const Row = entry.identityRow;
                            return Row ? <Row active={active} /> : null;
                          }}
                        </OwnedContribution>
                      ),
                  )
                : undefined
            }
            landing={landing}
          />
        )}
        {selected === "security" && (
          <SecuritySettings viewer={identity ? client.viewer : undefined} />
        )}
        {developerMode && (
          <div hidden={selected !== "developer"}>
            {visited.has("developer") && (
              <DeveloperSettings shadowReports={shadowReports} />
            )}
          </div>
        )}
        <div
          hidden={selected !== "plugins"}
          className={pluginsPage ? styles.pluginPage : undefined}
        >
          {visited.has("plugins") && (
            <section
              ref={pluginSection}
              tabIndex={-1}
              aria-labelledby={
                pluginsPage ? undefined : "plugin-settings-title"
              }
              aria-label={
                pluginsPage
                  ? exploringPlugins
                    ? "Explore plugins"
                    : "Your plugins"
                  : undefined
              }
              className={pluginsPage ? styles.pluginPageContent : undefined}
            >
              {!pluginsPage && (
                <motion.div {...layoutMotion} className={styles.pluginHeading}>
                  <Header
                    id="plugin-settings-title"
                    title="Manage plugins"
                    actions={
                      plugins.imports && catalog ? (
                        <>
                          <span ref={setPluginImportActions} />
                          <PluginUpdateNoticeMenu />
                        </>
                      ) : undefined
                    }
                  />
                </motion.div>
              )}
              {catalog && (
                <AgentPluginRequests
                  plugins={plugins}
                  catalog={catalog}
                  busy={busy}
                  authorizeGit={authorizePluginGit}
                  holdReview={installRequests?.holdReview}
                  fallbackFocus={() => pluginSection.current}
                />
              )}
              {catalog &&
                pluginsPage &&
                activePluginTab === "all" &&
                !publisherCategory &&
                onMarketplaceCategory && (
                  <PluginIntro
                    core={pluginInventory.core}
                    categories={
                      new Set(
                        publisherCatalog.listings?.map((item) => item.category),
                      )
                    }
                    onBrowse={onMarketplaceCategory}
                  />
                )}
              {catalog && intro && (
                <header className={styles.pluginIntro}>
                  <h1 id="plugin-view-title" className={styles.pluginHeadline}>
                    {coreView ? (
                      <span className={shelfStyles.coreTitle}>
                        {intro.title}
                      </span>
                    ) : (
                      intro.title
                    )}
                  </h1>
                  <p className="m-0 text-pretty text-body text-secondary">
                    {intro.description}
                  </p>
                  {previewSection && (
                    <PopoverRoot
                      open={previewOpen}
                      onOpenChange={(open) =>
                        setOpenPreviewSection(open ? previewSection : null)
                      }
                    >
                      <div className="justify-self-center">
                        <PopoverTrigger
                          ref={previewTrigger}
                          render={
                            <Button variant="disclosure">
                              <span
                                className={styles.installedMosaic}
                                aria-hidden="true"
                              >
                                {previewPlugins.slice(0, 4).map((plugin) => (
                                  <PluginIcon
                                    key={plugin.manifest.id}
                                    plugin={plugin}
                                    size={10}
                                  />
                                ))}
                              </span>
                              Your plugins ({previewPlugins.length})
                              <motion.span
                                className="flex"
                                initial={false}
                                animate={{ rotate: previewOpen ? 180 : 0 }}
                                transition={{
                                  duration: reducedMotion ? 0 : 0.18,
                                }}
                              >
                                <CaretDownIcon size={16} aria-hidden="true" />
                              </motion.span>
                            </Button>
                          }
                        />
                      </div>
                      <InstalledPreview
                        section={pluginSection}
                        plugins={previewPlugins}
                        statusFor={previewStatus}
                        onViewAll={() => {
                          setOpenPreviewSection(null);
                          installedSearch[1]("");
                          onPluginTabChange?.("installed");
                        }}
                        busy={busy}
                        listingFor={installedListing}
                        onOpen={(key) => {
                          setOpenPreviewSection(null);
                          openPluginProduct(key, previewTrigger.current);
                        }}
                        onToggle={togglePlugin}
                      />
                    </PopoverRoot>
                  )}
                </header>
              )}
              {catalog && (
                <div className={styles.pluginToolbar}>
                  {showPluginBack ? (
                    <Button
                      variant="subtle"
                      size="md"
                      onClick={() => {
                        if (publisherCategory) onMarketplaceCategory?.(null);
                        else {
                          setCurrentPluginQuery("");
                          onPluginTabChange?.("all");
                        }
                      }}
                    >
                      <CaretLeftIcon size={16} aria-hidden="true" />
                      Back
                    </Button>
                  ) : pluginsPage ? (
                    <div ref={pluginTabControl} className="min-w-0">
                      <Tabs
                        variant="pills"
                        label="Plugins"
                        items={nativePluginTabs.map((tab) =>
                          tab.value === "installed" && updateCount > 0
                            ? {
                                ...tab,
                                trailing: (
                                  <CountBadge
                                    count={updateCount}
                                    label={updateLabel}
                                  />
                                ),
                              }
                            : tab,
                        )}
                        value={activePluginTab}
                        onValueChange={(tab) => onPluginTabChange?.(tab)}
                      />
                    </div>
                  ) : (
                    <Tabs
                      variant="panel"
                      label="Plugins"
                      items={pluginTabs}
                      value={localPluginFilter}
                      onValueChange={setLocalPluginFilter}
                    />
                  )}
                  {pluginsPage
                    ? !publisherCategory && (
                        <div className={styles.pluginBrowseTools}>
                          {installedUpdates.selectButton}
                          <div
                            className={styles.pluginSearchReveal}
                            data-open={searchExpanded || undefined}
                          >
                            {!searchExpanded && (
                              <IconButton
                                ref={searchTrigger}
                                aria-label="Search plugins"
                                size="sm"
                                icon={
                                  <MagnifyingGlassIcon
                                    size={16}
                                    aria-hidden="true"
                                  />
                                }
                                onClick={() => setSearchOpen(true)}
                              />
                            )}
                            <div
                              className={styles.pluginSearchInput}
                              inert={!searchExpanded}
                              aria-hidden={!searchExpanded}
                            >
                              {pluginSearchField}
                            </div>
                          </div>
                          {!splitMarketplace &&
                            (installedView || flatAll || showPluginBack) &&
                            (sortingCore || installedView
                              ? pluginSortControl
                              : browseSortControl)}
                        </div>
                      )
                    : (!browseActive || !publisherSlug) && (
                        <div className={styles.pluginSearch}>
                          {pluginSearchField}
                        </div>
                      )}
                </div>
              )}
              {installedUpdates.dialog}
              {catalog && installRequest && installRequests && (
                <UrlInstallRequestReview
                  key={installRequest.id}
                  request={installRequest}
                  requests={installRequests}
                  plugins={plugins}
                  catalog={catalog}
                  busy={busy}
                  returnFocus={() => pluginSection.current}
                  onOpenInstalled={openInstalledPlugin}
                />
              )}
              {catalog &&
                urlLink &&
                !waitingForLinkedListing &&
                !addressedProduct?.startsWith("publisher:") && (
                  <UrlPluginInstallReview
                    key={`url:${navigation?.entryId}`}
                    plugins={plugins}
                    catalog={catalog}
                    busy={busy}
                    source={urlLink}
                    requester={linkedListing ? publisherCatalogName : "A link"}
                    holdReview={installRequests?.holdReview}
                    returnFocus={() => pluginSection.current}
                    onOpenInstalled={openInstalledPlugin}
                    onClose={closePluginImport}
                  />
                )}
              {catalog ? (
                <PluginImport
                  key={
                    linkedPlugin && !("url" in linkedPlugin)
                      ? navigation?.entryId
                      : "add"
                  }
                  initialGit={
                    linkedPlugin && !("url" in linkedPlugin)
                      ? linkedPlugin
                      : undefined
                  }
                  requestSignal={navigation?.signal}
                  onClosed={closePluginImport}
                  actionTarget={pluginImportActions}
                  request={
                    installRequest && !isUrlInstallSource(installRequest.source)
                      ? { ...installRequest, source: installRequest.source }
                      : undefined
                  }
                  onRequestSettled={installRequests?.settle}
                  onRequestClaimed={installRequests?.claim}
                  onRequestConfirmed={installRequests?.confirm}
                  onRequestEnded={installRequests?.end}
                  holdReview={installRequests?.holdReview}
                  plugins={plugins}
                  catalog={catalog}
                  busy={busy}
                  authorizeGit={authorizePluginGit}
                  onOpenInstalled={openInstalledPlugin}
                  returnFocus={() =>
                    productContent.current ??
                    visibleReturn(
                      linkedPlugin || installRequest
                        ? pluginSection.current
                        : null,
                    )
                  }
                />
              ) : configuration.status === "recovery" ? (
                <RecoveryScreen plugins={plugins} />
              ) : (
                <p role="status">
                  Plugin settings are unavailable. Profile and Appearance still
                  work.
                </p>
              )}

              <div>
                <div>
                  {externalPluginsPaused && (
                    <p role="status" className="text-body-sm text-subtle">
                      External plugins are paused for this launch. Your saved
                      enabled settings are unchanged; you can still manage
                      plugins here.
                    </p>
                  )}
                  {selected === "plugins" && refreshError && (
                    <ToastNotice
                      title="Plugin settings couldn’t refresh"
                      description={`Showing the last available configuration; retrying automatically. ${refreshError}`}
                    />
                  )}
                  {selected === "plugins" && error && (
                    <ToastNotice
                      title="Plugin change wasn’t confirmed"
                      description={`Check the current settings before trying again. ${error}`}
                      onDismiss={plugins.dismissError}
                      closeLabel="Dismiss"
                    />
                  )}
                </div>
                {catalog &&
                  (pluginsPage ? nativePluginPanels : pluginTabs).map(
                    ({ value: filter, panelId }) => {
                      const shelfPage =
                        pluginsPage &&
                        (filter === "core" || filter === "marketplace");
                      const catalogTab =
                        filter === "all" || filter === "marketplace";
                      return (
                        <PluginRowPreviewGroup
                          key={filter}
                          hidden={filter !== pluginFilter}
                          className={
                            filter === pluginFilter
                              ? styles.pluginCategories
                              : undefined
                          }
                          id={panelId}
                          data-home-grid={showCategories || undefined}
                          {...(publisherCategory && filter === pluginFilter
                            ? {}
                            : shelfPage
                              ? {
                                  role: "region",
                                  "aria-labelledby": "plugin-view-title",
                                }
                              : {
                                  role: "tabpanel",
                                  "aria-labelledby": `${panelId}-tab`,
                                })}
                        >
                          {filter === pluginFilter &&
                            showCategories &&
                            onMarketplaceCategory && (
                              <PluginCategoryTiles
                                core={pluginInventory.core}
                                listings={publisherCatalog.listings ?? []}
                                onBrowse={onMarketplaceCategory}
                              />
                            )}
                          {filter === pluginFilter &&
                            (filter === "installed" ||
                              coreView ||
                              (catalogTab && showBrowseRows)) &&
                            !publisherCategory && (
                              <>
                                {updateControls &&
                                  !pluginGroups.some(
                                    (group) => group.id === "installed",
                                  ) && (
                                    <div>
                                      <div className="flex justify-end">
                                        {updateControls}
                                      </div>
                                      {installedUpdates.status}
                                    </div>
                                  )}
                                {pluginGroups.length === 0 &&
                                  previewPlugins.length === 0 &&
                                  matchingRecommendations.length === 0 &&
                                  (!pluginsPage || !catalogTab || flatAll) && (
                                    <EmptyState
                                      icon={<SquaresFourIcon size={24} />}
                                      title={
                                        pluginFiltersActive
                                          ? "No plugins match"
                                          : "No plugins to show"
                                      }
                                      description={
                                        pluginFiltersActive
                                          ? "Try another search."
                                          : undefined
                                      }
                                      action={
                                        pluginFiltersActive ? (
                                          <Button
                                            variant="subtle"
                                            onClick={() => {
                                              setCurrentPluginQuery("");
                                              pluginSearch.current?.focus();
                                            }}
                                          >
                                            Clear search
                                          </Button>
                                        ) : undefined
                                      }
                                    />
                                  )}
                                <AnimatePresence
                                  initial={false}
                                  mode="popLayout"
                                >
                                  {pluginGroups.map((group) =>
                                    renderPluginGroup(group),
                                  )}
                                </AnimatePresence>
                              </>
                            )}
                          {filter === pluginFilter &&
                            catalogTab &&
                            publisherCategory &&
                            categoryCore.length > 0 &&
                            renderPluginGroup({
                              id: "core",
                              label: "Core",
                              plugins: categoryCore,
                            })}
                          {filter === pluginFilter &&
                            catalogTab &&
                            publisherOnly &&
                            recommendationCards.length > 0 && (
                              <PluginCardRows
                                onOpen={openPluginProduct}
                                installCounts={installCounts}
                                title={
                                  managed?.status === "ready" && managed.source
                                    ? `Recommended by ${managed.source}`
                                    : "Recommended plugins"
                                }
                                cards={[...recommendationCards].sort((a, b) =>
                                  comparePluginNames(a.sortName, b.sortName),
                                )}
                              />
                            )}
                          {filter === pluginFilter &&
                            catalogTab &&
                            marketplacePreview &&
                            !showPublisherCatalog && (
                              <>
                                {coreShelf}
                                {recommendationCards.length > 0 && (
                                  <PluginShelf
                                    title={marketplaceTitle}
                                    description="Discover plugins recommended for your workspace."
                                    onShowMore={openMarketplace}
                                    cards={publisherPicks}
                                    onOpen={openPluginProduct}
                                    installCounts={installCounts}
                                    count={recommendationCards.length}
                                  />
                                )}
                              </>
                            )}
                          {filter === pluginFilter &&
                            catalogTab &&
                            !publisherCategory &&
                            !publisherOnly && (
                              <ManagedPlugins
                                onBrowse={
                                  pluginsPage
                                    ? (id) =>
                                        openPluginProduct(`recommended:${id}`)
                                    : undefined
                                }
                                matchingRows={recommendationRows}
                                listings={publisherCatalog.listings}
                                installCounts={installCounts}
                                plugins={plugins}
                                managed={managed}
                                catalog={catalog}
                                busy={busy}
                                authorizeGit={authorizePluginGit}
                                holdReview={installRequests?.holdReview}
                              />
                            )}
                          {filter === pluginFilter &&
                            catalogTab &&
                            showPublisherCatalog && (
                              <PublisherMarketplace
                                previewIds={previewIds}
                                installedUpdates={installedUpdates}
                                data={publisherCatalog}
                                installCounts={installCounts}
                                coreShelf={coreShelf}
                                onShowMore={
                                  marketplacePreview
                                    ? openMarketplace
                                    : undefined
                                }
                                category={publisherCategory}
                                preview={
                                  marketplacePreview
                                    ? {
                                        cards: publisherPicks,
                                        onOpen: openPreview,
                                        count: new Set([
                                          ...recommendedIds,
                                          ...publisherCards.map(
                                            (card) => card.id,
                                          ),
                                        ]).size,
                                      }
                                    : undefined
                                }
                                excludeIds={[
                                  ...excludedIds,
                                  ...(publisherCategory
                                    ? categoryCore.map(
                                        ({ manifest }) => manifest.id,
                                      )
                                    : (publisherOnly
                                        ? recommendationCards
                                        : recommendationRows
                                      ).map(({ id }) => id)),
                                ]}
                                browseOrder={
                                  pluginsPage
                                    ? marketplacePreview
                                      ? "popularity"
                                      : browseOrder
                                    : undefined
                                }
                                remainingSort={
                                  splitMarketplace
                                    ? browseSortControl
                                    : undefined
                                }
                                browseControls={
                                  marketplaceView ? (
                                    false
                                  ) : pluginsPage && !marketplacePreview ? (
                                    <InlineHeader
                                      flush
                                      size="large"
                                      level={2}
                                      title={publisherCatalogName}
                                      actions={browseSortControl}
                                    />
                                  ) : undefined
                                }
                                slug={
                                  pluginsPage ? null : (publisherSlug ?? null)
                                }
                                query={
                                  publisherCategory ? "" : marketplaceQuery
                                }
                                catalog={catalog}
                                onOpen={(slug, trigger) => {
                                  if (publisherCategory && slug) {
                                    openPluginProduct(
                                      `publisher:${slug}`,
                                      trigger,
                                    );
                                    return;
                                  }
                                  if (slug && trigger)
                                    routedPublisherOpener.current = {
                                      slug,
                                      element: trigger,
                                    };
                                  onMarketplaceRoute(slug);
                                }}
                                onInstall={(listing) =>
                                  onMarketplaceRoute(
                                    listing.slug,
                                    listing.artifact,
                                  )
                                }
                                onManage={openInstalledPlugin}
                              />
                            )}
                          {filter === pluginFilter && sectionComplete && (
                            <EmptyState
                              icon={<SquaresFourIcon size={24} />}
                              title="No more plugins to add"
                              description="Open Your plugins above to manage this collection."
                            />
                          )}
                          {filter === pluginFilter && categoryShelves}
                        </PluginRowPreviewGroup>
                      );
                    },
                  )}
              </div>
            </section>
          )}
        </div>
      </div>
      {showingDetails &&
        selectedPlugin &&
        catalog &&
        renderPluginDetails(selectedPlugin, catalog, closePluginDetails)}
    </>
  );
  const productId = pluginProduct?.slice(pluginProduct.indexOf(":") + 1);
  // Keep the listing visit and its opener while exposing installed controls.
  // Only a verified match can stand in for a publisher listing.
  const productPlugin = pluginProduct?.startsWith("publisher:")
    ? catalog?.plugins.find(
        (plugin) => installedListing(plugin)?.slug === productId,
      )
    : pluginProduct?.startsWith("installed:") && productId
      ? installedById.get(productId)
      : undefined;
  const renderProduct = (body: ReactNode, returning = false) => (
    <PluginProductDialog
      key={pluginProduct}
      suspended={!!installedUpdates.dialog}
      open
      title="Plugin details"
      placement="inline"
      container={productHost}
      size="medium"
      chromeSpacing="padded"
      visit={pluginProduct === addressedProduct}
      initialFocus={() => {
        // WebKit can scroll a tall focus target under the sticky dialog header.
        const content = productContent.current;
        if (returning || returningToProduct.current) {
          const action = content?.querySelector<HTMLElement>(
            "[data-plugin-install-action]",
          );
          if (action) return action;
        }
        (content?.querySelector("h2") ?? content)?.focus({
          preventScroll: true,
        });
        return false;
      }}
      onOpenChange={(open) => {
        if (!open) closePluginProduct();
      }}
      onEscape={() => behindModal(productContent.current)}
      finalFocus={() =>
        productOpener.current?.isConnected
          ? productOpener.current
          : ((productId ? pluginRow(productId) : null) ?? pluginSection.current)
      }
    >
      <div ref={productContent} data-plugin-product="" tabIndex={-1}>
        {announcement}
        {body}
      </div>
    </PluginProductDialog>
  );
  const productDialog =
    pluginsPage &&
    selected === "plugins" &&
    productHost &&
    catalog &&
    productId &&
    pluginProduct &&
    (completedSetup ? (
      <PluginSetupDialog
        setup={completedSetup}
        container={productHost}
        visit={pluginProduct === addressedProduct}
        enabled={installedById.get(completedSetup.id)?.enabled}
        onDone={closePluginProduct}
        onDetails={() => {
          setCompletedSetup(undefined);
          if (pluginProduct.startsWith("recommended:"))
            openInstalledPlugin(completedSetup.id);
        }}
      />
    ) : checkout ? (
      <UrlPluginInstallReview
        plugins={plugins}
        catalog={catalog}
        busy={busy}
        source={checkout.artifact}
        onInstalled={() =>
          setCompletedSetup(pluginSetup(checkout.artifact.id, checkout))
        }
        requester={publisherCatalogName}
        productDialog={productHost}
        visit={pluginProduct === addressedProduct}
        holdReview={installRequests?.holdReview}
        returnFocus={() => null}
        onOpenInstalled={openInstalledPlugin}
        onClose={() => {
          returningToProduct.current = true;
          setCheckout(undefined);
        }}
      />
    ) : pluginProduct.startsWith("recommended:") ? (
      <ManagedPlugins
        detailId={productId}
        listings={publisherCatalog.listings}
        plugins={plugins}
        managed={managed}
        catalog={catalog}
        busy={busy}
        authorizeGit={authorizePluginGit}
        holdReview={installRequests?.holdReview}
        productDialog={productHost}
        productVisit={pluginProduct === addressedProduct}
        renderProduct={renderProduct}
        onProductInstalled={(outcome, name, listing) => {
          if (outcome === "installed")
            setCompletedSetup(pluginSetup(productId, listing ?? { name }));
          else closePluginProduct();
        }}
      />
    ) : (
      renderProduct(
        productPlugin ? (
          renderPluginDetails(productPlugin, catalog, closePluginProduct, true)
        ) : pluginProduct.startsWith("publisher:") ? (
          <PublisherMarketplace
            installedUpdates={installedUpdates}
            data={publisherCatalog}
            slug={productId}
            catalog={catalog}
            product
            onOpen={closePluginProduct}
            onInstall={setCheckout}
            onManage={openInstalledPlugin}
          />
        ) : (
          <p role="status">This plugin is unavailable.</p>
        ),
      )
    ));
  // The Settings modal supplies its own frame, title and section navigation.
  if (navigationPane)
    return (
      <div
        className={styles.navigationPane}
        data-plugin-page={pluginsPage || undefined}
        data-plugin-catalog={selected === "plugins" || undefined}
      >
        {!productDialog && announcement}
        <div
          ref={setPluginLayout}
          className={styles.layout}
          data-plugin-detail={showingDetails ? "" : undefined}
        >
          {detail}
          {productDialog}
        </div>
      </div>
    );
  return (
    <div className={styles.root}>
      <Panel aria-labelledby="settings-title">
        {announcement}
        <div
          ref={layout}
          className={styles.layout}
          data-plugin-detail={showingDetails ? "" : undefined}
        >
          <aside className={styles.sidebar}>
            <div className={styles.sidebarHeader}>
              <h1 id="settings-title" className="m-0 text-label">
                Settings
              </h1>
            </div>
            <nav aria-label="Settings sections" className={styles.navigation}>
              <SidebarNavigation wrapSections>
                {departureCommunity && (
                  <NavigationSection>
                    <CommunityAddress
                      communities={communities}
                      community={departureCommunity}
                    />
                  </NavigationSection>
                )}
                {groups.map((group) => (
                  <NavigationSection key={group.id} label={group.label}>
                    {group.sections.map(({ id, label, icon: Icon }) => (
                      <NavigationItem
                        label={label}
                        icon={Icon && <Icon aria-hidden="true" size={18} />}
                        selected={selected === id}
                        {...(id === "plugins" && pendingCount > 0
                          ? {
                              trailing: (
                                <RecommendationCount count={pendingCount} />
                              ),
                            }
                          : {})}
                        type="button"
                        key={id}
                        aria-current={selected === id ? "page" : undefined}
                        onClick={(event) => {
                          event.currentTarget.focus();
                          if (onSection) onSection(id);
                          else setSelected(id);
                        }}
                      />
                    ))}
                  </NavigationSection>
                ))}
              </SidebarNavigation>
            </nav>
          </aside>
          {detail}
        </div>
      </Panel>
    </div>
  );
}

function UrlInstallRequestReview({
  request,
  requests,
  ...props
}: Omit<
  Parameters<typeof UrlPluginInstallReview>[0],
  "source" | "requester" | "request" | "holdReview"
> & {
  request: PluginInstallRequest;
  requests: PluginInstallRequests;
}) {
  if (!isUrlInstallSource(request.source)) return null;
  return (
    <UrlPluginInstallReview
      {...props}
      source={request.source}
      requester={request.origin.name}
      holdReview={requests.holdReview}
      request={{ ...requests, id: request.id }}
    />
  );
}
