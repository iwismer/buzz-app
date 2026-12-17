import {
  PluginMedia,
  pluginMediaImages,
  type PluginMediaSource,
} from "../features/marketplace/PluginMedia";
import {
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useState,
} from "react";
import { useReducedMotion } from "motion/react";
import type { PublisherMarketplaceListing } from "../features/marketplace/publisher-catalog";
import { ArrowRightIcon, CheckIcon } from "../shared/design-system/icons";
import { PluginListingRow } from "../features/marketplace/PluginListingRow";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { CountBadge } from "../shared/design-system/ui/CountBadge";
import { Badge } from "../shared/design-system/ui/Badge";
import { InlineHeader } from "../shared/design-system/ui/Header";
import {
  pluginCategoryLabel,
  categoryRank,
  pluginCategoryDefinitions,
} from "./plugin-categories";
import styles from "./PluginShelf.module.css";

export type PluginCard = {
  product: string;
  name: string;
  description?: string | undefined;
  listing?: PublisherMarketplaceListing | undefined;
  icon: ReactNode;
  previewMedia?: PluginMediaSource | undefined;
  sourceLabel?: string;
  label?: string;
  rowAction?: (hovered: boolean) => ReactNode;
  metadata?: string[];
  titleAccessory?: ReactNode;
  installed?: boolean;
  inPreview?: boolean;
  showFallbackBadge?: boolean;
};

export function formatInstallCount(count: number | undefined) {
  return count === undefined
    ? undefined
    : `${count.toLocaleString()} ${count === 1 ? "install" : "installs"}`;
}

export function publisherRow(
  listing: PublisherMarketplaceListing,
  counts?: ReadonlyMap<string, number>,
  inPreview = false,
) {
  const installs = formatInstallCount(counts?.get(listing.artifact.id));
  return {
    title: listing.name,
    subtitle: listing.tagline || listing.description,
    logo: listing.logo,
    media: listing,
    metadata: [
      ...(inPreview ? ["Installed"] : []),
      pluginCategoryLabel(listing.category || "other"),
      ...(installs ? [installs] : []),
      ...(listing.owner ? [`By ${listing.owner}`] : []),
    ],
  };
}

type PluginCardsProps = {
  installCounts?: ReadonlyMap<string, number> | undefined;
  cards: readonly PluginCard[];
  onOpen: (product: string, trigger: HTMLButtonElement) => void;
};

// Reserve only the previews that fit in the source grids.
export function useShelfSize(
  section: RefObject<HTMLElement | null>,
  active: boolean,
) {
  const [limit, setLimit] = useState(5);
  useLayoutEffect(() => {
    const container = section.current;
    if (!active || !container) return;
    const observer = new ResizeObserver(() => {
      const grid = container.querySelector(`.${styles.grid}`);
      if (grid)
        setLimit(
          Number(getComputedStyle(grid).getPropertyValue("--preview-size")),
        );
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [section, active]);
  return limit;
}
export function shelfPicks<T extends { id: string; installed?: boolean }>(
  cards: readonly T[],
  featured: Set<string>,
  previewLimit: number,
) {
  const picks: T[] = [];
  for (const card of cards) {
    if (card.installed || featured.has(card.id)) continue;
    picks.push(card);
    featured.add(card.id);
    if (picks.length === previewLimit) break;
  }
  return picks;
}

export type DiscoveryCard = PluginCard & {
  id: string;
  category: string;
  sourceLabel: string;
};

/** Source shelves take their picks first. Counts still describe the full destination. */
export function CategoryShelves({
  cards,
  featured,
  onBrowse,
  previewLimit,
  onOpen,
  installCounts,
}: Omit<PluginCardsProps, "cards"> & {
  previewLimit: number;
  cards: readonly DiscoveryCard[];
  featured: ReadonlySet<string>;
  onBrowse: (category: string) => void;
}) {
  const unique = new Map<string, DiscoveryCard>();
  for (const card of cards) if (!unique.has(card.id)) unique.set(card.id, card);
  const distinct = [...unique.values()];
  const groups = pluginCategoryDefinitions
    .flatMap((category) => {
      const all = distinct.filter((card) => card.category === category.id);
      const remaining = all.filter(
        (card) => !card.installed && !featured.has(card.id),
      );
      return remaining.length
        ? [{ category, count: all.length, remaining }]
        : [];
    })
    .sort(
      (a, b) =>
        categoryRank(b.category.id, b.count) -
        categoryRank(a.category.id, a.count),
    );
  if (!groups.length) return null;
  return (
    <section aria-label="Category previews" className={styles.shelves}>
      {groups.map(({ category, count, remaining }) => (
        <PluginShelf
          showSource
          onOpen={onOpen}
          installCounts={installCounts}
          key={category.id}
          title={category.label}
          description={category.description}
          cards={remaining.slice(0, previewLimit)}
          count={count}
          onShowMore={() => onBrowse(category.id)}
        />
      ))}
    </section>
  );
}

function PluginShelfIntro({
  title,
  titleClassName,
  description,
  count,
  onShowMore,
}: {
  title: string;
  titleClassName?: string | undefined;
  description: string;
  count: number;
  onShowMore: () => void;
}) {
  return (
    <button
      type="button"
      className={styles.intro}
      onClick={onShowMore}
      aria-label={`Explore all · ${title} ${count.toLocaleString()} ${count === 1 ? "plugin" : "plugins"}`}
      aria-description={description}
    >
      <span className={`${styles.introTitle} text-heading font-semibold`}>
        <span className={titleClassName}>{title}</span>
        <CountBadge count={count} label={`${count} plugins`} />
      </span>
      <span className="text-body text-secondary">{description}</span>
      <span className={`${styles.explore} text-label-sm font-semibold`}>
        Explore all <ArrowRightIcon size={16} aria-hidden="true" />
      </span>
    </button>
  );
}

export function PluginRows({
  title,
  labelledBy,
  layout = "plain",
  header,
  children,
  notice,
}: {
  title?: string | undefined;
  labelledBy?: string | undefined;
  layout?: "plain" | "rows";
  header?: ReactNode;
  children?: ReactNode;
  notice?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      aria-labelledby={labelledBy}
      role={labelledBy ? "region" : undefined}
      className="flex min-w-0 flex-col"
    >
      {header ?? (title && <InlineHeader size="large" title={title} />)}
      {notice}
      {children && <SettingsGroup layout={layout}>{children}</SettingsGroup>}
    </section>
  );
}

export function PluginCardRows({
  title,
  titleClassName,
  cards,
  installCounts,
  onOpen,
}: PluginCardsProps & { title: string; titleClassName?: string | undefined }) {
  return (
    <PluginRows
      title={title}
      header={
        titleClassName && (
          <InlineHeader
            size="large"
            title={<span className={titleClassName}>{title}</span>}
          />
        )
      }
    >
      {cards.map((card) => (
        <PluginCardRow
          key={card.product}
          card={card}
          installCounts={installCounts}
          onOpen={onOpen}
        />
      ))}
    </PluginRows>
  );
}

function PluginCardRow({
  card,
  installCounts,
  onOpen,
}: Pick<PluginCardsProps, "installCounts" | "onOpen"> & { card: PluginCard }) {
  return (
    <PluginListingRow
      action={card.rowAction}
      titleAccessory={card.titleAccessory}
      {...(card.listing
        ? publisherRow(card.listing, installCounts, card.inPreview)
        : {
            title: card.name,
            subtitle: card.description,
            metadata: card.metadata,
            previewMedia: card.previewMedia,
          })}
      label={card.label ?? `View ${card.name} overview`}
      fallbackIcon={card.icon}
      trailing={
        !card.rowAction && card.installed ? <PluginInstalledBadge /> : undefined
      }
      onOpen={(event) => onOpen(card.product, event.currentTarget)}
    />
  );
}

export function PluginShelf({
  title,
  titleClassName,
  description,
  cards,
  count = cards.length,
  installCounts,
  onShowMore,
  onOpen,
  notice,
  showSource = false,
}: PluginCardsProps & {
  showSource?: boolean;
  title: string;
  titleClassName?: string | undefined;
  description: string;
  count?: number;
  onShowMore: () => void;
  notice?: ReactNode;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const reducedMotion = useReducedMotion();
  return (
    <section aria-label={title} className={styles.section}>
      {notice}
      <ul className={styles.grid}>
        <li>
          <PluginShelfIntro
            title={title}
            titleClassName={titleClassName}
            description={description}
            count={count}
            onShowMore={onShowMore}
          />
        </li>
        {cards.map(
          ({
            product,
            name,
            description,
            listing,
            icon,
            installed,
            showFallbackBadge,
            previewMedia,
            label,
            titleAccessory,
            sourceLabel,
          }) => {
            const installs =
              listing &&
              formatInstallCount(installCounts?.get(listing.artifact.id));
            const source = listing ?? previewMedia;
            const video = source?.demo;
            const images = source
              ? pluginMediaImages(source, !!listing && !video)
              : [];
            const canPreview = !reducedMotion && (video || images.length > 1);
            return (
              <li key={product}>
                <button
                  type="button"
                  className={styles.card}
                  aria-label={label ?? `View ${name} overview`}
                  aria-haspopup="dialog"
                  aria-description={installed ? "Installed" : installs}
                  onPointerEnter={(event) => {
                    if (canPreview && event.pointerType === "mouse")
                      setHovered(product);
                  }}
                  onPointerLeave={() => setHovered(null)}
                  onPointerCancel={() => setHovered(null)}
                  onClick={(event) => {
                    setHovered(null);
                    onOpen(product, event.currentTarget);
                  }}
                >
                  <PluginCardArtwork
                    images={images}
                    playing={!!canPreview && hovered === product}
                    installs={installs}
                    video={video}
                    icon={icon}
                    installed={installed}
                    showFallbackBadge={showFallbackBadge}
                  />
                  <span className={styles.copy}>
                    <span className={styles.cardTitle}>
                      <span className="line-clamp-1 text-body font-semibold">
                        {name}
                      </span>
                      {titleAccessory}
                    </span>
                    {showSource && sourceLabel && (
                      <span className="truncate text-caption text-secondary">
                        {sourceLabel}
                      </span>
                    )}
                    {description && (
                      <span className="line-clamp-2 text-caption text-secondary">
                        {description}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          },
        )}
      </ul>
    </section>
  );
}

function PluginCardArtwork({
  images,
  playing,
  installs,
  video,
  icon,
  installed,
  showFallbackBadge,
}: {
  images: string[];
  playing: boolean;
  installs?: string | undefined;
  video?: string | undefined;
  installed?: boolean | undefined;
  showFallbackBadge?: boolean | undefined;
  icon?: ReactNode;
}) {
  return (
    <span
      className={styles.media}
      aria-hidden="true"
      data-installed={installed || undefined}
      data-fallback-badge={showFallbackBadge || undefined}
    >
      <span className={styles.cover}>
        <PluginMedia images={images} video={video} playing={playing} />
      </span>
      {icon && <span className={styles.icon}>{icon}</span>}
      {(installed || installs) && (
        <span className={styles.installBadge}>
          {installed ? <PluginInstalledBadge /> : <Badge>{installs}</Badge>}
        </span>
      )}
    </span>
  );
}

function PluginInstalledBadge() {
  return (
    <Badge>
      <span className="inline-flex items-center gap-1">
        <CheckIcon size={14} />
        Installed
      </span>
    </Badge>
  );
}
