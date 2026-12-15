// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DeliveryNotice } from "./DeliveryNotice";
import type { ChannelMessage } from "../relay/contracts";
import { OLD_EVENT_NOT_FOUND } from "../relay/outbox";
import { READ_STATE_TIMESTAMP_REFUSAL } from "../relay/read-state-host";
import { TOO_OLD_TO_RETRY } from "./delivery";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const row: ChannelMessage = {
  id: "message",
  channelId: "channel",
  authorId: "author",
  content: "Message",
  createdAt: 1,
  mentions: [],
  attachments: [],
  reactions: [],
  participants: [],
  replyCount: 0,
};

it.each(["sending", "accepted", "unknown", "failed"] as const)(
  "shows %s feedback without a retry handler, and hides it only when Retry is available",
  (delivery) => {
    const view = render(<DeliveryNotice row={{ ...row, delivery }} />);
    expect(screen.getByRole("status")).not.toHaveClass("sr-only");
    expect(
      screen.queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();
    view.rerender(
      <DeliveryNotice row={{ ...row, delivery }} retry={vi.fn()} />,
    );
    const canRetry = delivery === "unknown" || delivery === "failed";
    // An unsent message says so in sight; an unconfirmed one leaves it to Retry.
    expect(screen.getByRole("status").classList.contains("sr-only")).toBe(
      delivery === "unknown",
    );
    expect(!!screen.queryByRole("button", { name: "Retry" })).toBe(canRetry);
  },
);

it("offers Retry as soon as a pending send fails, and stays quiet while unconfirmed", () => {
  vi.useFakeTimers({ now: 100_050 });
  const pending = { ...row, createdAt: 100 };
  const retry = vi.fn();
  const view = render(
    <DeliveryNotice row={{ ...pending, delivery: "sending" }} retry={retry} />,
  );
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  view.rerender(
    <DeliveryNotice row={{ ...pending, delivery: "failed" }} retry={retry} />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Not sent.");
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  view.rerender(
    <DeliveryNotice row={{ ...pending, delivery: "unknown" }} retry={retry} />,
  );
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("explains a refused retry and stops offering it until the delivery changes", () => {
  const retry = vi.fn(() => {
    throw new Error("Retry this from the plugin that sent it.");
  });
  const view = render(
    <DeliveryNotice row={{ ...row, delivery: "failed" }} retry={retry} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Not sent. Retry this from the plugin that sent it.",
  );
  expect(screen.getByRole("status")).not.toHaveClass("sr-only");
  expect(
    screen.queryByRole("button", { name: "Retry" }),
  ).not.toBeInTheDocument();
  view.rerender(
    <DeliveryNotice row={{ ...row, delivery: "unknown" }} retry={retry} />,
  );
  expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
});

it("discards an unsent message from this device, and says why a discard failed", async () => {
  const discard = vi
    .fn()
    .mockRejectedValueOnce(new Error("This message changed in another window."))
    .mockResolvedValueOnce(undefined);
  render(
    <DeliveryNotice
      row={{ ...row, delivery: "failed" }}
      retry={vi.fn()}
      discard={discard}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Discard from this device" }),
  );
  expect(
    await screen.findByText(/This message changed in another window\./),
  ).toBeInTheDocument();
  expect(discard).toHaveBeenCalledWith(row.id);
});

it("shows why a message this device refused as too old can't be retried, with no Retry", () => {
  vi.useFakeTimers({ now: (1_000 + 16 * 60) * 1000 });
  render(
    <DeliveryNotice
      row={{
        ...row,
        createdAt: 1_000,
        delivery: "unknown",
        deliveryError: `Retry blocked: ${OLD_EVENT_NOT_FOUND}`,
      }}
      retry={vi.fn()}
    />,
  );
  const status = screen.getByRole("status");
  expect(status).toHaveTextContent(TOO_OLD_TO_RETRY);
  expect(status).not.toHaveClass("sr-only");
  expect(
    screen.queryByRole("button", { name: "Retry" }),
  ).not.toBeInTheDocument();
});

it("keeps Retry for the relay's timestamp refusal, even past its window here", () => {
  // Signed by a clock 20 minutes ahead: 16 minutes later this device counts
  // the message as old, but the relay sees it 4 minutes ahead and accepts it.
  vi.useFakeTimers({ now: (1_000 + 16 * 60) * 1000 });
  render(
    <DeliveryNotice
      row={{
        ...row,
        createdAt: 1_000,
        delivery: "unknown",
        deliveryError: `Retry blocked: ${READ_STATE_TIMESTAMP_REFUSAL}`,
      }}
      retry={vi.fn()}
    />,
  );
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  expect(screen.getByRole("status")).not.toHaveTextContent(TOO_OLD_TO_RETRY);
});
