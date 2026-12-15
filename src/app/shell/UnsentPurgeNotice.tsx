import { useEffect } from "react";
import type { Communities } from "../../features/communities/service";
import { useRelayConnection } from "../../features/relay/react";
import { showHostToast } from "../../shared/design-system/ui/Toast";

/** Says when this device removed unsent messages that expired over 30 days
 * ago, so they never disappear silently. */
export function UnsentPurgeNotice({
  communities,
}: {
  communities: Communities;
}) {
  const { outbox } = useRelayConnection(communities.relay).session;
  useEffect(
    () =>
      outbox?.observePurged?.((count) => {
        showHostToast(
          `Removed ${count} unsent ${count === 1 ? "message" : "messages"} older than 30 days from this device.`,
          "info",
        );
      }),
    [outbox],
  );
  return null;
}
