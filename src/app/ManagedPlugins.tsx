import { PluginRows, publisherRow } from "./PluginShelf";
import { PluginListingRow } from "../features/marketplace/PluginListingRow";
import { usePluginReview } from "../features/marketplace/PluginProductDialog";
import { checkoutDescription } from "./PluginCheckout";
import { PluginDetailHeader } from "./PluginDetailHeader";
import { PublisherPluginOverview } from "./PublisherMarketplace";
import {
  publisherCatalogName,
  type PublisherMarketplaceListing,
} from "../features/marketplace/publisher-catalog";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { Button } from "../shared/design-system/ui/Button";
import { Dialog } from "../shared/design-system/ui/Dialog";
import { InlineHeader } from "../shared/design-system/ui/Header";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { Switch } from "../shared/design-system/ui/Switch";
import { gitScope } from "../plugins/git-scope";
import { installOnly, offeredManaged } from "../plugins/managed";
import type { PluginManager } from "../plugins/manager";
import type {
  Catalog,
  ImportPreview,
  ManagedEntry,
  ManagedPlugins as ManagedPolicy,
  ManagedState,
  PluginInfo,
  ReviewedUrlUpdate,
} from "../plugins/types";
import { PluginAccessReview } from "./PluginAccessReview";
import type { UrlPluginSource } from "../features/navigation/targets";
import { importLocation, importRollbackWarning } from "./PluginImport";
import importStyles from "./PluginImport.module.css";
import styles from "./Settings.module.css";

type Authorize = (
  repository: string,
) => Promise<{ repository: string; token: string } | null>;

/** An agent's request for a local folder, which the review reads again. */
type FolderEntry = Readonly<{
  id: string;
  folder: string;
  path: string;
  state: ManagedState;
}>;
type ReviewEntry = ManagedEntry | FolderEntry;

const location = (entry: ReviewEntry) =>
  "url" in entry
    ? entry.url
    : "folder" in entry
      ? importLocation({ source: entry.folder, commit: null }, entry.path)
      : [
          entry.repository,
          entry.reference,
          ...(entry.path === "." ? [] : [entry.path]),
        ].join(" · ");

export function managedPluginListing(
  entry: ManagedEntry,
  listings: readonly PublisherMarketplaceListing[] | null | undefined,
) {
  if (!("sha256" in entry)) return undefined;
  return listings?.find(
    ({ artifact }) =>
      artifact.id === entry.id && artifact.sha256 === entry.sha256,
  );
}

export function searchManagedPlugins(
  managed: ManagedPolicy | undefined,
  listings: readonly PublisherMarketplaceListing[] | null | undefined,
  query = "",
) {
  if (managed?.status !== "ready") return [];
  const match = query.trim().toLowerCase();
  return managed.plugins.filter((entry) => {
    if (!offeredManaged(entry, managed.source)) return false;
    if (!match) return true;
    const listing = managedPluginListing(entry, listings);
    return [
      entry.id,
      listing?.name,
      listing?.tagline,
      listing?.description,
    ].some((value) => value?.toLowerCase().includes(match));
  });
}

export function ManagedPlugins({
  plugins,
  managed,
  listings,
  installCounts,
  matchingRows,
  detailId,
  onBrowse,
  catalog,
  busy,
  authorizeGit,
  holdReview,
  productDialog,
  productVisit,
  renderProduct,
  onProductInstalled,
}: {
  plugins: PluginManager;
  managed: ManagedPolicy | undefined;
  detailId?: string;
  matchingRows?: readonly ManagedEntry[];
  onBrowse?: ((id: string, label: string) => void) | undefined;
  installCounts?: ReadonlyMap<string, number> | undefined;
  listings?: readonly PublisherMarketplaceListing[] | null | undefined;
  catalog: Catalog;
  busy: boolean;
  authorizeGit?: Authorize | undefined;
  holdReview?: (() => () => void) | undefined;
  productDialog?: HTMLElement | undefined;
  productVisit?: boolean | undefined;
  renderProduct?:
    | ((body: ReactNode, returning?: boolean) => ReactNode)
    | undefined;
  onProductInstalled?:
    | ((
        outcome: "installed" | "updated",
        name: string,
        listing?: PublisherMarketplaceListing,
      ) => void)
    | undefined;
}) {
  const [reviewingId, setReviewingId] = useState<string>();
  const trigger = useRef<HTMLElement | null>(null);
  const reviewed = useRef(false);
  if (!plugins.imports || !managed) return null;
  const source = managed.status === "ready" ? managed.source : "";
  const reviewingEntry =
    managed.status === "ready"
      ? managed.plugins.find((item) => item.id === reviewingId)
      : undefined;
  const installOnlyReview =
    reviewingEntry && installOnly(source, reviewingEntry);
  const installedReason = (current: Catalog) =>
    current.plugins.some((plugin) => plugin.manifest.id === reviewingId)
      ? "This plugin is already installed. Use its own update controls."
      : undefined;
  // Rendered outside the group: installing the last pending row empties the group.
  const review = reviewingId ? (
    <ManagedPluginReview
      plugins={plugins}
      catalog={catalog}
      busy={busy}
      source={source}
      entry={reviewingEntry}
      refusal={installOnlyReview ? installedReason(catalog) : undefined}
      recheck={
        installOnlyReview
          ? () => {
              const { configuration } = plugins.snapshot();
              return configuration.status === "ready"
                ? installedReason(configuration.catalog)
                : "The plugin list is unavailable. Try again once it has loaded.";
            }
          : undefined
      }
      authorizeGit={authorizeGit}
      holdReview={holdReview}
      productDialog={productDialog}
      visit={productVisit}
      onInstalled={(outcome, name) =>
        onProductInstalled?.(
          outcome,
          name,
          outcome === "installed" && reviewingEntry
            ? managedPluginListing(reviewingEntry, listings)
            : undefined,
        )
      }
      returnFocus={() => trigger.current}
      onClose={() => setReviewingId(undefined)}
    />
  ) : null;
  const rows = matchingRows ?? searchManagedPlugins(managed, listings);
  const reviewAction = (
    entry: ManagedEntry,
    name: string,
    compact = false,
    hovered = false,
  ) => {
    const label =
      entry.state === "missing"
        ? "Install"
        : compact
          ? "Update"
          : "Review update";
    return (
      <Button
        size="sm"
        variant={hovered || entry.state === "missing" ? "prominent" : "subtle"}
        disabled={busy}
        aria-label={`${label} ${name}`}
        data-plugin-install-action={renderProduct ? "" : undefined}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          if (onBrowse) onBrowse(entry.id, name);
          else {
            reviewed.current = true;
            setReviewingId(entry.id);
          }
        }}
      >
        {label}
      </Button>
    );
  };
  if (detailId !== undefined) {
    if (renderProduct && review) return review;
    const entry =
      managed.status === "ready"
        ? managed.plugins.find((item) => item.id === detailId)
        : undefined;
    if (!entry) {
      const unavailable = (
        <p role="status">This recommendation is unavailable.</p>
      );
      return renderProduct ? renderProduct(unavailable) : unavailable;
    }
    const listing = managedPluginListing(entry, listings);
    const name = listing?.name ?? entry.id;
    const provenance = (
      <span className={styles.pluginInstallBadge}>Recommended by {source}</span>
    );
    const action =
      offeredManaged(entry, source) &&
      entry.state !== "other" &&
      reviewAction(entry, name);
    const body = listing ? (
      <PublisherPluginOverview
        key={listing.slug}
        installed={entry.state !== "missing"}
        listing={listing}
        action={action}
        provenance={provenance}
      />
    ) : (
      <section aria-label={name} className="flex flex-col gap-4">
        <PluginDetailHeader
          name={name}
          description={location(entry)}
          provenance={provenance}
        />
        {action && <div>{action}</div>}
      </section>
    );
    return renderProduct ? (
      renderProduct(body, reviewed.current)
    ) : (
      <>
        {body}
        {review}
      </>
    );
  }
  const section =
    managed.status === "loading" ? (
      <section
        aria-labelledby="managed-plugins-title"
        className={styles.pluginCoreSection}
      >
        <InlineHeader
          size="large"
          id="managed-plugins-title"
          title="Recommended plugins"
        />
        <p role="status" className="m-0 text-body-sm text-muted break-words">
          Loading the recommended plugin list…
        </p>
      </section>
    ) : managed.status === "unavailable" ? (
      <section
        aria-labelledby="managed-plugins-title"
        className={styles.pluginCoreSection}
      >
        <InlineHeader
          size="large"
          id="managed-plugins-title"
          title="Recommended plugins unavailable"
          actions={
            <Button
              size="sm"
              variant="subtle"
              disabled={busy}
              onClick={() => void plugins.refreshManaged()}
            >
              Retry
            </Button>
          }
        />
        <p role="status" className="m-0 text-body-sm text-muted break-words">
          Buzz couldn’t load the recommended plugin list from {managed.url}.{" "}
          {managed.reason}
        </p>
      </section>
    ) : managed.status === "invalid" ? (
      <section
        aria-labelledby="managed-plugins-title"
        className={styles.pluginCoreSection}
      >
        <InlineHeader
          size="large"
          id="managed-plugins-title"
          title="Recommended plugins unavailable"
        />
        <p role="status" className="m-0 text-body-sm text-muted break-words">
          Buzz couldn’t use the managed plugin file {managed.path}.{" "}
          {managed.reason}
        </p>
      </section>
    ) : rows.length || managed.problems.length ? (
      <PluginRows
        labelledBy="managed-plugins-title"
        layout={onBrowse ? "plain" : "rows"}
        header={
          <InlineHeader
            size="large"
            id="managed-plugins-title"
            title={
              <span className={styles.pluginCategoryTitle}>
                {rows.length
                  ? `Recommended by ${managed.source}`
                  : "Recommended plugins"}
              </span>
            }
          />
        }
        notice={
          managed.problems.length > 0 && (
            <div role="status" className="mt-3 text-body-sm text-muted">
              <p className="m-0">
                Some entries in the managed plugin file were ignored:
              </p>
              <ul className="mb-0 mt-1 list-disc space-y-1 break-words pl-4">
                {managed.problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </div>
          )
        }
      >
        {rows.length > 0 &&
          rows.map((entry) => {
            const listing = managedPluginListing(entry, listings);
            const row = listing
              ? publisherRow(listing, installCounts)
              : undefined;
            const name = row?.title ?? entry.id;
            const description = row?.subtitle ?? location(entry);
            const status =
              entry.state === "other"
                ? "Installed from a different source. Remove it to review the recommended version."
                : entry.state === "outdated"
                  ? "Update recommended."
                  : "";
            const subtitle = [status, description].filter(Boolean).join(" ");
            return onBrowse ? (
              <PluginListingRow
                key={entry.id}
                title={name}
                marketplace={listing ? publisherCatalogName : undefined}
                subtitle={subtitle}
                metadata={row?.metadata}
                label={`View ${name} recommendation`}
                logo={row?.logo}
                media={listing}
                onOpen={() => onBrowse(entry.id, name)}
                action={
                  entry.state === "other"
                    ? undefined
                    : (hovered) => reviewAction(entry, name, true, hovered)
                }
              />
            ) : (
              <PreferenceRow
                key={entry.id}
                title={name}
                subtitle={subtitle}
                trailing={
                  entry.state === "other"
                    ? undefined
                    : reviewAction(entry, name)
                }
              />
            );
          })}
      </PluginRows>
    ) : null;
  // The review stays at one position so a changing group never remounts it mid-install.
  return (
    <>
      {section}
      {review}
    </>
  );
}

type Review =
  | { status: "loading" }
  | { status: "error"; reason: string }
  | { status: "ready"; preview: ImportPreview; path: string; key: string };

const entryKey = (entry: ReviewEntry) =>
  ("url" in entry
    ? [entry.url, entry.sha256]
    : "folder" in entry
      ? [entry.folder, entry.path]
      : [entry.repository, entry.reference, entry.commit, entry.path]
  ).join("\n");

export function ManagedPluginReview({
  plugins,
  catalog,
  busy: managing,
  source,
  entry,
  authorizeGit,
  holdReview,
  requestedBy,
  refusal,
  recheck,
  reviewedUpdate,
  confirm,
  returnFocus,
  productDialog,
  visit,
  onInstalled,
  onOpen,
  onClose,
}: {
  plugins: PluginManager;
  catalog: Catalog;
  busy: boolean;
  source: string;
  /** The live recommendation; undefined once the policy no longer lists it. */
  entry: ReviewEntry | undefined;
  authorizeGit?: Authorize | undefined;
  holdReview?: (() => () => void) | undefined;
  /** An agent's request, reviewed in place of a recommendation. */
  requestedBy?: Readonly<{ name: string; reason: string }> | undefined;
  /** Refuses the install as the review opens, before downloading anything. */
  refusal?: string | undefined;
  reviewedUpdate?: ReviewedUrlUpdate;
  /** Run as the owner confirms; a returned reason refuses the install. */
  recheck?: (() => string | undefined) | undefined;
  /** Marks the install as confirmed until the returned function runs. */
  confirm?: (() => () => void) | undefined;
  returnFocus: () => HTMLElement | false | null;
  productDialog?: HTMLElement | undefined;
  visit?: boolean | undefined;
  /** Reports whether the install added the plugin or replaced one present as it started. */
  onInstalled?:
    | ((outcome: "installed" | "updated", name: string) => void)
    | undefined;
  /** Shows the installed plugin a refusal names. */
  onOpen?: (() => void) | undefined;
  onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  usePluginReview(!!productDialog);
  const imports = plugins.imports;
  const key = entry && entryKey(entry);
  useEffect(() => holdReview?.(), [holdReview]);
  const [attempt, setAttempt] = useState(0);
  const [review, setReview] = useState<Review>({ status: "loading" });
  const [installing, setInstalling] = useState(false);
  // Open plugin shows the named plugin at once and lets this dialog finish
  // closing before it unmounts, so focus returns to the details it opened.
  const [opened, setOpened] = useState(false);
  const [enable, setEnable] = useState(true);
  // Installing refreshes the catalog before enabling; the dialog keeps what it started with.
  const [frozen, setFrozen] = useState<PluginInfo | null>();
  const token = useRef("");
  const working = useRef(false);
  const latest = useRef({ catalog, entry });
  latest.current = { catalog, entry };
  const live = entry
    ? catalog.plugins.find((plugin) => plugin.manifest.id === entry.id)
    : undefined;
  const existing = frozen === undefined ? live : (frozen ?? undefined);
  const discard = (value: string) =>
    void imports?.discard(value).catch(() => {});
  const acquire = useEffectEvent(
    async (current: { active: boolean }, wanted: ReviewEntry) => {
      if (!imports) return;
      try {
        if ("url" in wanted) {
          const preview = reviewedUpdate
            ? await imports.url(wanted.url, wanted.sha256, reviewedUpdate)
            : await imports.url(wanted.url, wanted.sha256);
          if (!preview) throw new Error("No plugin found at this URL.");
          if (!current.active) {
            discard(preview.token);
            return;
          }
          const found = preview.candidates[0];
          if (found?.manifest.id === wanted.id) {
            token.current = preview.token;
            setReview({
              status: "ready",
              preview,
              path: found.path,
              key: entryKey(wanted),
            });
            return;
          }
          discard(preview.token);
          throw new Error(
            found
              ? `The plugin at this URL is ${found.manifest.id}, not ${wanted.id}.`
              : (preview.warnings[0] ?? "No plugin found at this URL."),
          );
        }
        const folder = "folder" in wanted;
        // An update reads the installed plugin's saved folder, as Settings' Update does.
        const signed = folder ? null : await authorizeGit?.(wanted.repository);
        const preview = !folder
          ? await imports.git(
              signed?.repository ?? wanted.repository,
              wanted.reference,
              signed?.token,
              ...gitScope(wanted.commit, wanted.path),
            )
          : wanted.state === "missing"
            ? await imports.folder(wanted.folder)
            : await imports.previewFolder(wanted.id);
        if (!preview) throw new Error("No plugin source found.");
        if (!current.active) {
          discard(preview.token);
          return;
        }
        if (!folder && preview.commit?.toLowerCase() !== wanted.commit) {
          discard(preview.token);
          throw new Error(
            `The repository returned commit ${preview.commit ?? "unknown"}, not the recommended commit ${wanted.commit}.`,
          );
        }
        const candidate = preview.candidates.find(
          (item) => item.path === wanted.path,
        );
        if (candidate?.manifest.id === wanted.id) {
          token.current = preview.token;
          setReview({
            status: "ready",
            preview,
            path: wanted.path,
            key: entryKey(wanted),
          });
          return;
        }
        discard(preview.token);
        const prefix =
          wanted.path === "." ? "Selected folder:" : `${wanted.path}:`;
        throw new Error(
          candidate
            ? `The plugin at ${wanted.path} is ${candidate.manifest.id}, not ${wanted.id}.`
            : (preview.warnings.find((warning) => warning.startsWith(prefix)) ??
                (folder
                  ? `This folder has no plugin at ${wanted.path}.`
                  : `This commit has no plugin at ${wanted.path}.`)),
        );
      } catch (reason) {
        if (current.active)
          setReview({
            status: "error",
            reason: reason instanceof Error ? reason.message : String(reason),
          });
      }
    },
  );
  const close = useEffectEvent(() => onClose());
  // biome-ignore lint/correctness/useExhaustiveDependencies: a retry is a new attempt, a changed recommendation is a new entry, and a refused one downloads nothing.
  useEffect(() => {
    if (working.current) return;
    const wanted = latest.current.entry;
    if (!wanted) {
      close();
      return;
    }
    if (refusal) return;
    const current = { active: true };
    setReview({ status: "loading" });
    // Deferred so Strict Mode's retired mount never acquires the import slot.
    queueMicrotask(() => {
      if (current.active) void acquire(current, wanted);
    });
    return () => {
      current.active = false;
      if (token.current && !working.current) discard(token.current);
      if (!working.current) token.current = "";
    };
  }, [attempt, key, refusal]);

  const ready = review.status === "ready" && review.key === key;
  const candidate = ready
    ? review.preview.candidates.find((item) => item.path === review.path)
    : undefined;
  const updating = !!existing || !!reviewedUpdate;
  const reinstall =
    reviewedUpdate && reviewedUpdate.installed.sha256 === reviewedUpdate.sha256;
  const sameRevision = !!candidate && candidate.revision === existing?.revision;
  const rollbackWarning =
    existing?.source === "external"
      ? importRollbackWarning(candidate, existing)
      : null;

  async function install() {
    const wanted = latest.current.entry;
    if (
      !candidate ||
      !ready ||
      installing ||
      !wanted ||
      entryKey(wanted) !== review.key
    )
      return;
    const refusal = recheck?.();
    if (refusal) {
      setReview({ status: "error", reason: refusal });
      return;
    }
    const alreadyInstalled = latest.current.catalog.plugins.some(
      (plugin) => plugin.manifest.id === wanted.id,
    );
    setFrozen(
      latest.current.catalog.plugins.find(
        (plugin) => plugin.manifest.id === wanted.id,
      ) ?? null,
    );
    setInstalling(true);
    working.current = true;
    const value = review.preview.token;
    const unconfirm = confirm?.();
    try {
      const success = await plugins.installImport(value, candidate.path);
      if (!success) {
        setFrozen(undefined);
        setReview({
          status: "error",
          reason:
            plugins.snapshot().error ??
            "Plugin installation wasn’t confirmed. Check the preview and try again.",
        });
        return;
      }
      token.current = "";
      await imports?.discard(value).catch(() => {});
      if (!alreadyInstalled && enable)
        await plugins.change("enable", wanted.id);
      onInstalled?.(
        alreadyInstalled ? "updated" : "installed",
        candidate.manifest.name,
      );
      onClose();
    } finally {
      unconfirm?.();
      working.current = false;
      setInstalling(false);
    }
  }

  const busy = installing || managing || !ready;
  const placement = productDialog ? "inline" : undefined;
  const name = candidate?.manifest.name ?? entry?.id ?? "plugin";
  const access = candidate && (
    <PluginAccessReview
      manifest={candidate.manifest}
      previousManifest={existing?.manifest}
    />
  );
  if ((refusal || opened) && !installing)
    return (
      <Dialog
        placement={placement}
        closeVariant={productDialog ? "glass" : "subtle"}
        container={productDialog}
        visit={!!visit}
        open={!opened}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        onOpenChangeComplete={(open) => {
          if (!open && opened) onClose();
        }}
        initialFocus={cancel}
        title="Already installed"
        description={refusal}
        size={productDialog ? "medium" : "compact"}
        dismissOnOutsideClick
        finalFocus={returnFocus}
        actions={
          <>
            <Button ref={cancel} onClick={onClose}>
              Close
            </Button>
            {onOpen && (
              <Button
                variant="prominent"
                onClick={() => {
                  setOpened(true);
                  onOpen();
                }}
              >
                Open plugin
              </Button>
            )}
          </>
        }
      />
    );
  return (
    <Dialog
      placement={placement}
      closeVariant={productDialog ? "glass" : "subtle"}
      container={productDialog}
      visit={!!visit}
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      initialFocus={cancel}
      title={
        ready ? (
          updating ? (
            `${reinstall ? "Reinstall" : "Update"} ${name}`
          ) : (
            <>
              Review <strong>{name} Plugin</strong> access
            </>
          )
        ) : (
          `Review ${entry?.id ?? "plugin"}`
        )
      }
      description={checkoutDescription(
        productDialog && ready && candidate && entry
          ? {
              id: candidate.manifest.id,
              source:
                "folder" in entry
                  ? importLocation(review.preview, review.path)
                  : location(entry),
              release:
                "url" in entry
                  ? { label: "SHA-256", value: entry.sha256 }
                  : review.preview.commit
                    ? { label: "Commit", value: review.preview.commit }
                    : undefined,
            }
          : undefined,
        ready && !updating
          ? `${requestedBy ? `Requested by ${requestedBy.name}` : `Recommended by ${source}`}. Only install code you trust.`
          : undefined,
      )}
      size={productDialog ? "medium" : ready && updating ? "compact" : "wide"}
      preventClose={installing}
      dismissOnOutsideClick
      finalFocus={returnFocus}
      leadingActions={
        ready && !updating ? (
          <Switch
            label="Enable plugin"
            checked={enable}
            disabled={busy}
            onCheckedChange={setEnable}
          />
        ) : ready && existing?.enabled === false ? (
          <p className="m-0 text-body-sm text-muted">
            This plugin will stay disabled.
          </p>
        ) : undefined
      }
      actions={
        <>
          {review.status === "error" && (
            <Button onClick={() => setAttempt((count) => count + 1)}>
              Try again
            </Button>
          )}
          <Button ref={cancel} disabled={installing} onClick={onClose}>
            {productDialog && !reviewedUpdate
              ? "Back to plugin"
              : ready
                ? "Cancel"
                : "Close"}
          </Button>
          {ready && (
            <Button
              variant="prominent"
              disabled={busy || existing?.source === "bundled"}
              loading={installing}
              onClick={() => void install()}
            >
              {reinstall ? "Reinstall" : updating ? "Update" : "Install plugin"}
            </Button>
          )}
        </>
      }
    >
      {!ready && review.status !== "error" && (
        <p role="status">
          {entry && "url" in entry
            ? "Downloading the plugin…"
            : entry && "folder" in entry
              ? "Reading the plugin folder…"
              : "Reading the plugin at the pinned commit… Git imports may take up to a minute."}
        </p>
      )}
      {review.status === "error" && (
        <p role="alert" className="error break-words">
          {review.reason}
        </p>
      )}
      {ready && candidate && entry && (
        <section aria-label="Managed plugin source" className="text-body-sm">
          {requestedBy?.reason && (
            <p className="mb-4 mt-0 break-words">
              {updating && `${requestedBy.name}: `}
              {requestedBy.reason}
            </p>
          )}
          {"url" in entry &&
            existing?.source === "external" &&
            existing.updateSource &&
            "repository" in existing.updateSource && (
              <p className="mb-4 mt-0 break-words">
                This update switches this plugin from Git to a packaged
                download. The URL below replaces its saved Git source.
              </p>
            )}
          {!productDialog && (
            <>
              <code className={`${importStyles.sourcePath} break-all`}>
                {"folder" in entry
                  ? importLocation(review.preview, review.path)
                  : location(entry)}
              </code>
              <p
                className={`mb-4 mt-1 ${"folder" in entry ? "break-words" : "break-all"} text-caption text-muted`}
              >
                {"url" in entry
                  ? `SHA-256: ${entry.sha256}`
                  : "folder" in entry
                    ? "Edits to the plugin in this folder update live."
                    : `Commit: ${review.preview.commit}`}
              </p>
            </>
          )}
          {existing?.source === "bundled" ? (
            <p className="m-0">
              This plugin is included with Buzz. Update Buzz to get its latest
              version.
            </p>
          ) : (
            <>
              {sameRevision && !reinstall && (
                <p className="mb-4 mt-0">
                  This plugin’s code already matches this revision. Updating
                  records {source}’s recommended source and keeps the plugin as
                  it is.
                </p>
              )}
              {access}
              {rollbackWarning && (
                <p className="mb-0 mt-4">{rollbackWarning}</p>
              )}
            </>
          )}
        </section>
      )}
    </Dialog>
  );
}

/**
 * Reviews a plugin's or a link's request to install a single artifact from a URL.
 * Git requests use the import dialog instead.
 */
export function UrlPluginInstallReview({
  plugins,
  catalog,
  busy,
  source,
  requester,
  holdReview,
  request,
  returnFocus,
  productDialog,
  visit,
  onOpenInstalled,
  onInstalled,
  onClose,
}: {
  plugins: PluginManager;
  catalog: Catalog;
  busy: boolean;
  source: UrlPluginSource;
  requester: string;
  holdReview?: (() => () => void) | undefined;
  /** A plugin's pending request, settled by this review. */
  request?:
    | Readonly<{
        id: number;
        claim(id: number): boolean;
        confirm(id: number): () => void;
        settle(id: number, outcome: "installed" | "updated"): void;
        end(id: number): void;
      }>
    | undefined;
  returnFocus: () => HTMLElement | null;
  productDialog?: HTMLElement | undefined;
  visit?: boolean | undefined;
  /** Shows the installed plugin when a different source already holds it. */
  onOpenInstalled?: ((id: string) => void) | undefined;
  onInstalled?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}) {
  const [claimed, setClaimed] = useState(!request);
  const [closed, setClosed] = useState(false);
  const mounted = useRef(false);
  const claimOnce = useEffectEvent(() => {
    if (request && !claimed && request.claim(request.id)) setClaimed(true);
  });
  const endOnce = useEffectEvent(() => {
    if (!mounted.current) request?.end(request.id);
  });
  useEffect(() => {
    mounted.current = true;
    claimOnce();
    return () => {
      mounted.current = false;
      queueMicrotask(endOnce);
    };
  }, []);
  if (!claimed || closed || !plugins.imports) return null;
  const current = catalog.plugins.find(
    (plugin) => plugin.manifest.id === source.id,
  );
  const saved = current?.updateSource;
  const conflict =
    current?.source !== "external" ||
    (saved && ("url" in saved || "repository" in saved))
      ? undefined
      : `${current.manifest.name} is already installed from ${
          saved ? saved.root : "an unknown source"
        }; remove it first to install it from ${source.url}.`;
  const close = () => {
    setClosed(true);
    if (request) request.end(request.id);
    onClose?.();
  };
  return (
    <ManagedPluginReview
      plugins={plugins}
      catalog={catalog}
      busy={busy}
      source={requester}
      entry={{ ...source, state: current ? "outdated" : "missing" }}
      holdReview={holdReview}
      requestedBy={{ name: requester, reason: "" }}
      // A link's refusal stands alone; a plugin's request says who asked.
      refusal={
        conflict && request
          ? `Requested by ${requester}. ${conflict}`
          : conflict
      }
      confirm={request && (() => request.confirm(request.id))}
      returnFocus={returnFocus}
      productDialog={productDialog}
      visit={visit}
      onInstalled={(outcome) => {
        request?.settle(request.id, outcome);
        if (outcome === "installed") onInstalled?.();
      }}
      onOpen={onOpenInstalled && (() => onOpenInstalled(source.id))}
      onClose={close}
    />
  );
}

/** The saved package stays pinned until the user reviews a replacement. */
export function UrlPluginDetails({
  source,
}: {
  source: Readonly<{ url: string; sha256: string }>;
}) {
  return (
    <section aria-label="Plugin updates" className="text-body-sm">
      <h3 className={`${importStyles.sourceHeading} text-caption`}>
        Source URL
      </h3>
      <code className={`${importStyles.sourcePath} break-all`}>
        {source.url}
      </code>
      <p className="mb-2 mt-1 break-all text-caption text-muted">
        SHA-256: {source.sha256}
      </p>
      <p className="m-0 text-muted">
        Buzz saved this exact release. Check Installed for publisher updates or
        open a new install link to review a different release.
      </p>
    </section>
  );
}
