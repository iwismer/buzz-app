import type { useInstalledPluginUpdates } from "./InstalledPluginUpdates";
import { PluginListingActions } from "../features/marketplace/PluginProductDialog";
import {
  type PluginCard,
  PluginShelf,
  PluginRows,
  publisherRow,
} from "./PluginShelf";
import { ArrowSquareOutIcon, InfoIcon } from "../shared/design-system/icons";
import { PluginDetailHeader } from "./PluginDetailHeader";
import settingsStyles from "./Settings.module.css";
import { useEffect, useId, useState, useCallback, type ReactNode } from "react";
import {
  loadPublisherCatalog,
  loadPublisherInstallCounts,
  matchesPublisherRelease,
  publisherCatalogName,
  publisherListingLink,
  type PublisherMarketplaceListing,
} from "../features/marketplace/publisher-catalog";
import {
  pluginRowAction,
  PluginListingRow,
} from "../features/marketplace/PluginListingRow";
import type { UrlPluginSource } from "../features/navigation/targets";
import type { Catalog } from "../plugins/types";
import { Avatar } from "../shared/design-system/ui/Avatar";
import { Button } from "../shared/design-system/ui/Button";
import { InlineHeader } from "../shared/design-system/ui/Header";
import { MarketplaceMediaCarousel } from "./MarketplaceDemo";
import { PluginReadme } from "./PluginReadme";
import {
  pluginCategory,
  pluginCategoryDefinitions,
  pluginCategoryLabel,
  pluginCategoryIcon,
} from "./plugin-categories";

type Listings = Awaited<ReturnType<typeof loadPublisherCatalog>>;
const CATALOG_TIMEOUT_MS = 8_000;
let lastListings: Listings | null = null;
let catalogRequest: Promise<Listings> | undefined;

function requestPublisherCatalog() {
  if (catalogRequest) return catalogRequest;
  let deadline: number;
  const timedOut = new Promise<never>((_, reject) => {
    deadline = window.setTimeout(
      () => reject(new Error("Marketplace catalog timed out")),
      CATALOG_TIMEOUT_MS,
    );
  });
  catalogRequest = Promise.race([loadPublisherCatalog(), timedOut])
    .then((listings) => {
      lastListings = listings.map((listing) => ({
        ...listing,
        category:
          pluginCategoryDefinitions.find(
            ({ id }) => id === listing.browseCategory,
          )?.id ?? pluginCategory(listing.category).id,
      }));
      return lastListings;
    })
    .finally(() => {
      window.clearTimeout(deadline);
      catalogRequest = undefined;
    });
  return catalogRequest;
}

export function PublisherCategoryIcon({
  category,
  colorOnly = false,
}: {
  category: string;
  colorOnly?: boolean;
}) {
  const Icon = pluginCategoryIcon(category);
  return (
    <span
      aria-hidden="true"
      className={`${settingsStyles.pluginIcon} ${settingsStyles.publisherCategoryGlyph}`}
      data-category-glyph={
        pluginCategoryDefinitions.some(({ id }) => id === category) || undefined
      }
      data-category={category}
    >
      {!colorOnly && <Icon size={20} />}
    </span>
  );
}

function PublisherPluginIcon({
  logo,
  category,
}: Pick<PublisherMarketplaceListing, "logo" | "category">) {
  return (
    <span className={settingsStyles.publisherPluginIcon} aria-hidden="true">
      <PublisherCategoryIcon category={category} colorOnly />
      {logo && (
        <img
          key={logo}
          src={logo}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}

export function usePublisherCatalog(enabled: boolean) {
  const [listings, setListings] = useState<Listings | null>(() =>
    enabled ? lastListings : null,
  );
  const [unavailable, setUnavailable] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const result = await requestPublisherCatalog();
      setListings(result);
      setUnavailable(false);
      return result;
    } catch {
      setUnavailable(true);
      return null;
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    if (lastListings) setListings(lastListings);
    void refresh();
    const onReturn = () => {
      if (!document.hidden) void refresh();
    };
    const timer = window.setInterval(onReturn, 15 * 60_000);
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [enabled, refresh]);

  return {
    listings,
    unavailable,
    refresh,
    retryCatalog: () => {
      setUnavailable(false);
      void refresh();
    },
  };
}

export function PublisherPluginOverview({
  listing: item,
  installed,
  pinned,
  action,
  provenance,
  details,
  bundled = false,
}: {
  listing: PublisherMarketplaceListing;
  installed: boolean;
  bundled?: boolean;
  pinned?: UrlPluginSource | undefined;
  action?: ReactNode;
  provenance?: ReactNode;
  details?: ReactNode;
}) {
  const published = !pinned || matchesPublisherRelease(item, pinned);
  const maintainers = item.maintainers?.length
    ? item.maintainers
    : item.owner
      ? [{ name: item.owner }]
      : [];
  return (
    <PluginOverview
      listing={item}
      link={publisherListingLink(item, pinned)}
      action={action}
      maintainers={maintainers}
      icon={
        bundled || item.logo ? (
          <PublisherPluginIcon logo={item.logo} category={item.category} />
        ) : null
      }
      provenance={
        <>
          {provenance}
          {published && (
            <span className={settingsStyles.pluginInstallBadge}>
              {publisherCatalogName}
            </span>
          )}
        </>
      }
    >
      {published && !installed && !!item.setup?.length && (
        <p
          role="note"
          className="m-0 flex items-center gap-2 rounded-[var(--radius-row)] bg-surface-inset px-3 py-2 text-body-sm"
        >
          <InfoIcon size={16} className="shrink-0" aria-hidden="true" />
          There are more steps after installing.
        </p>
      )}
      {(item.description || details) && (
        <PluginReadme
          text={item.description}
          previewRem={10}
          details={details}
        />
      )}
    </PluginOverview>
  );
}

export function PluginOverview({
  listing: item,
  link,
  action,
  provenance,
  icon,
  maintainers = [],
  bundled = false,
  children,
}: {
  listing: Pick<
    PublisherMarketplaceListing,
    | "name"
    | "category"
    | "tagline"
    | "demo"
    | "artwork"
    | "screenshots"
    | "docsUrl"
    | "sourceUrl"
  >;
  link: string;
  action?: ReactNode;
  provenance: ReactNode;
  icon?: ReactNode;
  maintainers?: PublisherMarketplaceListing["maintainers"];
  bundled?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  const category =
    pluginCategoryDefinitions.find(({ id }) => id === item.category)?.label ??
    item.category
      .replaceAll("-", " ")
      .replace(/^./, (first) => first.toUpperCase());
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-4">
      <div
        className={settingsStyles.publisherProductHero}
        data-media={
          item.artwork || item.demo || item.screenshots?.length ? "" : undefined
        }
      >
        <div className="grid content-start gap-4 self-end">
          <PluginDetailHeader
            id={titleId}
            name={item.name}
            description={item.tagline}
            icon={icon ?? null}
            provenance={provenance}
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {action}
            <PluginListingActions link={link} />
          </div>
        </div>
        <MarketplaceMediaCarousel key={link} listing={item} bundled={bundled} />
      </div>
      {(category ||
        maintainers.length > 0 ||
        item.docsUrl ||
        item.sourceUrl) && (
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-standard pt-3">
          {(category || maintainers.length > 0) && (
            <dl className="m-0 flex min-w-0 flex-wrap gap-x-5 gap-y-2 text-body-sm">
              {category && (
                <div className="flex flex-wrap items-center gap-x-2">
                  <dt className="text-metadata">Category</dt>
                  <dd className="m-0 flex items-center gap-2">
                    <span
                      className={`${settingsStyles.publisherPluginIcon} size-2 shrink-0`}
                    >
                      <PublisherCategoryIcon
                        category={item.category}
                        colorOnly
                      />
                    </span>
                    {category}
                  </dd>
                </div>
              )}
              {maintainers.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                  <dt className="text-metadata">Maintainers</dt>
                  <dd className="m-0 flex min-w-0 flex-wrap gap-x-3 gap-y-1">
                    {maintainers.map(({ name, github }) => {
                      const profile = github && `https://github.com/${github}`;
                      const person = (
                        <span
                          key={name}
                          className="inline-flex min-w-0 items-center gap-1"
                        >
                          <Avatar
                            alt=""
                            fallback={name}
                            size="tiny"
                            src={profile ? `${profile}.png?size=64` : undefined}
                          />
                          <span className="break-words">
                            {github ? `@${github}` : name}
                          </span>
                        </span>
                      );
                      return profile ? (
                        <Button
                          key={name}
                          variant="link"
                          size="text"
                          nativeButton={false}
                          role="link"
                          render={
                            <a
                              href={profile}
                              target="_blank"
                              rel="noreferrer"
                            />
                          }
                        >
                          {person}
                        </Button>
                      ) : (
                        person
                      );
                    })}
                  </dd>
                </div>
              )}
            </dl>
          )}
          {(item.docsUrl || item.sourceUrl) && (
            <div className="flex items-center gap-4">
              {(
                [
                  ["Docs", item.docsUrl],
                  ["Source", item.sourceUrl],
                ] as const
              ).map(
                ([label, href]) =>
                  href && (
                    <Button
                      key={label}
                      variant="link"
                      size="text"
                      nativeButton={false}
                      role="link"
                      render={
                        <a href={href} target="_blank" rel="noreferrer" />
                      }
                    >
                      {label}
                      <ArrowSquareOutIcon size={14} aria-hidden="true" />
                    </Button>
                  ),
              )}
            </div>
          )}
        </div>
      )}
      {children}
    </section>
  );
}

export function usePublisherInstallCounts(
  enabled: boolean,
  browseOrder: string,
) {
  const [installCounts, setInstallCounts] =
    useState<ReadonlyMap<string, number>>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh on sort changes.
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void loadPublisherInstallCounts()
      .catch(() => new Map<string, number>())
      .then((counts) => {
        if (live) setInstallCounts(counts);
      });
    return () => {
      live = false;
    };
  }, [browseOrder, enabled]);
  return installCounts;
}

function publisherSearchMatcher(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return (item: PublisherMarketplaceListing) => {
    const text = [
      item.name,
      item.tagline,
      item.owner,
      item.category,
      pluginCategoryLabel(item.category),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  };
}

export type PublisherSort =
  | "popularity"
  | "alphabetical"
  | "firstPublished"
  | "latestRelease";

export function sortPublisherListings(
  results: PublisherMarketplaceListing[],
  browseOrder: PublisherSort,
  installCounts?: ReadonlyMap<string, number>,
) {
  const now = Date.now();
  const rank = (item: PublisherMarketplaceListing) => {
    if (browseOrder === "popularity")
      return installCounts?.get(item.artifact.id) ?? 0;
    if (browseOrder === "alphabetical") return 0;
    const time = item[browseOrder];
    return time !== undefined && time <= now ? time : -Infinity;
  };
  return results.sort(
    (a, b) =>
      rank(b) - rank(a) ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
}

type PublisherListingRowProps = {
  item: PublisherMarketplaceListing;
  installed: boolean;
  inPreview: boolean;
  bundled: boolean;
  marketplace?: string | undefined;
  installCounts?: ReadonlyMap<string, number> | undefined;
  onManage(id: string): void;
  onOpen(trigger: HTMLButtonElement): void;
  installedUpdates?:
    | Pick<
        ReturnType<typeof useInstalledPluginUpdates>,
        "updates" | "review" | "disabled" | "matched"
      >
    | undefined;
};

function PublisherListingRow({
  item,
  installed,
  inPreview,
  bundled,
  marketplace,
  installCounts,
  installedUpdates,
  onManage,
  onOpen,
}: PublisherListingRowProps) {
  const offer = installedUpdates?.updates.get(item.artifact.id);
  return (
    <PluginListingRow
      {...publisherRow(item, installCounts, inPreview)}
      marketplace={marketplace}
      label={`View ${item.name} listing`}
      fallbackIcon={
        bundled ? (
          <PublisherCategoryIcon category={item.category || "other"} />
        ) : undefined
      }
      onOpen={(event) => onOpen(event.currentTarget)}
      action={pluginRowAction(
        offer ? "Update" : installed ? "Manage" : "Install",
        item.name,
        (event) =>
          offer
            ? installedUpdates?.review(offer, event.currentTarget)
            : installed &&
                installedUpdates?.matched.get(item.artifact.id) !== item
              ? onManage(item.artifact.id)
              : onOpen(event.currentTarget),
        !!offer && installedUpdates?.disabled,
      )}
    />
  );
}

export function PublisherMarketplace({
  data,
  slug,
  catalog,
  query = "",
  onOpen,
  onInstall,
  onManage,
  product = false,
  browseOrder,
  browseControls,
  remainingSort,
  coreShelf,
  installCounts,
  onShowMore,
  category,
  previewIds,
  excludeIds = [],
  preview,
  installedUpdates,
  productAction,
}: {
  data: ReturnType<typeof usePublisherCatalog>;
  slug: string | null;
  catalog: Catalog;
  query?: string;
  onOpen(slug: string | null, trigger?: HTMLElement): void;
  onInstall(listing: PublisherMarketplaceListing): void;
  onManage(id: string): void;
  product?: boolean;
  browseOrder?: PublisherSort | undefined;
  browseControls?: ReactNode;
  remainingSort?: ReactNode;
  coreShelf?: ReactNode;
  installCounts?: ReadonlyMap<string, number> | undefined;
  onShowMore?: (() => void) | undefined;
  category?: string | undefined;
  previewIds?: ReadonlySet<string>;
  excludeIds?: string[] | undefined;
  preview?:
    | {
        cards: PluginCard[];
        onOpen(product: string, trigger: HTMLButtonElement): void;
        count: number;
      }
    | undefined;
  installedUpdates?: PublisherListingRowProps["installedUpdates"];
  productAction?: ReactNode;
}) {
  const { unavailable, retryCatalog } = data;
  const listings = data.listings ?? [];
  const item = slug
    ? listings.find((listing) => listing.slug === slug)
    : undefined;
  const installedIds = new Set(
    catalog.plugins.map(({ manifest }) => manifest.id),
  );
  const bundledIds = new Set(
    catalog.plugins
      .filter((plugin) => plugin.source === "bundled")
      .map(({ manifest }) => manifest.id),
  );
  const pluginAction = (listing: PublisherMarketplaceListing) => {
    const offer = installedUpdates?.updates.get(listing.artifact.id);
    if (offer && installedUpdates)
      return (
        <Button
          size="sm"
          variant="prominent"
          data-plugin-install-action=""
          disabled={installedUpdates.disabled}
          onClick={(event) =>
            installedUpdates.review(offer, event.currentTarget)
          }
        >
          Update
        </Button>
      );
    return installedIds.has(listing.artifact.id) ? (
      <Button
        size="sm"
        variant="subtle"
        data-plugin-install-action=""
        onClick={() => onManage(listing.artifact.id)}
      >
        Manage
      </Button>
    ) : (
      <Button
        variant="prominent"
        size="sm"
        data-plugin-install-action=""
        onClick={() => onInstall(listing)}
      >
        Install
      </Button>
    );
  };

  const catalogTitle = category
    ? pluginCategoryLabel(category)
    : publisherCatalogName;
  if (slug && data.listings)
    return (
      <div className="grid gap-4">
        {!product && (
          <div>
            <Button variant="subtle" onClick={() => onOpen(null)}>
              Back to {publisherCatalogName}
            </Button>
          </div>
        )}
        {item ? (
          <PublisherPluginOverview
            key={item.slug}
            listing={item}
            installed={installedIds.has(item.artifact.id)}
            bundled={bundledIds.has(item.artifact.id)}
            action={productAction ?? pluginAction(item)}
          />
        ) : (
          <p role="status">This listing is absent from the current catalog.</p>
        )}
      </div>
    );

  const search = query.trim();
  const matchesSearch = publisherSearchMatcher(search);
  const categoryOf = (item: PublisherMarketplaceListing) =>
    item.category || "other";
  const excludedIds = new Set(excludeIds);
  const results = preview
    ? []
    : listings.filter((item) => {
        if (excludedIds.has(item.artifact.id)) return false;
        if (category && categoryOf(item) !== category) return false;
        return matchesSearch(item);
      });
  const renderRow = (item: PublisherMarketplaceListing) => (
    <PublisherListingRow
      key={item.slug}
      item={item}
      installed={installedIds.has(item.artifact.id)}
      inPreview={!!previewIds?.has(item.artifact.id)}
      bundled={bundledIds.has(item.artifact.id)}
      installedUpdates={installedUpdates}
      installCounts={installCounts}
      marketplace={browseControls != null ? undefined : publisherCatalogName}
      onOpen={(trigger) => onOpen(item.slug, trigger)}
      onManage={onManage}
    />
  );
  if (browseOrder) sortPublisherListings(results, browseOrder, installCounts);
  const count = preview?.count ?? results.length;
  const remainingTitle =
    remainingSort && count > 0 ? "More plugins" : undefined;
  const catalogHeader = remainingTitle ? (
    <InlineHeader
      flush
      size="large"
      title={remainingTitle}
      actions={remainingSort}
    />
  ) : (
    (browseControls ?? (
      <InlineHeader size="large" level={2} title={catalogTitle} />
    ))
  );
  const popularityUnavailable =
    browseOrder === "popularity" &&
    installCounts !== undefined &&
    !!data.listings &&
    !listings.some((listing) => installCounts.has(listing.artifact.id));
  const notice = (
    <>
      {!data.listings && (
        <>
          <p role="status">
            {unavailable
              ? "Couldn’t load this catalog. Check your connection and try again."
              : "Loading plugins…"}
          </p>
          {unavailable && <Button onClick={retryCatalog}>Retry</Button>}
        </>
      )}
      {popularityUnavailable && (
        <p role="status" className="text-caption text-secondary">
          Install counts unavailable. Showing alphabetical order.
        </p>
      )}
      {!count && data.listings && (
        <p role="status">No plugins match in this catalog.</p>
      )}
    </>
  );
  return (
    <>
      {coreShelf}
      {!((category || excludeIds.length) && data.listings && !count) &&
        (preview && onShowMore && count > 0 ? (
          <PluginShelf
            title={publisherCatalogName}
            count={count}
            description="Discover popular plugins and integrations for your workspace."
            onShowMore={onShowMore}
            notice={notice}
            cards={preview.cards}
            onOpen={preview.onOpen}
            installCounts={installCounts}
          />
        ) : (
          <PluginRows
            title={browseControls === false ? remainingTitle : catalogTitle}
            header={catalogHeader}
            notice={notice}
          >
            {results.length > 0 && results.map(renderRow)}
          </PluginRows>
        ))}
    </>
  );
}
