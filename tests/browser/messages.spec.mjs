import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";
import { animationsSettled } from "./animations.mjs";
import { pauseClock } from "./clock.mjs";
import { scrollDownTo, settle, walkRows } from "./timeline.mjs";

const fixtureImage = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#666"/></svg>`;

function fixtureMediaPlugin() {
  return {
    name: "messages-fixture-media",
    configureServer(server) {
      server.middlewares.use("/api/relay/media", (req, res, next) => {
        if (req.method !== "GET") return next();
        const url = new URL(req.url ?? "", "http://fixture.local");
        const target = url.searchParams.get("url") ?? "";
        if (!target.startsWith("https://fixture.test/media/")) return next();
        res.writeHead(200, {
          "Content-Type": "image/svg+xml",
          "Content-Length": Buffer.byteLength(fixtureImage),
        });
        res.end(fixtureImage);
      });
    },
  };
}

function createMessagesServer() {
  return createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [fixtureMediaPlugin(), react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
}

async function withMessagesFixture(page, run, search = "") {
  const server = await createMessagesServer();
  await server.listen();
  try {
    const address = server.httpServer.address();
    await page.goto(
      `http://127.0.0.1:${address.port}/tests/fixtures/messages.html${search}`,
    );
    await run();
  } finally {
    await server.close();
  }
}

async function visibleBox(locator) {
  await expect(locator).toBeVisible();
  await expect
    .poll(async () => {
      const box = await locator.boundingBox();
      return box && box.width > 0 && box.height > 0;
    })
    .toBeTruthy();
  const box = await locator.boundingBox();
  if (!box) throw new Error("Expected nonzero layout box");
  return box;
}

function containedWithin(inner, outer) {
  const epsilon = 1;
  expect(inner.x).toBeGreaterThanOrEqual(outer.x - epsilon);
  expect(inner.y).toBeGreaterThanOrEqual(outer.y - epsilon);
  expect(inner.x + inner.width).toBeLessThanOrEqual(
    outer.x + outer.width + epsilon,
  );
  expect(inner.y + inner.height).toBeLessThanOrEqual(
    outer.y + outer.height + epsilon,
  );
}

test("media review stage contains portrait video and image media", async ({
  page,
}) => {
  await withMessagesFixture(page, async () => {
    await page.setViewportSize({ width: 900, height: 700 });
    const fixtureUrl = page.url();
    await page.goto(`${fixtureUrl}?portraitVideo`);
    const stage = page.getByTestId("portrait-video-stage");
    const video = stage.locator("video");
    await video.evaluate((element) => {
      element.style.aspectRatio = "9 / 16";
    });
    containedWithin(await visibleBox(video), await visibleBox(stage));
    await page.goto(fixtureUrl);

    await page
      .getByRole("button", { name: "Review image", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Image viewer" });
    await expect(dialog).toBeVisible();
    const reviewStage = dialog.locator('[class*="mediaReviewStage"]');
    const imageStage = dialog.locator('[class*="imageReviewStage"]');
    const image = imageStage.locator("img");
    await expect(image).toHaveJSProperty("complete", true);
    containedWithin(
      await visibleBox(imageStage),
      await visibleBox(reviewStage),
    );
    containedWithin(await visibleBox(image), await visibleBox(imageStage));
  });
});

// Browser-only: scoped tokens and inherited aliases resolve at different owners.
// Exercise the production viewer opened from a light host, not a styled stand-in.
test("inline video controls follow playback, hover and keyboard focus", async ({
  page,
}) => {
  await withMessagesFixture(page, async () => {
    await page.goto(
      new URL("/tests/fixtures/media-review.html", page.url()).href,
    );
    const preview = page.locator("[data-video-preview]").first();
    const video = preview.locator("video");
    const play = preview.getByRole("button", {
      name: "Play video",
      exact: true,
    });
    const expand = preview.getByRole("button", {
      name: "Open video fullscreen",
    });
    const timeline = preview.getByRole("slider", { name: "Video progress" });
    const controlRow = timeline.locator("..").locator("..");
    const controls = () => [
      preview.getByRole("button", { name: /^(Play|Pause) video$/ }),
      controlRow.locator(":scope > span").first(),
      expand,
    ];
    const finePointer = await page.evaluate(
      () => matchMedia("(hover: hover) and (pointer: fine)").matches,
    );
    test.skip(
      !finePointer,
      "Browser project does not expose a hover-capable fine pointer.",
    );
    await expect(timeline).toBeEnabled();
    await page.mouse.move(1, 1);
    await expect(play).toHaveCSS("opacity", "1");
    await expect(expand).toHaveCSS("opacity", "0");
    await preview.hover({ position: { x: 8, y: 8 } });
    await expect(expand).toHaveCSS("opacity", "1");
    await page.mouse.move(1, 1);
    await expect(expand).toHaveCSS("opacity", "0");
    await play.focus();
    await page.keyboard.press("Tab");
    await expect(
      preview.getByRole("button", { name: "Video volume", exact: true }),
    ).toBeFocused();
    await expect(expand).toHaveCSS("opacity", "1");
    await page
      .getByRole("link", { name: "Open image attachment", exact: true })
      .first()
      .focus();
    await expect(expand).toHaveCSS("opacity", "0");
    // Keep playback active throughout the visibility assertions, independent
    // of clip length: a zero rate plays without advancing the clock. Not
    // `loop`: on Linux WebKit, a seek back to 0 during playback leaves this
    // clip re-seeking to 0 and stalling, and in CI the Pause click then left
    // the video playing.
    await video.evaluate((element) => {
      element.playbackRate = 0;
    });
    await play.click();
    await expect(video).toHaveJSProperty("paused", false);
    await page.mouse.move(1, 1);
    for (const control of controls())
      await expect(control).toHaveCSS("opacity", "0");
    await preview.hover({ position: { x: 8, y: 8 } });
    for (const control of controls())
      await expect(control).toHaveCSS("opacity", "1");
    await page.mouse.move(1, 1);
    for (const control of controls())
      await expect(control).toHaveCSS("opacity", "0");
    await preview.getByRole("button", { name: "Pause video" }).focus();
    await page.keyboard.press("Tab");
    await expect(
      preview.getByRole("button", { name: "Video volume", exact: true }),
    ).toBeFocused();
    for (const control of controls())
      await expect(control).toHaveCSS("opacity", "1");
    await page
      .getByRole("link", { name: "Open image attachment", exact: true })
      .first()
      .focus();
    for (const control of controls())
      await expect(control).toHaveCSS("opacity", "0");
    await preview.hover({ position: { x: 8, y: 8 } });
    await preview.getByRole("button", { name: "Pause video" }).click();
    await expect(video).toHaveJSProperty("paused", true);
    await page.mouse.move(1, 1);
    await expect(play).toHaveCSS("opacity", "1");
    await expect(controlRow.locator(":scope > span").first()).toHaveCSS(
      "opacity",
      "1",
    );
    await expect(expand).toHaveCSS("opacity", "0");
  });
});

// Independent source consumer proves safe ordinary-prop reuse, with real React,
// thread reader and durable outbox. No developer env, broker, credentials or relay.
test("media review hands off the thread draft, contains focus and keeps narrow controls reachable", async ({
  page,
}) => {
  const server = await createMessagesServer();
  await server.listen();
  try {
    const address = server.httpServer.address();
    await page.goto(
      `http://127.0.0.1:${address.port}/tests/fixtures/messages.html`,
    );
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const draft = thread.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    await draft.fill("Draft handoff");
    const trigger = page.getByRole("button", {
      name: "Review image",
      exact: true,
    });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Image viewer" });
    await expect(dialog).toBeVisible();
    await expect(thread).toHaveCount(0);
    const reviewDraft = dialog.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    await expect(reviewDraft).toHaveText("Draft handoff");
    await page.setViewportSize({ width: 320, height: 720 });
    await expect(
      dialog.getByRole("button", { name: "Next image" }),
    ).toBeInViewport();
    await expect(
      dialog.getByRole("link", { name: "Download image" }),
    ).toBeInViewport();
    await dialog
      .getByRole("link", { name: "Open image attachment" })
      .last()
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(
      dialog.getByRole("region", { name: "Media comments" }),
    ).toBeVisible();
    const activeDraft = dialog.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    await activeDraft.press("Enter");
    await expect(activeDraft).toHaveText("");
    const close = dialog.getByRole("button", {
      name: "Close fullscreen viewer",
    });
    await close.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(
      page
        .getByRole("complementary", { name: "Thread", exact: true })
        .getByRole("textbox", { name: "Reply to thread", exact: true }),
    ).toHaveText("");
  } finally {
    await server.close();
  }
});

test("shared thread UI auto-loads, follows live replies, retries and isolates retargeted drafts", async ({
  page,
}) => {
  const server = await createMessagesServer();
  const errors = watchPageErrors(page);
  try {
    await server.listen();
    const address = server.httpServer.address();
    await page.goto(
      `http://127.0.0.1:${address.port}/tests/fixtures/messages.html`,
    );
    await page.evaluate(() => window.messagesFixture.activate());
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.extensionsActive()),
      )
      .toContain("custom");
    const feed = page.getByRole("region", { name: "Channel message history" });
    await expect(
      feed.getByRole("heading", { name: "Channel Markdown", level: 2 }),
    ).toBeVisible();
    await expect(
      feed.getByText("Virtualized channel row", { exact: true }),
    ).toHaveCSS("font-weight", /^(650|700)$/);
    const feedIndentation = await feed.evaluate(() => {
      const nested = [...document.querySelectorAll("li")].find(
        (item) => item.textContent?.trim() === "channel nested",
      );
      const outer = nested?.parentElement?.parentElement;
      if (!(outer instanceof HTMLLIElement) || !nested)
        throw new Error("Missing channel nested ordered list");
      return {
        outer: outer.getBoundingClientRect().left,
        nested: nested.getBoundingClientRect().left,
      };
    });
    expect(feedIndentation.nested).toBeGreaterThan(feedIndentation.outer + 8);
    const panel = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const history = panel.getByRole("region", { name: "Thread messages" });
    await feed.evaluate((el) => {
      el.scrollTop = 0;
    });
    const feedAuthorAvatar = feed.locator(
      '[data-message-id="cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"] [data-avatar-shape]',
    );
    await expect(feedAuthorAvatar).toHaveAttribute(
      "data-avatar-shape",
      "circle",
    );
    const draft = panel.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    const choose = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    const gap = () =>
      history.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
    // One read brings the whole thread; the reader starts at its newest reply.
    await expect(
      history.getByRole("heading", { name: "Agent Markdown", level: 3 }),
    ).toBeInViewport();
    expect(
      await page.evaluate(() => window.messagesFixture.report.pages),
    ).toHaveLength(1);
    // Loading belongs to history; the composer retains its live region idle.
    // A message's toolbar keeps an empty status for its copy; none speaks.
    await expect(
      history.getByRole("status").filter({ hasText: /\S/ }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Load more replies", exact: true }),
    ).toHaveCount(0);
    await expect.poll(gap).toBeLessThan(2);
    await expect(
      history.getByRole("heading", { name: "Markdown reply", level: 2 }),
    ).toBeVisible();
    await expect(history.getByText("Bold", { exact: true })).toHaveCSS(
      "font-weight",
      /^(650|700)$/,
    );
    await expect(history.getByText("italic", { exact: true })).toHaveCSS(
      "font-style",
      "italic",
    );
    await expect(history.locator("del")).toHaveText("done");
    await expect(
      history
        .getByText("unordered one", { exact: true })
        .locator("xpath=ancestor::ul[1]"),
    ).toHaveCSS("list-style-type", "disc");
    const indentation = await history.evaluate(() => {
      const nested = [...document.querySelectorAll("li")].find(
        (item) => item.textContent?.trim() === "nested",
      );
      const outer = nested?.parentElement?.parentElement;
      if (!(outer instanceof HTMLLIElement) || !nested)
        throw new Error("Missing nested ordered list");
      return {
        outer: outer.getBoundingClientRect().left,
        nested: nested.getBoundingClientRect().left,
      };
    });
    expect(indentation.nested).toBeGreaterThan(indentation.outer + 8);
    await expect(history.getByAltText(":_lead:")).toBeVisible();
    await expect(history.getByAltText(":trail_:")).toBeVisible();
    const threadAgentAvatar = history
      .getByRole("heading", { name: "Agent Markdown" })
      .locator("xpath=ancestor::*[@data-message-id][1]")
      .locator("[data-avatar-shape]")
      .first();
    await expect(threadAgentAvatar).toHaveAttribute(
      "data-avatar-shape",
      "squircle",
    );
    await page.evaluate(() => {
      document.documentElement.dataset.colorMode = "dark";
    });
    await expect(
      history.getByText("Rendered from an agent envelope", { exact: true }),
    ).toHaveCSS("font-weight", /^(650|700)$/);
    await expect(
      history.locator("code").filter({ hasText: "agent-code" }),
    ).toBeVisible();
    // A <br> count misses a second line box caused by inherited pre-wrap.
    // Measure the actual first/second text baselines in both shared surfaces.
    for (const surface of [feed, history]) {
      const paragraph = surface
        .locator("p")
        .filter({ hasText: /^first\s*second$/ });
      await expect(paragraph.locator("br")).toHaveCount(1);
      const geometry = await paragraph.evaluate((element) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const tops = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const word of ["first", "second"]) {
            const start = node.textContent.indexOf(word);
            if (start < 0) continue;
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + word.length);
            tops.push(range.getBoundingClientRect().top);
          }
        }
        return {
          tops,
          height: element.getBoundingClientRect().height,
          lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
        };
      });
      expect(geometry.tops).toHaveLength(2);
      expect(
        Math.abs(geometry.tops[1] - geometry.tops[0] - geometry.lineHeight),
      ).toBeLessThan(1);
      expect(Math.abs(geometry.height - 2 * geometry.lineHeight)).toBeLessThan(
        1,
      );
    }
    await expect(history.locator("pre code")).toHaveCSS(
      "white-space",
      "pre-wrap",
    );
    await expect(history.locator("pre code")).toHaveCSS(
      "overflow-wrap",
      "anywhere",
    );
    await expect(history.locator("table")).toContainText("wide-column-one-");
    await expect(history.locator("pre code")).toContainText("wide-content-");
    // Exercise native popup navigation without depending on a public website.
    await page.context().route("https://example.com/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<p>External destination</p>",
      }),
    );
    const safeLink = history.getByRole("link", { name: "Safe link" });
    await expect(safeLink).toHaveAttribute("href", "https://example.com/path");
    await expect(safeLink).toHaveAttribute("rel", "noopener noreferrer");
    const pagesBefore = page.context().pages().length;
    await safeLink.click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.links.at(-1)),
      )
      .toBe("https://example.com/path");
    expect(page.context().pages()).toHaveLength(pagesBefore);
    const unhandled = history.getByRole("link", { name: "Unhandled link" });
    const popup = page.waitForEvent("popup");
    await unhandled.click();
    const external = await popup;
    await external.waitForLoadState("domcontentloaded");
    expect(external.url()).toBe("https://example.com/unhandled");
    await external.close();
    // Observe after React's delegated handler, then suppress only the browser's
    // cross-origin background tab (which crashes headless Chromium). Native
    // unhandled navigation is exercised above; here we verify modifier ownership.
    const stopObserving = await safeLink.evaluateHandle((link) => {
      const observe = (event) => {
        if (!event.composedPath().includes(link)) return;
        link.dataset.modifiedClick = JSON.stringify({
          prevented: event.defaultPrevented,
          modified: event.ctrlKey || event.metaKey,
        });
        event.preventDefault();
      };
      document.addEventListener("click", observe);
      return () => document.removeEventListener("click", observe);
    });
    try {
      await safeLink.click({ modifiers: ["ControlOrMeta"] });
      await expect(safeLink).toHaveAttribute(
        "data-modified-click",
        JSON.stringify({ prevented: false, modified: true }),
      );
      expect(
        await page.evaluate(() => window.messagesFixture.report.links.length),
      ).toBe(2);
    } finally {
      await stopObserving.evaluate((stop) => stop());
      await stopObserving.dispose();
    }
    await history.evaluate((element) => {
      for (const selector of ["pre code", "table"]) {
        const item = element.querySelector(selector);
        if (!(item instanceof HTMLElement))
          throw new Error(`Missing ${selector}`);
        if (
          item.getBoundingClientRect().right >
          element.getBoundingClientRect().right + 1
        )
          throw new Error(`${selector} overflows the thread`);
        if (selector === "table" && item.scrollWidth <= item.clientWidth)
          throw new Error(
            `${selector} does not provide local horizontal scrolling`,
          );
        if (selector === "pre code" && item.scrollWidth > item.clientWidth)
          throw new Error("Fenced code does not wrap inside the thread");
      }
    });
    // The divider ends the original's bubble group; it retains its avatar,
    // and the first reply starts a separate group even with the same author.
    // The original and its images are taller than the thread, so read it at
    // the top, then go down to the first reply.
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await settle(page, history);
    const threadRoot = history
      .getByText("First root", { exact: true })
      .locator("xpath=ancestor::*[@data-message-id][1]");
    await expect(threadRoot).toBeInViewport();
    await expect(threadRoot.locator("[data-layout]")).not.toHaveAttribute(
      "data-stack-next",
    );
    await expect(threadRoot.locator("[data-avatar-shape]")).toHaveAttribute(
      "data-avatar-shape",
      "circle",
    );
    const firstReply = history
      .getByText("Reply with image", { exact: true })
      .locator("xpath=ancestor::*[@data-message-id][1]");
    await scrollDownTo(history, firstReply);
    await expect(firstReply.locator("[data-layout]")).not.toHaveAttribute(
      "data-stack-previous",
    );
    // Replies still group together, with the avatar on their first human row.
    await expect(
      firstReply.locator("[data-avatar-shape]").first(),
    ).toHaveAttribute("data-avatar-shape", "circle");
    await history.evaluate((el) => {
      el.scrollTop = 100;
      el.dispatchEvent(new Event("scroll"));
    });
    await settle(page, history);
    await page.evaluate(() => window.messagesFixture.live());
    await expect(
      history.getByRole("button", { name: "1 new message", exact: true }),
    ).toBeVisible();
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(100);
    await draft.fill("keep first draft");
    await choose("Second root");
    await expect(draft).toHaveJSProperty("value", "");
    // The other thread opens on its own latest reply from one read. Its nine
    // replies are there to read, and none of the first thread's.
    await expect(
      history.getByText("Second root reply 8", { exact: true }),
    ).toBeInViewport();
    await expect.poll(gap).toBeLessThan(2);
    const pages = await page.evaluate(
      () => window.messagesFixture.report.pages,
    );
    expect(pages).toHaveLength(2);
    await walkRows(
      history,
      await page.evaluate(
        (root) => window.messagesFixture.replyIds(root),
        pages[1],
      ),
      "ol [data-message-id]",
    );
    await draft.fill("reject second reply");
    await draft.press("Enter");
    await expect(draft).toHaveJSProperty("value", "");
    await expect(panel.getByText("Not sent.", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(
      panel.getByRole("button", { name: "Retry", exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByText("reject second reply", { exact: true }),
    ).toHaveCount(1);
    // Retry removes its control while queued; wait for the actual second publish.
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.publications.length),
      )
      .toBe(2);
    const delivery = await page.evaluate(() => window.messagesFixture.report);
    expect(delivery.signings).toHaveLength(1);
    expect(delivery.publications).toHaveLength(2);
    expect(delivery.publications[0]).toEqual(delivery.publications[1]);
    await choose("First root");
    await expect(draft).toHaveJSProperty("value", "keep first draft");
    await page
      .getByRole("textbox", { name: "Message #one", exact: true })
      .fill("keep channel draft");
    await choose("Other channel root");
    await expect(draft).toHaveJSProperty("value", "");
    await expect(
      page.getByRole("textbox", { name: "Message #two", exact: true }),
    ).toHaveJSProperty("value", "");
    await choose("First root");
    await expect(draft).toHaveJSProperty("value", "keep first draft");
    await expect(
      page.getByRole("textbox", { name: "Message #one", exact: true }),
    ).toHaveJSProperty("value", "keep channel draft");
    await choose("Switch scope");
    await expect(draft).toHaveJSProperty("value", "");
    await choose("Switch scope");
    await expect(draft).toHaveJSProperty("value", "keep first draft");
    for (const kind of [9, 40002]) {
      const id = await page.evaluate(
        (value) => window.messagesFixture.deep(value),
        kind,
      );
      const literal = history
        .locator(`[data-message-id="${id}"]`)
        .getByText("literal deep message", { exact: false });
      await expect(literal).toBeInViewport();
      await expect(literal).toHaveCSS("white-space", "pre-wrap");
    }
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await server.close();
  }
});

// Browser-only: real hit testing must reject suggestions painted behind the modal.
// DOM visibility alone cannot prove the listbox is visible or pointer-accessible.
test("media review completions stay visible and preserve modal keyboard ownership", async ({
  page,
}) => {
  const server = await createMessagesServer();
  await server.listen();
  try {
    const address = server.httpServer.address();
    await page.goto(
      `http://127.0.0.1:${address.port}/tests/fixtures/messages.html`,
    );
    await page.evaluate(() => window.messagesFixture.activate());
    const trigger = page.getByRole("button", {
      name: "Review image",
      exact: true,
    });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Image viewer" });
    const input = dialog.getByRole("textbox", { name: "Reply to thread" });
    const topmost = (option) =>
      option.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          ),
        );
      });
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 950 });
      await input.fill("@Fixture");
      const mention = page
        .getByRole("listbox", {
          name: "Mention suggestions",
        })
        .getByRole("option")
        .first();
      await expect(mention).toContainText("Fixture Reader");
      await expect.poll(() => topmost(mention)).toBe(true);
      await mention.click();
      await expect(input).toHaveJSProperty("value", "@Fixture Reader ");
      await expect(input).toBeFocused();
      await expect(input.locator(".inline-chip")).toContainText(
        "Fixture Reader",
      );
      for (const key of ["Enter", "Tab"]) {
        await input.fill(":smile");
        const emoji = page
          .getByRole("listbox", {
            name: "Emoji suggestions",
          })
          .getByRole("option")
          .first();
        await expect(emoji).toContainText(":smile:");
        await expect.poll(() => topmost(emoji)).toBe(true);
        await input.press(key);
        await expect(input).toHaveJSProperty("value", "😄 ");
        await expect(input).toBeFocused();
        await expect(page.getByRole("listbox")).toHaveCount(0);
      }
    }
    await input.fill(":smile");
    await expect(page.getByRole("option").first()).toBeVisible();
    await input.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(input).toBeFocused();
    await input.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(
      await page.evaluate(() => window.messagesFixture.report.publications),
    ).toEqual([]);
  } finally {
    await server.close();
  }
});

test("exact reply media keeps its selected attachment and canonical thread", async ({
  page,
}) => {
  const server = await createMessagesServer();
  await server.listen();
  try {
    const address = server.httpServer.address();
    await page.goto(
      `http://127.0.0.1:${address.port}/tests/fixtures/messages.html`,
    );
    await page.evaluate(() => window.messagesFixture.activate());
    await page
      .getByRole("button", { name: "Review exact reply image" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Image viewer" });
    await expect(dialog).toBeVisible();
    const comments = dialog.getByRole("region", { name: "Media comments" });
    await expect(comments).toContainText("Reply with image");
    const exactReplyId = await page.evaluate(
      () => window.messagesFixture.report.exactReplyId,
    );
    const reply = comments.locator(`[data-message-id="${exactReplyId}"]`);
    // The day divider names the reply's local day ("Today").
    const commentDay = await reply.locator("time").evaluate((time) => {
      const date = new Date(time.dateTime);
      return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map((part) => String(part).padStart(2, "0"))
        .join("-");
    });
    await expect(
      comments.locator(`[data-day="${commentDay}"]`).first(),
    ).toBeVisible();
    await reply.hover();
    const addReaction = reply.getByTestId("reaction-row").getByRole("button", {
      name: "Add reaction",
      exact: true,
    });
    await expect(addReaction).toBeVisible();
    await addReaction.click();
    const search = page.locator('em-emoji-picker input[type="search"]');
    await search.fill("grinning");
    await page.getByRole("button", { name: "😀", exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.publications.length),
      )
      .toBe(1);
    const reaction = await page.evaluate(
      () => window.messagesFixture.report.publications[0],
    );
    expect(reaction.kind).toBe(7);
    expect(reaction.content).toBe("😀");
    expect(reaction.tags).toContainEqual(["e", exactReplyId]);
    const draft = dialog.getByRole("textbox", { name: "Reply to thread" });
    await draft.fill("Canonical exact feedback");
    await draft.press("Enter");
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.publications.length),
      )
      .toBe(2);
    const publication = await page.evaluate(
      () => window.messagesFixture.report.publications[1],
    );
    const rootId = await page.evaluate(
      () => window.messagesFixture.report.rootId,
    );
    expect(publication.tags).toContainEqual(["e", rootId, "", "reply"]);
  } finally {
    await server.close();
  }
});

// Browser-only: WebKit adds an `overflow-x: auto` scrollbar after flex and grid
// ancestors take their heights, so a virtual row keeps its old height: the next
// row overlaps an added scrollbar, and a removed one leaves a gap. Playwright
// WebKit uses overlay scrollbars on macOS, so these rules emulate scrollbars
// that take space; WebKit ignores ::-webkit-scrollbar while the standard
// scrollbar properties are set.
const spaceTakingScrollbars = `* { scrollbar-width: auto !important; scrollbar-color: auto !important; }
::-webkit-scrollbar { width: 12px; height: 12px; }
::-webkit-scrollbar-thumb { background: gray; }`;

test("message tables keep their scrollbar inside the row across resizes and edits", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName === "chromium",
    "Headless Chromium hides every scrollbar, and lays out an added one with its ancestors",
  );
  await page.addInitScript((css) => {
    const style = document.createElement("style");
    style.textContent = css;
    // Virtua measures a row from its first layout, so record whether each
    // table's message contains it as soon as React inserts it.
    const mounts = [];
    window.tableMounts = mounts;
    new MutationObserver((records) => {
      if (!style.isConnected) document.head?.append(style);
      for (const { addedNodes } of records)
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue;
          const tables = node.matches("table")
            ? [node]
            : node.querySelectorAll("table");
          for (const table of tables)
            if (table.closest('[aria-label="Channel message history"]'))
              mounts.push(
                Math.abs(
                  table.parentElement.getBoundingClientRect().bottom -
                    table.getBoundingClientRect().bottom,
                ) < 0.5,
              );
        }
    }).observe(document, { childList: true, subtree: true });
  }, spaceTakingScrollbars);
  await withMessagesFixture(page, async () => {
    const feed = page.getByRole("region", { name: "Channel message history" });
    await expect(feed.getByRole("table")).toHaveCount(2);
    // Row ids from the fixture: a wide table, a narrower one, then a follow-up.
    const layout = (id, nextId) =>
      feed.evaluate(
        (root, [id, nextId]) => {
          const table = root.querySelector(`[data-message-id="${id}"] table`);
          const next = root.querySelector(
            `[data-message-id="${nextId}"] [data-message-action-anchor]`,
          );
          const box = table.getBoundingClientRect();
          const style = getComputedStyle(table);
          const borders =
            Number.parseFloat(style.borderTopWidth) +
            Number.parseFloat(style.borderBottomWidth);
          return {
            scrolls: table.scrollWidth > table.clientWidth,
            scrollbar: table.offsetHeight - table.clientHeight > borders,
            // The table is its message's only content, so its box is the row's.
            contained:
              Math.abs(
                table.parentElement.getBoundingClientRect().bottom - box.bottom,
              ) < 0.5,
            clear: next.getBoundingClientRect().top >= box.bottom,
          };
        },
        [id.repeat(64), nextId.repeat(64)],
      );
    const wide = () => layout("c", "d");
    const narrower = () => layout("d", "e");
    const scrolling = {
      scrolls: true,
      scrollbar: true,
      contained: true,
      clear: true,
    };
    const fitting = { ...scrolling, scrolls: false, scrollbar: false };
    const resize = (width) =>
      // The fixture's fixed-width flex host stands in for a resized pane.
      feed.evaluate((element, width) => {
        element.parentElement.style.width = `${width}px`;
      }, width);

    await expect.poll(wide).toEqual(scrolling);
    await expect.poll(narrower).toEqual(fitting);
    // Both tables have mounted; each was contained in its first layout.
    expect(await page.evaluate(() => window.tableMounts)).toEqual([true, true]);
    await resize(400);
    await expect.poll(narrower).toEqual(scrolling);
    await resize(900);
    await expect.poll(narrower).toEqual(fitting);
    await expect.poll(wide).toEqual(scrolling);
    expect(
      await feed.evaluate((root, id) => {
        const table = root.querySelector(`[data-message-id="${id}"] table`);
        table.scrollLeft = table.scrollWidth;
        return table.scrollLeft;
      }, "c".repeat(64)),
    ).toBeGreaterThan(0);

    const editor = page.getByRole("textbox", { name: "Table markdown" });
    const short = "| A |\n| --- |\n| B |";
    await editor.fill(short);
    await expect.poll(narrower).toEqual(fitting);
    const table = feed.getByRole("table").nth(1);
    // Cap the content box at the fitting table's width. Wider text must change
    // scrollWidth without growing the table or replacing its React DOM node.
    const width = await table.evaluate((element) => {
      window.editedTable = element;
      const width = element.getBoundingClientRect().width;
      element.parentElement.style.width = `${width}px`;
      return width;
    });
    const expectSameTable = async () => {
      expect(
        await table.evaluate((element) => element === window.editedTable),
      ).toBe(true);
      expect((await table.boundingBox()).width).toBeCloseTo(width, 1);
    };
    await editor.fill(`| A |\n| --- |\n| ${"wide".repeat(100)} |`);
    await expect.poll(narrower).toEqual(scrolling);
    await expectSameTable();
    expect(
      await table.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
        return element.scrollLeft;
      }),
    ).toBeGreaterThan(0);
    await editor.fill(short);
    await expect.poll(narrower).toEqual(fitting);
    await expectSameTable();
  });
});

// Browser-only: the shared Button keeps labels on one line, so only layout
// shows a long conversation name reflowing inside the pane instead of clipping.
test("a thread's long conversation name wraps inside its pane and opens from the keyboard", async ({
  page,
}) => {
  await watchPageErrors(page);
  await withMessagesFixture(
    page,
    async () => {
      // A narrow pane with enlarged text, where the name needs two lines.
      await page.setViewportSize({ width: 820, height: 900 });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "150%";
      });
      const thread = page.getByRole("complementary", { name: "Thread" });
      const link = thread.getByRole("button", {
        name: "#release-coordination-for-client-platform-migrations-in-production",
      });
      const linkBox = await visibleBox(link);
      containedWithin(linkBox, await visibleBox(thread));
      const lineHeight = await link.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).lineHeight),
      );
      expect(linkBox.height).toBeGreaterThan(lineHeight * 1.5);
      await link.focus();
      await page.keyboard.press("Enter");
      await expect
        .poll(() =>
          page.evaluate(() => window.messagesFixture.report.parentOpens),
        )
        .toBe(1);
    },
    "?threadParent=1",
  );
});

// Browser-only contract: real wrapped Markdown height, inline expansion/focus,
// and attachment containment inside the sender's bubble in both themes.
test("forwarded snapshots remain readable without their source and expand inline", async ({
  page,
}) => {
  await withMessagesFixture(
    page,
    async () => {
      const card = page
        .getByRole("group", { name: /Forwarded message from Original Author/ })
        .first();
      await expect(card).toBeVisible();
      await expect(card).toContainText("Private conversation");
      const senderRow = card.locator("xpath=ancestor::*[@data-message-id][1]");
      await expect(
        senderRow.locator('img[src*="forwarder.png"]'),
      ).toBeVisible();
      await expect(card.locator('img[src*="forwarder.png"]')).toHaveCount(0);
      await expect(card).toContainText("A*B*");
      await expect(card.locator("em")).toHaveCount(0);
      await page.evaluate(() =>
        Object.assign(document.documentElement.dataset, {
          colorMode: "light",
          accent: "magenta",
          colorLevel: "high",
        }),
      );
      const link = card.getByRole("link", { name: "Reference", exact: true });
      await expect(link).toBeVisible();
      const colors = await link.evaluate((el) => {
        const group = el.closest('[role="group"]');
        return {
          ink: getComputedStyle(el).color,
          paper: getComputedStyle(group).backgroundColor,
          selectionInk: getComputedStyle(el, "::selection").color,
          selectionPaper: getComputedStyle(el, "::selection").backgroundColor,
        };
      });
      expect(colors.ink).not.toBe(colors.paper);
      expect(colors.selectionInk).not.toBe(colors.selectionPaper);

      await expect(
        card.getByRole("button", { name: "View original" }),
      ).toHaveCount(0);
      await expect(card).toContainText("Paragraph 30");
      const expand = card.getByRole("button", { name: "Show full message" });
      await expect(expand).toHaveAttribute("aria-expanded", "false");
      await expand.focus();
      await page.keyboard.press("Enter");
      await expect(
        card.getByRole("button", { name: "Show less" }),
      ).toBeFocused();
      await expect(
        card.getByRole("button", { name: "Show less" }),
      ).toHaveAttribute("aria-expanded", "true");
      for (const dark of [false, true]) {
        await page.evaluate(
          (dark) => document.documentElement.classList.toggle("dark", dark),
          dark,
        );
        for (const width of [1440, 480]) {
          await page.setViewportSize({ width, height: 950 });
          await page.evaluate(() => {
            document.documentElement.style.fontSize = "20px";
          });
          const box = await card.boundingBox();
          expect(box.width).toBeLessThanOrEqual(width);
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
          await expect(card.locator("img").first()).toBeVisible();
          for (const attachment of await card
            .locator("[data-message-attachments] img")
            .all()) {
            const bounds = await attachment.boundingBox();
            expect(bounds.x).toBeGreaterThanOrEqual(box.x);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(
              box.x + box.width,
            );
          }
        }
      }
    },
    "?forwarded",
  );
});

for (const privateSource of [false, true]) {
  test(`copies a forward into a thread composer and keeps the dialog compact (private=${privateSource})`, async ({
    page,
  }) => {
    await withMessagesFixture(
      page,
      async () => {
        await page.evaluate(() => window.messagesFixture.forwardClipboard());
        const card = page
          .getByRole("group", {
            name: /Forwarded message from Original Author/,
          })
          .first();
        await expect(card).toBeVisible();
        const row = card.locator("xpath=ancestor::*[@data-message-id][1]");
        await row.hover();
        await row.getByRole("button", { name: "More message actions" }).click();
        await expect(
          page.getByRole("menuitem", { name: "Copy as forward", exact: true }),
        ).toHaveCount(0);
        await page
          .getByRole("menuitem", { name: "Forward message", exact: true })
          .click();
        const dialog = page.getByRole("dialog", { name: "Forward message" });
        await expect(dialog).toBeVisible();
        const to = dialog.getByRole("combobox");
        await expect(to).toBeFocused();
        await expect(page.getByRole("listbox")).toHaveCount(0);
        const description = dialog.getByText(
          "Send a copy to people or a channel, with an optional note.",
        );
        const descBox = await description.boundingBox();
        const toBox = await to.boundingBox();
        expect(toBox.y - descBox.y - descBox.height).toBeLessThan(40);
        const preview = dialog.getByRole("group", {
          name: /Forwarded message from/,
        });
        const noteBox = await dialog
          .locator("[data-composer-dock]")
          .boundingBox();
        const previewBox = await preview.boundingBox();
        expect(Math.abs(previewBox.width - noteBox.width)).toBeLessThan(1);
        await dialog
          .getByRole("textbox", { name: "Note (optional)" })
          .fill("Please keep my review note");
        // The button shows its own copy, and where to paste it stands in the
        // dialog before any copy: a copy adds no line, resizes nothing and
        // raises no toast. Hold the clock so "Copied" stays until it is read.
        const copyForward = dialog.getByRole("button", {
          name: "Copy as forward",
          exact: true,
        });
        const pasteHint = dialog.getByText(
          "Paste the copy in any message box to forward it.",
        );
        await expect(pasteHint).toBeVisible();
        await expect(copyForward).toHaveAccessibleDescription(
          "Paste the copy in any message box to forward it.",
        );
        const layout = async () => [
          await copyForward.boundingBox(),
          await pasteHint.boundingBox(),
          await dialog.boundingBox(),
        ];
        // The dialog scales in as it opens. Measure once it has stopped.
        await animationsSettled(dialog, { subtree: true });
        await pauseClock(page);
        const atRest = await layout();
        await copyForward.click();
        await expect(copyForward).toHaveText("Copied");
        await expect(copyForward.locator(".tabler-icon-check")).toBeVisible();
        await expect(copyForward).toHaveAccessibleName("Copy as forward");
        await expect(
          dialog.getByRole("status").filter({ hasText: /^Copied$/ }),
        ).toHaveCount(1);
        expect(await layout()).toEqual(atRest);
        await page.clock.runFor(1500);
        await expect(copyForward).toHaveText("Copy as forward");
        // The clock a toast mounts on has run.
        await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
        expect(await layout()).toEqual(atRest);
        await page.clock.resume();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        if (privateSource)
          await page
            .getByRole("button", { name: "Other channel root", exact: true })
            .click();
        const form = page.getByRole("form", { name: "Reply to thread" });
        const editor = form.getByRole("textbox");
        await editor.evaluate((el) => {
          const data = new DataTransfer();
          data.setData("text/html", window.messagesFixture.copiedForward.html);
          data.setData("text/plain", window.messagesFixture.copiedForward.text);
          el.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: data,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
        await expect(
          form.getByRole("button", { name: "Remove forwarded message" }),
        ).toBeVisible();
        await expect(
          form.getByRole("button", { name: "Send message" }),
        ).toBeEnabled();
        await expect(editor).toContainText("Please keep my review note");
        const notice = form.getByText(/will be able to read this message/);
        if (privateSource) {
          await expect(notice).toBeVisible();
          await expect(
            form.getByRole("button", { name: "Send message" }),
          ).toHaveAccessibleDescription(/will be able to read this message/);
          await notice.evaluate((el) => {
            window.messagesFixture.disclosureRegion = document.getElementById(
              `${el.closest("form").querySelector("[contenteditable]").id}-forward-announcement`,
            );
          });
          expect(
            await notice.evaluate((el) =>
              document
                .getElementById(
                  `${el.closest("form").querySelector("[contenteditable]").id}-forward-announcement`,
                )
                .getAttribute("aria-live"),
            ),
          ).toBe("polite");
          await expect
            .poll(() =>
              page.evaluate(
                () => window.messagesFixture.disclosureRegion.textContent,
              ),
            )
            .toContain("will be able to read this message");
          await form
            .getByRole("button", { name: "Remove forwarded message" })
            .click();
          await expect(notice).toHaveCount(0);
          await editor.evaluate((el) => {
            const data = new DataTransfer();
            data.setData(
              "text/html",
              window.messagesFixture.copiedForward.html,
            );
            data.setData(
              "text/plain",
              window.messagesFixture.copiedForward.text,
            );
            el.dispatchEvent(
              new ClipboardEvent("paste", {
                clipboardData: data,
                bubbles: true,
                cancelable: true,
              }),
            );
          });
          await expect(notice).toBeVisible();
          await expect
            .poll(() =>
              page.evaluate(
                () => window.messagesFixture.disclosureRegion.textContent,
              ),
            )
            .toContain("will be able to read this message");
          expect(
            await notice.evaluate(
              (el) =>
                document.getElementById(
                  `${el.closest("form").querySelector("[contenteditable]").id}-forward-announcement`,
                ) === window.messagesFixture.disclosureRegion,
            ),
          ).toBe(true);
        } else await expect(notice).toHaveCount(0);
        for (const width of [1280, 480]) {
          await page.setViewportSize({ width, height: 1000 });
          const preview = form.getByRole("group", {
            name: /Forwarded message/,
          });
          const box = await preview.boundingBox();
          expect(box.width).toBeLessThanOrEqual(520);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
        }
        if (privateSource) {
          for (const mode of ["light", "dark"]) {
            await page.evaluate((value) => {
              document.documentElement.dataset.colorMode = value;
              document.documentElement.style.fontSize = "20px";
            }, mode);
            await expect(notice).toBeVisible();
            const box = await notice.boundingBox();
            expect(box.x + box.width).toBeLessThanOrEqual(480);
          }
        }
        await form.getByRole("button", { name: "Send message" }).click();
        await expect(
          form.getByRole("button", { name: "Remove forwarded message" }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("group", {
            name: /Forwarded message from Original Author/,
          }),
        ).toHaveCount(privateSource ? 1 : 2);
      },
      `?forwarded&threadWindow${privateSource ? "&privateForward" : ""}`,
    );
  });
}
