import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  administerMember,
  type MemberResult,
} from "../../features/channel-members/administration";
import {
  canRemoveMember,
  canSetMemberRole,
  type MemberRole,
} from "../../features/channel-members/administration-protocol";
import { RecipientPicker } from "../../features/direct-messages/RecipientPicker";
import type { Recipient } from "../../features/direct-messages/usePeople";
import type { Navigation } from "../../features/navigation/controller";
import type { PageNavigation } from "../../features/navigation/service";
import {
  useVerifiedNames,
  withVerifiedNames,
} from "../../features/profiles/useVerifiedNames";
import type { ChannelSummary } from "../../features/relay/contracts";
import { useHeaderChannel } from "../../features/relay/listed-channel";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { selectProfiles } from "../../features/relay/profile-selection";
import { useIdentityNames } from "../../features/identity-names/react";
import { avatarMedia } from "../../shared/avatar-source";
import {
  CaretLeftIcon,
  CaretRightIcon,
  DotsThreeIcon,
  PlusIcon,
  UsersIcon,
  UsersPlusIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { AvatarStack } from "../../shared/design-system/ui/AvatarStack";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { FullPageSurface } from "../../shared/design-system/ui/FullPageSurface";
import { Field } from "../../shared/design-system/ui/Field";
import { Header, InlineHeader } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import styles from "./GroupsPage.module.css";

/** The Groups page's address; a group's own view adds `{ group: <channel id> }`. */
export const groupsTarget = {
  version: 1,
  kind: "page",
  pluginId: "buzz.channels",
  pageId: "groups",
} as const;

function groupParam(params: unknown) {
  const group =
    params && typeof params === "object" && !Array.isArray(params)
      ? (params as Readonly<Record<string, unknown>>).group
      : undefined;
  return typeof group === "string" && group ? group : undefined;
}

/** The page's routes: the list, or one group. */
export function isGroupsRoute(params: unknown) {
  if (!params || typeof params !== "object" || Array.isArray(params))
    return false;
  const keys = Object.keys(params);
  return (
    keys.length === 0 || (keys.length === 1 && groupParam(params) !== undefined)
  );
}

/** The group this visit opens, if any. */
export function groupRoute(navigation: PageNavigation | undefined) {
  const target = navigation?.target;
  return target?.kind === "page" && target.route?.version === 1
    ? groupParam(target.route.params)
    : undefined;
}

const message = (reason: unknown, fallback: string) =>
  reason instanceof Error && reason.message ? reason.message : fallback;
const people = (count: number) =>
  count === 1 ? "1 person" : `${count} people`;
const noPeople: Recipient[] = [];
const noKeys: readonly string[] = [];
/** Avatars a group row shows before its "+N". */
const faces = 3;

/** Groups: the active community's groups of people, listed and managed
 * through their channel's membership. Groups never join the channel list. */
export function GroupsPage({
  relay,
  navigator,
  navigation,
}: {
  relay: RelayData;
  navigator: Pick<Navigation, "open">;
  navigation?: PageNavigation | undefined;
}) {
  const connection = useRelayConnection(relay);
  const group = groupRoute(navigation);
  const open = (id?: string) =>
    void navigator.open({
      ...groupsTarget,
      ...(id ? { route: { version: 1, params: { group: id } } } : {}),
    });
  const partition =
    connection.status === "ready" ? (connection.scope ?? "") : "";
  const scope =
    connection.status === "ready"
      ? `${partition}:${connection.generation}`
      : "";
  const [creating, setCreating] = useState(false);
  // Without a group lookup there's no list to add to, nor any read to retry.
  const listing =
    connection.status === "ready" &&
    !group &&
    !!connection.session.channels.findGroups;
  return (
    <div className="h-full min-h-0">
      <FullPageSurface aria-label="Groups">
        <div data-buzz-ui="" className={styles.page}>
          <PanelHeader
            title={
              <PanelHeaderLabel
                title="Groups"
                icon={<UsersIcon size="1rem" />}
              />
            }
            actions={
              listing ? (
                <IconButton
                  hint="familiar"
                  size="sm"
                  variant="ghost"
                  aria-label="New group"
                  title="New group"
                  aria-haspopup="dialog"
                  icon={<PlusIcon size="1rem" aria-hidden="true" />}
                  onClick={() => setCreating(true)}
                />
              ) : undefined
            }
          />
          <div className={styles.body}>
            {connection.status !== "ready" ? (
              <p role="status" className="text-body text-subtle">
                {connection.status === "connecting"
                  ? "Connecting to your community…"
                  : "Connect to a community to see its groups."}
              </p>
            ) : group ? (
              <GroupDetail
                key={`${scope}:${group}`}
                session={connection.session}
                scope={partition}
                id={group}
                onBack={() => open()}
              />
            ) : (
              <GroupList
                key={scope}
                session={connection.session}
                scope={partition}
                creating={creating}
                onCreating={setCreating}
                onOpen={open}
              />
            )}
          </div>
        </div>
      </FullPageSurface>
    </div>
  );
}

/** Reads the community's groups once each time the list shows. */
function useGroups(session: RelaySession) {
  const [state, setState] = useState<{
    groups?: readonly ChannelSummary[];
    error?: string;
  }>({});
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt retries the read.
  useEffect(() => {
    const find = session.channels.findGroups;
    if (!find) {
      setState({ error: "Groups aren't available in this community." });
      return;
    }
    const controller = new AbortController();
    setState((current) => (current.groups ? { groups: current.groups } : {}));
    find({ signal: controller.signal }).then(
      (groups) => setState({ groups }),
      (error) => {
        if (!controller.signal.aborted)
          setState({ error: message(error, "Groups couldn't load.") });
      },
    );
    return () => controller.abort();
  }, [session, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

/** Each group's first few members, with their profile pictures. */
function useGroupFaces(
  session: RelaySession,
  groups: readonly ChannelSummary[] | undefined,
) {
  const key = [
    ...new Set(
      groups?.flatMap((group) => group.members?.slice(0, faces) ?? []) ?? [],
    ),
  ]
    .sort()
    .join(":");
  const ids = useMemo(() => (key ? key.split(":") : noKeys), [key]);
  const profiles = useMemo(
    () => selectProfiles(session.profiles, ids),
    [session.profiles, ids],
  );
  const profileMap = useSyncExternalStore(
    profiles.subscribe,
    profiles.snapshot,
  );
  useEffect(() => {
    if (ids.length)
      void session.profiles.ensure(ids, "background").catch(() => {});
  }, [session.profiles, ids]);
  const label = useIdentityNames(session.names);
  return (group: ChannelSummary) =>
    (group.members ?? noKeys).map((pubkey, index) => {
      if (index >= faces)
        return { id: pubkey, name: "", shape: "circle" } as const;
      const profile = profileMap.get(pubkey);
      return {
        id: pubkey,
        name: label(
          pubkey,
          profile?.name ?? abbreviatedPublicKey(pubkey) ?? "Member",
        ),
        src: avatarMedia(profile?.picture, session.media),
        shape: "circle",
      } as const;
    });
}

function GroupList({
  session,
  scope,
  creating,
  onCreating: setCreating,
  onOpen,
}: {
  session: RelaySession;
  scope: string;
  creating: boolean;
  onCreating(creating: boolean): void;
  onOpen(id: string): void;
}) {
  const { groups, error, retry } = useGroups(session);
  const facesOf = useGroupFaces(session, groups);
  const viewer = session.viewer;
  const mine = groups?.filter(
    (group) => viewer && group.members?.includes(viewer),
  );
  const others = groups?.filter(
    (group) => !viewer || !group.members?.includes(viewer),
  );
  const row = (group: ChannelSummary) => {
    const role = group.viewerRole && roleLabel[group.viewerRole];
    return (
      <PreferenceRow
        key={group.id}
        title={group.name}
        subtitle={people(group.members?.length ?? 0)}
        trailing={
          <span className={styles.trailing}>
            {role && <Badge>{role}</Badge>}
            <AvatarStack size="small" max={faces} items={facesOf(group)} />
            <CaretRightIcon size={16} aria-hidden="true" />
          </span>
        }
        onClick={() => onOpen(group.id)}
      />
    );
  };
  const newGroup = (
    <Button onClick={() => setCreating(true)}>
      <PlusIcon size={14} aria-hidden="true" /> New group
    </Button>
  );
  return (
    <section aria-label="Groups" className={styles.stack}>
      <p className="text-body text-subtle">
        Named lists of people in this community. Anyone here can see who's in a
        group.
      </p>
      <LoadingRegion
        statusVisibility="screen-reader"
        pending={!groups && !error}
        label="Loading groups…"
        feedback={
          error ? (
            <EmptyState
              icon={<UsersIcon />}
              title="Groups couldn't load"
              description={error}
              action={
                session.channels.findGroups ? (
                  <Button onClick={retry}>Try again</Button>
                ) : undefined
              }
            />
          ) : undefined
        }
      >
        {groups &&
          (groups.length ? (
            <div className={styles.stack}>
              {!!mine?.length && (
                <div className={styles.section}>
                  <InlineHeader title="Your groups" />
                  <SettingsGroup>{mine.map(row)}</SettingsGroup>
                </div>
              )}
              {!!others?.length && (
                <div className={styles.section}>
                  <InlineHeader title="Other groups" />
                  <SettingsGroup>{others.map(row)}</SettingsGroup>
                </div>
              )}
            </div>
          ) : (
            <EmptyState
              icon={<UsersIcon />}
              title="No groups yet"
              description="Create a group to keep a list of people you work with. You'll be its owner."
              action={newGroup}
            />
          ))}
      </LoadingRegion>
      {creating && (
        <NewGroupDialog
          session={session}
          scope={scope}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            onOpen(id);
          }}
        />
      )}
    </section>
  );
}

/** People chosen in a picker, named by their current verified names. */
function usePicked(session: RelaySession) {
  const [picked, setPicked] = useState<Recipient[]>(noPeople);
  const verified = useVerifiedNames(session, picked);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
  );
  const labels = useMemo(
    () => withVerifiedNames(picked, verified, profiles),
    [picked, verified, profiles],
  );
  return { picked, setPicked, labels };
}

/** Adds each person as a plain member, one fresh roster read at a time.
 * Tries everyone; returns who wasn't added and why, if anyone. */
export async function addPeople(
  session: RelaySession,
  group: string,
  keys: readonly string[],
) {
  const missed: string[] = [];
  let failure: string | undefined;
  let unconfirmed = false;
  for (const pubkey of keys) {
    const result: MemberResult = await administerMember(
      session.memberAdministration,
      group,
      pubkey,
      (role) => (role ? undefined : { expectedRole: "absent", role: "member" }),
    );
    if (result.status === "failed") {
      missed.push(pubkey);
      failure ??= result.error;
    } else if (result.status === "uncertain") unconfirmed = true;
  }
  if (!missed.length && !unconfirmed) return;
  const notice = unconfirmed
    ? "Some additions are unconfirmed. Check the member list before trying again."
    : "";
  const error = missed.length
    ? `${keys.length === 1 ? "Couldn't add that person." : `Couldn't add ${missed.length} of ${keys.length} people.`}${failure ? ` ${failure}` : ""}${notice ? ` ${notice}` : ""}`
    : notice;
  return { missed, error };
}

function NewGroupDialog({
  session,
  scope,
  onClose,
  onCreated,
}: {
  session: RelaySession;
  scope: string;
  onClose(): void;
  onCreated(id: string): void;
}) {
  const notify = useToastNotification();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const { picked, setPicked, labels } = usePicked(session);
  const [typed, setTyped] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // A creation left behind would confirm into a later dialog.
  const close = () => {
    session.channelCreation.forget();
    onClose();
  };
  const create = async () => {
    if (pending || !name.trim() || typed) return;
    setPending(true);
    setError("");
    try {
      const id = await session.channelCreation.create({
        name,
        description,
        visibility: "open",
        group: true,
      });
      const failed = await addPeople(
        session,
        id,
        picked.map((person) => person.pubkey),
      );
      if (failed) notify(failed.error, "error");
      onCreated(id);
    } catch (reason) {
      setError(message(reason, "The group couldn't be created."));
      setPending(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      preventClose={pending}
      title="New group"
      description="You'll be the owner. You can add admins and more people later."
      actions={
        <>
          <Button disabled={pending} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="prominent"
            loading={pending}
            disabled={!name.trim() || typed}
            onClick={() => void create()}
          >
            Create group
          </Button>
        </>
      }
    >
      <form
        className={styles.section}
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <Field label="Name" error={error || undefined}>
          <Input
            value={name}
            maxLength={120}
            disabled={pending}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="Description" optional>
          <Textarea
            rows={2}
            maxLength={1000}
            value={description}
            disabled={pending}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        <Field label="People" optional nativeLabel={false}>
          <RecipientPicker
            session={session}
            scope={scope}
            selected={picked}
            labels={labels}
            disabled={pending}
            peopleOnly
            maxRecipients={32}
            appearance="field"
            initiallyOpen={false}
            searchOnly
            onChange={setPicked}
            onTyped={setTyped}
          />
        </Field>
        <p className="text-body-sm text-subtle">
          Only owners and admins can add people. Anyone in the community can see
          who's in it.
        </p>
      </form>
    </Dialog>
  );
}

const roleLabel: Partial<Record<MemberRole, string>> = {
  owner: "Owner",
  admin: "Admin",
};

function GroupDetail({
  session,
  scope,
  id,
  onBack,
}: {
  session: RelaySession;
  scope: string;
  id: string;
  onBack(): void;
}) {
  const notify = useToastNotification();
  const viewer = session.viewer ?? "";
  const name = useHeaderChannel(session.channels, id, (group) =>
    group?.channelType === "group" ? group.name : undefined,
  );
  const description = useHeaderChannel(session.channels, id, (group) =>
    group?.channelType === "group" ? group.description : undefined,
  );
  // A group read by link or after a restart is not in discovery yet.
  const [lookup, setLookup] = useState("");
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt retries the read.
  useEffect(() => {
    if (name !== undefined) return;
    setLookup("");
    const find = session.channels.findGroups;
    if (!find) {
      setLookup("Groups aren't available in this community.");
      return;
    }
    const controller = new AbortController();
    void find({ signal: controller.signal, ids: [id] }).then(
      (groups) => {
        if (!groups.some((group) => group.id === id))
          setLookup("This group couldn't be found.");
      },
      (error) => {
        if (!controller.signal.aborted)
          setLookup(message(error, "This group couldn't load."));
      },
    );
    return () => controller.abort();
  }, [session, id, name, attempt]);
  // Only while the group is unread: once its name arrives, it was found.
  const known = name !== undefined;
  const missing = known ? "" : lookup;
  const admin = session.memberAdministration;
  const state = useSyncExternalStore(
    admin.subscribe,
    () => admin.snapshot(id),
    () => admin.snapshot(id),
  );
  // Members read only once the group is known: before that the read can't
  // tell it's a group anyone may see, and would fail for good.
  useEffect(() => {
    if (known) void admin.refresh(id).catch(() => {});
  }, [admin, id, known]);
  const authority = state.authority;
  const members = useMemo(
    () =>
      Object.keys(authority.roles).sort((a, b) =>
        a === viewer ? -1 : b === viewer ? 1 : 0,
      ),
    [authority.roles, viewer],
  );
  const profiles = useMemo(
    () => selectProfiles(session.profiles, members),
    [session.profiles, members],
  );
  const profileMap = useSyncExternalStore(
    profiles.subscribe,
    profiles.snapshot,
  );
  useEffect(() => {
    if (members.length)
      void session.profiles.ensure(members, "background").catch(() => {});
  }, [session.profiles, members]);
  const label = useIdentityNames(session.names);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string>();
  const change = async (
    pubkey: string,
    role: "admin" | "member" | "remove",
    current: MemberRole,
  ) => {
    setBusy(pubkey);
    // Done already only if the stored role is the target. Anything else
    // goes to the relay against the role this menu showed, so a change made
    // by someone else first fails as one, not silently.
    const result = await administerMember(admin, id, pubkey, (stored) =>
      (role === "remove" ? stored === undefined : stored === role)
        ? undefined
        : { expectedRole: current, role },
    );
    setBusy(undefined);
    if (result.status === "failed")
      notify(result.error ?? "That change didn't go through.", "error");
    else if (result.status === "uncertain")
      notify("That change is unconfirmed. Check the member list.", "info");
  };
  const title = name ?? (missing ? "Group" : "");
  const shown = state.status === "ready" || members.length > 0;
  return (
    <section aria-labelledby="group-page-title" className={styles.stack}>
      <div className={styles.pageHeader}>
        <div className={styles.navigation}>
          <IconButton
            aria-label="Back to Groups"
            title="Back to Groups"
            hint="familiar"
            icon={<CaretLeftIcon />}
            onClick={onBack}
          />
        </div>
        <div className={styles.heading}>
          <Header
            id="group-page-title"
            title={<span className={styles.pageTitle}>{title}</span>}
            subtitle={
              description ||
              "Owners and admins add and remove people. Anyone in the community can see who's in it."
            }
            actions={
              known && authority.canManage ? (
                <Button onClick={() => setAdding(true)}>
                  <UsersPlusIcon size={14} aria-hidden="true" /> Add people
                </Button>
              ) : undefined
            }
          />
        </div>
      </div>
      {missing ? (
        <EmptyState
          icon={<UsersIcon />}
          title="Group unavailable"
          description={missing}
          action={
            session.channels.findGroups ? (
              <Button onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </Button>
            ) : undefined
          }
        />
      ) : !known ? (
        <LoadingRegion
          statusVisibility="screen-reader"
          pending
          label="Loading group…"
        >
          {null}
        </LoadingRegion>
      ) : (
        <div className={styles.section}>
          <InlineHeader
            title={
              state.status === "ready" || members.length
                ? `Members · ${members.length}`
                : "Members"
            }
          />
          {/* A failed or unconfirmed change keeps the roles last read, with
              the error beside them. */}
          {shown && state.error && (
            <p role="alert" className="text-body-sm text-danger">
              {state.error}{" "}
              <Button
                variant="link"
                size="inline"
                onClick={() => void admin.refresh(id).catch(() => {})}
              >
                Try again
              </Button>
            </p>
          )}
          <LoadingRegion
            statusVisibility="screen-reader"
            pending={!shown && state.status !== "error"}
            label="Loading members…"
            feedback={
              !shown && state.status === "error" ? (
                <EmptyState
                  icon={<UsersIcon />}
                  title="Members couldn't load"
                  description={state.error}
                  action={
                    <Button
                      onClick={() => void admin.refresh(id).catch(() => {})}
                    >
                      Try again
                    </Button>
                  }
                />
              ) : undefined
            }
          >
            {shown && (
              <SettingsGroup>
                {members.map((pubkey) => {
                  const role = authority.roles[pubkey] ?? "unknown";
                  const profile = profileMap.get(pubkey);
                  const shown = label(
                    pubkey,
                    profile?.name ?? abbreviatedPublicKey(pubkey) ?? pubkey,
                  );
                  const canPromote = canSetMemberRole(
                    authority,
                    viewer,
                    pubkey,
                    role === "admin" ? "member" : "admin",
                  );
                  const canRemove = canRemoveMember(authority, viewer, pubkey);
                  return (
                    <PreferenceRow
                      key={pubkey}
                      icon={
                        <Avatar
                          alt=""
                          fallback={shown}
                          src={avatarMedia(profile?.picture, session.media)}
                          size="small"
                          shape="circle"
                        />
                      }
                      title={pubkey === viewer ? `${shown} (you)` : shown}
                      trailing={
                        canPromote || canRemove ? (
                          <span className={styles.trailing}>
                            {roleLabel[role] && (
                              <Badge>{roleLabel[role]}</Badge>
                            )}
                            <MenuRoot>
                              <MenuTrigger
                                render={
                                  <IconButton
                                    aria-label={`Options for ${shown}`}
                                    title={`Options for ${shown}`}
                                    size="xs"
                                    disabled={busy === pubkey}
                                    icon={
                                      <DotsThreeIcon
                                        size={16}
                                        aria-hidden="true"
                                      />
                                    }
                                  />
                                }
                              />
                              <MenuPopup align="end" size="compact">
                                {canPromote && (
                                  <MenuItem
                                    onClick={() =>
                                      void change(
                                        pubkey,
                                        role === "admin" ? "member" : "admin",
                                        role,
                                      )
                                    }
                                  >
                                    {role === "admin"
                                      ? "Remove admin"
                                      : "Make admin"}
                                  </MenuItem>
                                )}
                                {canRemove && (
                                  <MenuItem
                                    tone="danger"
                                    onClick={() =>
                                      void change(pubkey, "remove", role)
                                    }
                                  >
                                    Remove from group
                                  </MenuItem>
                                )}
                              </MenuPopup>
                            </MenuRoot>
                          </span>
                        ) : roleLabel[role] ? (
                          <Badge>{roleLabel[role]}</Badge>
                        ) : undefined
                      }
                    />
                  );
                })}
              </SettingsGroup>
            )}
          </LoadingRegion>
          {state.status === "ready" &&
            members.length <= 2 &&
            authority.canManage && (
              <p className="text-body-sm text-subtle">
                Add people so this group can own agents later.
              </p>
            )}
        </div>
      )}
      {adding && (
        <AddPeopleDialog
          session={session}
          scope={scope}
          group={id}
          members={members}
          onClose={() => setAdding(false)}
        />
      )}
    </section>
  );
}

function AddPeopleDialog({
  session,
  scope,
  group,
  members = noKeys,
  onClose,
}: {
  session: RelaySession;
  scope: string;
  group: string;
  members?: readonly string[];
  onClose(): void;
}) {
  const { picked, setPicked, labels } = usePicked(session);
  const [typed, setTyped] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const add = async () => {
    if (pending || !picked.length || typed) return;
    setPending(true);
    setError("");
    const failed = await addPeople(
      session,
      group,
      picked.map((person) => person.pubkey),
    );
    if (failed) {
      // Keep only who still needs adding, so trying again retries them.
      // With none missed, the rest went out unconfirmed: keep none.
      setPicked((current) =>
        current.filter((person) => failed.missed.includes(person.pubkey)),
      );
      setError(failed.error);
      setPending(false);
    } else onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      preventClose={pending}
      title="Add people"
      description="They can see the group and its members. Only owners and admins can add people."
      actions={
        <>
          <Button disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="prominent"
            loading={pending}
            disabled={!picked.length || typed}
            onClick={() => void add()}
          >
            Add
          </Button>
        </>
      }
    >
      <Field label="People" error={error || undefined} nativeLabel={false}>
        <RecipientPicker
          session={session}
          scope={scope}
          selected={picked}
          labels={labels}
          disabled={pending}
          excludedPubkeys={members}
          peopleOnly
          maxRecipients={32}
          appearance="field"
          searchOnly
          onChange={setPicked}
          onTyped={setTyped}
        />
      </Field>
    </Dialog>
  );
}
