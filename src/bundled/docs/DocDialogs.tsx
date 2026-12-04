import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { MemberChange } from "../../features/channel-members/administration-protocol";
import { ChannelMembersDialog } from "../channels/ChannelMembersDialog";
import { useChannelIdentityNames } from "../../features/identity-names/react";
import { useProfileGeneration } from "../../features/relay/react";
import { formatPublicKey } from "../../shared/identity/public-key";
import { avatarMedia } from "../../shared/avatar-source";
import { DocAuthor, DocTime } from "./DocMetadata";
import readerStyles from "./DocsPage.module.css";
import { useDocsUi } from "./ui";
import { DocImageNotice, useDocImages } from "./doc-images";
import {
  DOC_BODY_PAGE,
  MAX_DOC_BYTES,
  docUrl,
  type Doc,
  type DocCard,
} from "./model";
import type { DocsWorkspace } from "./workspace";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import {
  MenuItem,
  MenuNote,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
} from "../../shared/design-system/ui/Menu";
import styles from "./WorkingDocs.module.css";

const message = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "The operation could not be completed.";

export function DocSharing({
  doc,
  workspace,
  onClose,
  trigger,
  visit,
}: {
  doc: Doc;
  workspace: DocsWorkspace;
  onClose(): void;
  trigger: RefObject<HTMLElement | null>;
  visit?: boolean;
}) {
  const { GeneralAccess: ChannelGeneralAccess } = useDocsUi().conversation;
  const [error, setError] = useState("");
  const [accessChannel, setAccessChannel] = useState<ChannelSummary>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const session = workspace.session;
  const { id, channel } = doc;
  const access = useMemo(
    () => workspace.generalAccess({ id, channel }),
    [workspace, id, channel],
  );
  const accessAttempt = useSyncExternalStore(access.subscribe, () =>
    access.snapshot(channel),
  );
  const administration = useSyncExternalStore(
    session.memberAdministration.subscribe,
    () => session.memberAdministration.snapshot(doc.channel),
  );
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void (async () => {
      await workspace.resolve({ id, channel }, controller.signal);
      await workspace.sharing(channel, controller.signal);
      controller.signal.throwIfAborted();
      setAccessChannel(session.channels.get?.(channel));
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) setError(message(error));
    });
    return () => controller.abort();
  }, [workspace, session, id, channel]);
  const run = async (
    work?: (signal: AbortSignal) => Promise<unknown>,
    caller?: AbortSignal,
  ) => {
    if (pending.current)
      throw new Error("Wait for the current sharing change to finish.");
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) throw new Error("Reopen sharing to retry.");
    const active = caller ? AbortSignal.any([signal, caller]) : signal;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await work?.(active);
      await workspace.sharing(doc.channel, active);
      active.throwIfAborted();
      await session.memberAdministration.refresh(doc.channel);
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };
  const roles =
    administration.status === "ready" ? administration.authority : undefined;
  const change = async (change: MemberChange, signal: AbortSignal) => {
    const role = change.role;
    if (role === "owner" || role === "co-owner")
      throw new Error("Doc ownership cannot be transferred.");
    if (role === "writer") throw new Error("Docs have no writer access.");
    await run(
      (active) =>
        workspace.setMember(
          doc,
          change.pubkey,
          role === "guest" ? "read" : role === "member" ? "edit" : role,
          active,
          { expectedRole: change.expectedRole },
        ),
      signal,
    );
  };
  return (
    <ChannelMembersDialog
      session={session}
      channelId={doc.channel}
      trigger={trigger}
      visit={visit ?? false}
      close={onClose}
      title="Share access"
      nonMemberLabel="Not in this doc"
      description="Access includes the current doc and all retained revisions."
      shareLink={docUrl(doc, session.scope.replace(/:[0-9a-f]{64}$/, ""))}
      memberActions={{
        canAdd: !!roles?.canManage,
        pending: busy || accessAttempt?.status === "saving",
        change,
      }}
      accessSettings={
        <div className={styles.stack}>
          {error && (
            <div className="px-control-inset">
              <p role="alert">{error}</p>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  void run().catch((error: unknown) =>
                    setError(message(error)),
                  );
                }}
              >
                Retry doc access
              </Button>
            </div>
          )}
          <ChannelGeneralAccess
            capability={access}
            recovery={session.recovery}
            channelId={channel}
            policy={{
              subject: "doc",
              allowPublic: false,
              visibilityDescription: (visibility) =>
                visibility === "public"
                  ? "Everyone in this community can read this doc and all retained revisions."
                  : "Only doc members can read this doc and all retained revisions.",
            }}
            {...(accessChannel ? { channel: accessChannel } : {})}
          />
        </div>
      }
    />
  );
}

function useRevisions(
  doc: Doc,
  workspace: DocsWorkspace,
  offset: number,
  cursor: string | undefined,
  enabled = true,
) {
  const [page, setPage] = useState<{
    revisions: DocCard[];
    more: boolean;
    nextCursor?: string;
    limited: boolean;
  }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt explicitly restarts the read when Retry is requested.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setBusy(true);
    setError("");
    const request = workspace.historySummaries
      ? workspace.historySummaries(doc, cursor, controller.signal, offset)
      : workspace.history(doc, offset, controller.signal);
    void request
      .then((page) => {
        controller.signal.throwIfAborted();
        setPage(page);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setError(message(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [workspace, doc, offset, cursor, enabled, attempt]);
  return {
    page,
    error,
    busy,
    retry: () => setAttempt((value) => value + 1),
  };
}

function useRevisionAuthors(
  workspace: DocsWorkspace,
  channel: string,
  authors: readonly string[],
) {
  const { profiles, viewer } = workspace.session;
  const names = useChannelIdentityNames(workspace.session, channel);
  const known = useSyncExternalStore(profiles.subscribe, profiles.snapshot);
  const generation = useProfileGeneration(profiles);
  useEffect(() => {
    if (!authors.length) return;
    void generation;
    const release = profiles.reserve?.(authors.length);
    void profiles.ensure(authors, "background").catch(() => {});
    return release;
  }, [profiles, authors, generation]);
  return (pubkey: string) => {
    const profile = known.get(pubkey);
    return {
      name:
        pubkey === viewer
          ? "You"
          : names(
              pubkey,
              profile?.name ?? formatPublicKey(pubkey) ?? "Unknown author",
            ),
      picture: avatarMedia(profile?.picture, workspace.session.media),
      isAgent: !!profile?.isAgent,
    };
  };
}

export function DocRevisionPreview({
  revision,
  workspace,
  label,
}: {
  revision: Doc;
  workspace: DocsWorkspace;
  label: string;
}) {
  const Markdown = useDocsUi().conversation.Markdown;
  const { images, notice } = useDocImages({
    session: workspace.session,
    markdown: revision.markdown,
    channel: revision.channel,
  });
  const authors = useMemo(
    () => [revision.event.pubkey],
    [revision.event.pubkey],
  );
  const author = useRevisionAuthors(workspace, revision.channel, authors);
  return (
    <section aria-label={label} className={styles.stack}>
      <header className="flex flex-col gap-1">
        <h2 className="text-label">
          {revision.deleted ? "Moved to Trash" : revision.title}
        </h2>
        <p className={`${readerStyles.byline} text-caption text-subtle`}>
          <DocAuthor {...author(revision.event.pubkey)} /> ·{" "}
          <DocTime doc={revision.event} /> · {revision.revision.slice(0, 8)}
        </p>
      </header>
      {notice && <DocImageNotice {...notice} />}
      <div className={`${styles.revisionPreview} ${readerStyles.markdown}`}>
        {revision.markdown ? (
          <Markdown
            content={revision.markdown}
            maxLength={MAX_DOC_BYTES}
            scale="document"
            images={images}
            session={workspace.session}
          />
        ) : (
          <p className="text-body-sm text-subtle">
            {revision.deleted ? "This doc is in Trash." : "Empty revision"}
          </p>
        )}
      </div>
    </section>
  );
}

export function DocHistoryMenu({
  doc,
  workspace,
  onSelect,
}: {
  doc: Doc;
  workspace: DocsWorkspace;
  onSelect(revision: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const { page, error, busy, retry } = useRevisions(
    doc,
    workspace,
    offset,
    cursors[offset / DOC_BODY_PAGE - 1],
    open,
  );
  const authors = useMemo(
    () =>
      open
        ? [...new Set(page?.revisions.map(({ event }) => event.pubkey))]
        : [],
    [page, open],
  );
  const author = useRevisionAuthors(workspace, doc.channel, authors);
  return (
    <MenuSubmenu
      onOpenChange={(open) => {
        setOpen(open);
        if (!open) {
          setOffset(0);
          setCursors([]);
        }
      }}
    >
      <MenuSubmenuTrigger>Revision history</MenuSubmenuTrigger>
      <MenuSubmenuPopup
        aria-label="Revision history"
        aria-busy={busy}
        style={{ inlineSize: "19rem", minInlineSize: 0 }}
      >
        {busy &&
          !page?.revisions.length &&
          ["latest", "previous"].map((row) => (
            <div
              key={row}
              aria-hidden="true"
              className={styles.revisionPlaceholder}
            >
              <Avatar alt="" fallback="" fallbackContent="" size="small" />
              <span className={`${styles.revision} flex-1`}>
                <span className="flex h-lh items-center">
                  <span className="h-2.5 w-3/5 rounded-full bg-affordance-disabled" />
                </span>
                <span className="flex h-lh items-center text-caption">
                  <span className="h-2 w-4/5 rounded-full bg-affordance-disabled" />
                </span>
              </span>
            </div>
          ))}
        {error && (
          <>
            <MenuNote role="alert">{error}</MenuNote>
            <MenuItem closeOnClick={false} onClick={retry}>
              Retry history
            </MenuItem>
          </>
        )}
        {page?.revisions.map((revision) => (
          <MenuItem
            key={revision.revision}
            disabled={busy || !!error}
            onClick={() => onSelect(revision.revision)}
          >
            <span aria-hidden="true" className="shrink-0">
              <DocAuthor
                {...author(revision.event.pubkey)}
                avatarOnly
                size="small"
              />
            </span>
            <span className={styles.revision}>
              <span
                className="truncate"
                title={revision.deleted ? undefined : revision.title}
              >
                {revision.deleted ? "Moved to Trash" : revision.title}
              </span>
              <span
                className={`${styles.revisionByline} text-caption text-subtle`}
              >
                <span className="truncate">
                  {author(revision.event.pubkey).name} ·{" "}
                  <DocTime doc={revision.event} />
                </span>
                <span
                  className={`${styles.revisionId} truncate`}
                  title={revision.revision}
                >
                  ·&nbsp;{revision.revision.slice(0, 8)}
                </span>
                {revision.revision === doc.revision && (
                  <span className="shrink-0">·&nbsp;Current</span>
                )}
              </span>
            </span>
          </MenuItem>
        ))}
        {!busy && page?.revisions.length === 0 && (
          <MenuNote>No retained revisions.</MenuNote>
        )}
        {page?.more && (
          <MenuItem
            disabled={busy}
            closeOnClick={false}
            onClick={() => {
              const next = page.nextCursor;
              if (next)
                setCursors([...cursors.slice(0, offset / DOC_BODY_PAGE), next]);
              setOffset(offset + DOC_BODY_PAGE);
            }}
          >
            Load older revisions
          </MenuItem>
        )}
        {page?.limited && (
          <MenuNote>
            More retained history exceeds this app’s page limit.
          </MenuNote>
        )}
        {offset > 0 && (
          <MenuItem
            disabled={busy}
            closeOnClick={false}
            onClick={() => {
              setOffset(Math.max(0, offset - DOC_BODY_PAGE));
            }}
          >
            Newer revisions
          </MenuItem>
        )}
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}

export function DocHistory({
  doc,
  workspace,
  canEdit,
  dirty,
  pending,
  restoreDisabled,
  error: saveError,
  onRestore,
  onClose,
  selection,
  trigger,
  visit,
}: {
  doc: Doc;
  workspace: DocsWorkspace;
  canEdit: boolean;
  dirty: boolean;
  pending: boolean;
  restoreDisabled: boolean;
  error: string;
  onRestore(revision: Doc): void;
  onClose(): void;
  selection: { revision?: string };
  trigger: RefObject<HTMLElement | null>;
  visit?: boolean;
}) {
  const revision = selection.revision;
  const { id, channel } = doc;
  const [loaded, setLoaded] = useState<Doc>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(!!revision);
  const [attempt, retry] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt retries the same revision.
  useEffect(() => {
    if (!revision) return;
    const controller = new AbortController();
    setBusy(true);
    setFailure("");
    setLoaded(undefined);
    void workspace
      .revision({ id, channel }, revision, controller.signal)
      .then((selected) => {
        controller.signal.throwIfAborted();
        setLoaded(selected);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(message(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [workspace, id, channel, revision, attempt]);
  const error = revision ? failure : "";
  const selected = loaded?.revision === revision ? loaded : undefined;
  const [confirm, setConfirm] = useState(false);
  const restoreButton = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      visit={visit ?? false}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Revision preview"
      description="Restoring saves this version as a new latest revision. All history is kept."
      size="wide"
      height="stable"
      preventClose={pending}
      finalFocus={trigger}
      actions={
        canEdit &&
        selected?.editable &&
        !selected.deleted &&
        (selected.revision !== doc.revision || dirty) && (
          <Button
            ref={restoreButton}
            disabled={restoreDisabled || busy || !!error}
            loading={pending}
            onClick={() => {
              if (dirty) setConfirm(true);
              else onRestore(selected);
            }}
          >
            Restore this version
          </Button>
        )
      }
    >
      {error && (
        <>
          <p role="alert">{error}</p>
          <Button onClick={() => retry((value) => value + 1)}>
            Retry history
          </Button>
        </>
      )}
      {saveError && <p role="alert">{saveError}</p>}
      {busy && <p role="status">Reading revision…</p>}
      {selected && (
        <DocRevisionPreview
          key={selected.revision}
          revision={selected}
          workspace={workspace}
          label="Selected revision"
        />
      )}
      {!busy && !error && !selected && (
        <p>Choose a version from Doc actions → Revision history.</p>
      )}
      {confirm && selected && (
        <AlertDialog
          title="Replace unsaved changes?"
          description="Restoring this version replaces your pending edits and saves immediately. All saved revisions are kept."
          finalFocus={restoreButton}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button variant="ghost" onClick={() => setConfirm(false)}>
                Cancel
              </Button>
              <Button
                disabled={restoreDisabled}
                onClick={() => {
                  setConfirm(false);
                  onRestore(selected);
                }}
              >
                Replace and restore
              </Button>
            </>
          }
        />
      )}
    </Dialog>
  );
}
