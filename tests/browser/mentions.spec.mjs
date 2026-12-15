import { npubEncode } from "nostr-tools/nip19";
import { test, expect } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

let server, directory, fixture;
// A dev server serves this fixture as about 1,600 modules, and each test
// started its own. On a busy runner the first navigation took longer than the
// navigation timeout to load them, so build the page once and serve the bundle.
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "buzz-mentions-"));
  const config = {
    root,
    configFile: false,
    envDir: false,
    logLevel: "error",
    plugins: [react()],
    // Development React, as the dev server served, keeps StrictMode's checks.
    define: {
      "import.meta.env.DEV": "true",
      "process.env.NODE_ENV": '"development"',
    },
    build: {
      rollupOptions: { input: join(root, "tests/fixtures/mentions.html") },
      outDir: join(directory, "dist"),
      emptyOutDir: true,
      target: "esnext",
    },
  };
  await build(config);
  server = await preview({
    ...config,
    preview: { host: "127.0.0.1", port: 0, strictPort: true },
  });
  fixture = `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/mentions.html`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("settings-enabled mentions fixture renders the composer and preference", async ({
  page,
}) => {
  // This optional fixture mode mounts the real Vite entry point, not an exported component.
  const errors = watchPageErrors(page);
  await page.goto(`${fixture}?settings`);
  await expect(page.getByRole("textbox")).toBeVisible();
  await expect(page.getByText("Remember mentioned agents")).toBeVisible();
  expect(errors.unexplained()).toEqual([]);
});

test("actual composer selects namesakes by exact key, publishes channel/reply tags, and asks before mentioning removed members", async ({
  page,
}) => {
  // This journey exercises one-message recipients; prefill-on has separate coverage.
  await page.addInitScript(() => {
    localStorage.setItem("buzz-remember-mentioned-agents.v1", "off");
  });
  const errors = watchPageErrors(page);
  await page.goto(`${fixture}?test-controls`);
  await expect(page.getByRole("textbox")).toBeVisible();
  const keys = await page.evaluate(() => ({
    first: window.mentionFixture.first,
    second: window.mentionFixture.second,
  }));
  // Real layout is required: the popup follows the whole composer, including
  // multiple lines of text, rather than the trigger's toolbar position.
  const expectComposerAnchor = async (popup) => {
    expect(
      await popup.evaluate((element) => element.closest("form") === null),
    ).toBe(true);
    await expect
      .poll(() =>
        popup.evaluate((element) => {
          const composer = document.querySelector("form");
          return (
            composer.getBoundingClientRect().top -
            element.getBoundingClientRect().bottom
          );
        }),
      )
      .toBe(4);
  };
  const choose = async (key) => {
    await page
      .getByRole("button", { name: "Mention a member", exact: true })
      .click();
    const picker = page.getByRole("dialog", {
      name: "Mention a member or agent",
    });
    const search = picker.getByRole("searchbox");
    // Both fixture keys are Honey namesakes.
    await search.fill("Honey");
    // Rows no longer spell out their key; each carries it instead.
    const row = picker
      .getByRole("button")
      .and(page.locator(`[data-mention-choice="${key}"]`));
    await expect(row).toBeVisible();
    await expect(search).toBeFocused();
    await expectComposerAnchor(picker);
    await search.fill("");
    const choice = row;
    const index = await choice.evaluate((node) =>
      [...node.parentElement.querySelectorAll("[data-mention-choice]")].indexOf(
        node,
      ),
    );
    // Focus stays in search; the first row starts highlighted.
    for (let step = 0; step < index; step++) await search.press("ArrowDown");
    await expect(choice).toHaveAttribute("data-selected", "true");
    await expect(search).toBeFocused();
    await search.press("ArrowUp");
    await search.press("ArrowDown");
    await expect(choice).toHaveAttribute("data-selected", "true");
    await search.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(page.getByRole("textbox")).toBeFocused();
  };
  const order = () =>
    page
      .getByRole("button", { name: /^(Mention a member|Emoji and GIFS)$/ })
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute("aria-label")),
      );
  await expect.poll(order).toEqual(["Mention a member", "Emoji and GIFS"]);
  await page
    .getByRole("button", { name: "Mention a member", exact: true })
    .click();
  const mention = page.getByRole("dialog", {
    name: "Mention a member or agent",
  });
  // The first row opens highlighted, so Enter picks it.
  await expect(
    mention.locator("[data-mention-choice][data-selected]"),
  ).toHaveCount(1);
  await expect(
    mention.locator("[data-mention-choice]").first(),
  ).toHaveAttribute("data-selected", "true");
  await page
    .getByRole("button", { name: "Emoji and GIFS", exact: true })
    .click();
  const emojiField = page.locator("em-emoji-picker .search");
  const emojiSearch = emojiField.getByRole("searchbox");
  await expect(emojiSearch).toBeFocused();
  await emojiSearch.fill("face");
  await emojiField.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(emojiSearch).toHaveValue("");
  await expect(emojiSearch).toBeFocused();
  await emojiSearch.press("Escape");
  const input = page.getByRole("textbox", { name: "Message #General" });
  await choose(keys.first);
  await expect(input.locator(".inline-chip")).toHaveText("@Honey");
  await choose(keys.second);
  const labels = ["@Honey", "@Honey (agent)"];
  await expect(input.locator(".inline-chip")).toHaveText(labels);
  // The complete choice set already qualifies the agent before selection.
  await expect(input.locator("[data-reveal]")).toHaveCount(0);
  // Copy serializes authored source, not the visible namesake qualifiers;
  // the HTML flavor carries each identity.
  await input.focus();
  await input.press("ControlOrMeta+a");
  await expect(input.locator("[data-editor-selected]")).toHaveCount(2);
  const copied = await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    element.dispatchEvent(
      new ClipboardEvent("copy", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      }),
    );
    return {
      text: clipboardData.getData("text/plain"),
      html: clipboardData.getData("text/html"),
    };
  });
  expect(copied).toEqual({
    text: "@Honey @Honey ",
    html: `<div data-buzz-copy="composer"><p><a href="nostr:${npubEncode(keys.first)}">@Honey</a> <a href="nostr:${npubEncode(keys.second)}">@Honey</a> </p></div>`,
  });
  await input.press("ArrowRight");
  // Typing can rebuild editor portals; it must not replay the reveal.
  await input.press("x");
  await expect(input).toHaveJSProperty("value", "@Honey @Honey x");
  await expect(input.locator("[data-reveal]")).toHaveCount(0);
  await input.press("Backspace");
  await page.emulateMedia({ reducedMotion: "reduce" });
  // The first chip's visual expansion must not change native source offsets.
  await input.focus();
  await input.evaluate((element) => element.setSelectionRange(7, 13));
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "@Honey  ");
  await expect(input.locator(".inline-chip")).toHaveText("@Honey");
  await input.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect(input).toHaveJSProperty("value", "@Honey @Honey ");
  await expect(input.locator(".inline-chip")).toHaveText(labels);
  await expect(input.locator("[data-reveal]")).toHaveCount(0);
  // Undo restores the former selected range. Continue the original typing journey at its end.
  await input.evaluate((element) =>
    element.setSelectionRange(element.value.length, element.value.length),
  );
  // The merged toolbar must preserve exact recipients while the new picker
  // inserts Unicode and follows the host mode without recreating the draft.
  await page.evaluate(() => {
    document.documentElement.dataset.colorMode = "dark";
  });
  await page
    .getByRole("button", { name: "Emoji and GIFS", exact: true })
    .click();
  const search = page.getByRole("searchbox", { name: "Search" });
  await expect(page.locator("em-emoji-picker #root")).toHaveAttribute(
    "data-theme",
    "dark",
  );
  await expectComposerAnchor(
    page.getByRole("dialog", { name: "Emoji picker" }),
  );
  await search.fill("grinning");
  await page.getByRole("button", { name: "😀", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey @Honey 😀 ");
  await expect(page.getByRole("textbox").locator(".inline-chip")).toHaveCount(
    2,
  );
  const chip = input.locator(".inline-chip").first();
  const recipients = page.getByRole("region", {
    name: "Explicit mentions",
  });
  await expect(recipients.getByRole("button")).toHaveCount(2);
  await expect(
    recipients.locator('.buzz-avatar[data-avatar-shape="circle"]'),
  ).toHaveCount(1);
  await expect(
    recipients.locator('.buzz-avatar[data-avatar-shape="squircle"]'),
  ).toHaveCount(1);
  await expect
    .poll(() =>
      recipients
        .locator("img")
        .evaluateAll(
          (images) =>
            images.length === 2 &&
            images.every((image) => image.complete && image.naturalWidth > 0),
        ),
    )
    .toBe(true);
  const mentionTool = page.getByRole("button", {
    name: "Mention a member",
    exact: true,
  });
  const emojiTool = page.getByRole("button", {
    name: "Emoji and GIFS",
    exact: true,
  });
  await mentionTool.focus();
  for (const recipient of await recipients.getByRole("button").all()) {
    await page.keyboard.press("Tab");
    await expect(recipient).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(emojiTool).toBeFocused();
  // Honey has a picture, so the chip shows it.
  await expect(chip.locator(".inline-chip-avatar")).toBeVisible();
  // Browser-only: chips stay inside the composer at narrow and wide widths,
  // without a nested focus target or hover preview competing with native editing.
  for (const width of [360, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    const bounds = await input.boundingBox();
    for (const item of await input.locator(".inline-chip").all()) {
      const box = await item.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(bounds.x);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    }
    // Avatars stay beside @, before Emoji, even on the narrow composer.
    const mentionBox = await mentionTool.boundingBox();
    const recipientsBox = await recipients.boundingBox();
    const emojiBox = await emojiTool.boundingBox();
    expect(recipientsBox.x).toBeGreaterThanOrEqual(
      mentionBox.x + mentionBox.width,
    );
    expect(recipientsBox.x + recipientsBox.width).toBeLessThanOrEqual(
      emojiBox.x,
    );
    expect(Math.abs(recipientsBox.y - mentionBox.y)).toBeLessThanOrEqual(2);
    await expect(input).toHaveJSProperty("value", "@Honey @Honey 😀 ");
  }
  // A pictured chip's X, person (circle) or agent (squircle), takes the
  // click rather than the faded picture beneath it; one Undo restores it.
  for (const index of [0, 1]) {
    await input.locator(".inline-chip").nth(index).hover();
    await input.locator(".inline-chip-remove").nth(index).click();
    await expect(input).toHaveJSProperty("value", "@Honey 😀 ");
    await expect(input.locator(".inline-chip")).toHaveText([labels[1 - index]]);
    await expect(input).toBeFocused();
    await input.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await expect(input).toHaveJSProperty("value", "@Honey @Honey 😀 ");
    await expect(input.locator(".inline-chip")).toHaveText(labels);
  }
  // A selection swept across chips keeps their artwork; the X returns once
  // the button is released and the pointer comes to rest on a chip.
  const sweepFrom = await input.boundingBox();
  const firstChip = await chip.boundingBox();
  await page.mouse.move(
    sweepFrom.x + sweepFrom.width - 4,
    firstChip.y + firstChip.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    firstChip.x + firstChip.width / 2,
    firstChip.y + firstChip.height / 2,
    { steps: 8 },
  );
  await expect(input).toHaveAttribute("data-pointer-selecting", "");
  await expect(input.locator(".inline-chip-remove")).toHaveCount(2);
  for (const remove of await input.locator(".inline-chip-remove").all())
    await expect(remove).toBeHidden();
  await page.mouse.up();
  await expect(input).not.toHaveAttribute("data-pointer-selecting");
  // WebKit keeps hover on the node the drag began in until the pointer
  // leaves the element under it (seen in CI: after release, :hover stopped at
  // the paragraph while the pointer was over the chip). Leave for empty
  // editor space and come back; the chip then shows its X.
  await page.mouse.move(
    sweepFrom.x + sweepFrom.width - 4,
    sweepFrom.y + sweepFrom.height - 4,
  );
  await page.mouse.move(
    firstChip.x + firstChip.width / 2,
    firstChip.y + firstChip.height / 2,
  );
  await expect(
    input
      .locator(".inline-chip-removable")
      .first()
      .locator(".inline-chip-remove"),
  ).toBeVisible();
  // A sweep that begins on a chip's label counts too, though the chip's
  // portal sits outside the editor's React tree.
  const secondChip = await input.locator(".inline-chip").nth(1).boundingBox();
  await page.mouse.move(
    secondChip.x + secondChip.width - 4,
    secondChip.y + secondChip.height / 2,
  );
  await page.mouse.down();
  await expect(input).toHaveAttribute("data-pointer-selecting", "");
  await page.mouse.move(
    firstChip.x + firstChip.width / 2,
    firstChip.y + firstChip.height / 2,
    { steps: 8 },
  );
  for (const remove of await input.locator(".inline-chip-remove").all())
    await expect(remove).toBeHidden();
  await page.mouse.up();
  await expect(input).not.toHaveAttribute("data-pointer-selecting");
  await page.mouse.move(
    sweepFrom.x + sweepFrom.width - 4,
    sweepFrom.y + sweepFrom.height - 4,
  );
  await expect(input).toHaveJSProperty("value", "@Honey @Honey 😀 ");
  await chip.hover();
  await chip.click();
  // The editable document holds no controls. The one exception is a
  // recipient chip's remove X: out of the tab order (Backspace is the keyboard
  // path), without a tooltip, and acted on only by the pointer.
  await expect(
    input.locator(
      "button:not(.inline-chip-remove), a, [tabindex]:not(.inline-chip-remove), [title]",
    ),
  ).toHaveCount(0);
  await expect(page.locator(".buzz-preview-card")).toHaveCount(0);
  await input.press("Escape");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.mentionFixture.publications.length ||
          window.mentionFixture
            .outbox()
            .map((item) => ({ state: item.delivery, error: item.error })),
      ),
    )
    .toBe(1);
  const first = await page.evaluate(
    () => window.mentionFixture.publications[0],
  );
  // The sent body qualifies each namesake so readers bind it to one key.
  expect(first.content).toBe(
    `@Honey (${keys.first}) @Honey (${keys.second}) 😀`,
  );
  expect(first.tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", keys.first],
    ["p", keys.second],
  ]);
  expect(first.tags.filter(([tag]) => tag === "h")).toEqual([["h", "c"]]);
  // A real browser Send click carries editor selection evidence through to
  // the plugin reader after delivery. Relay tags alone cannot supply it.
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.ownerMention(null)))
    .toMatchObject({
      eventId: first.id,
      recipientIds: [keys.first, keys.second],
    });
  await page.getByRole("button", { name: "Toggle thread" }).click();
  await choose(keys.second);
  await page.evaluate(() =>
    window.mentionFixture.change("disable", "buzz.mentions"),
  );
  await expect(
    page.getByRole("button", { name: "Mention a member", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("textbox").locator(".inline-chip")).toHaveCount(
    1,
  );
  await expect(recipients.getByRole("button")).toHaveCount(1);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(2);
  const reply = await page.evaluate(
    () => window.mentionFixture.publications[1],
  );
  expect(reply.tags).toContainEqual(["e", "a".repeat(64), "", "reply"]);
  expect(reply.tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", keys.second],
  ]);
  await page.evaluate(() =>
    window.mentionFixture.change("enable", "buzz.mentions"),
  );
  await expect.poll(order).toEqual(["Mention a member", "Emoji and GIFS"]);
  await choose(keys.first);
  await page
    .getByRole("button", { name: "Remove first Honey", exact: true })
    .click();
  // An untyped channel is an ordinary channel: the removed member is now
  // outside it, and the strip above the composer says so before any send.
  const outside = page.getByRole("group", {
    name: "People outside this channel",
  });
  await expect(outside).toContainText(
    "Honey isn't in this channel and won't be notified.",
  );
  await expect(
    page.getByRole("textbox", { name: "Reply to thread" }),
  ).toHaveJSProperty("value", "@Honey ");
  expect(
    await page.evaluate(() => window.mentionFixture.publications.length),
  ).toBe(2);
  // A child layout effect sees disabled DOM before parent command props refresh.
  // Both commands must fail, even with the previous render's enabled closures.
  const before = await page.evaluate(
    () => window.mentionFixture.disabledCalls.length,
  );
  await page
    .getByRole("button", { name: "Toggle disabled", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Reply to thread" }),
  ).toBeDisabled();
  await expect(recipients.getByRole("button")).toBeDisabled();
  expect(
    await page.evaluate(() => window.mentionFixture.disabledCalls),
  ).toEqual(
    Array(before + 1).fill({
      inputDisabled: true,
      text: false,
      mention: false,
    }),
  );
  await expect(
    page.getByRole("textbox", { name: "Reply to thread" }),
  ).toHaveJSProperty("value", "@Honey ");
  await expect(page.getByRole("textbox").locator(".inline-chip")).toHaveCount(
    1,
  );
  await expect(recipients.getByRole("button")).toHaveCount(1);
  await page
    .getByRole("button", { name: "Toggle disabled", exact: true })
    .click();
  await choose(keys.second);
  await expect(
    page.getByRole("textbox", { name: "Reply to thread" }),
  ).toHaveJSProperty("value", "@Honey @Honey ");
  await recipients
    .getByRole("button", {
      name: `Remove mention Honey ${keys.first}`,
      exact: true,
    })
    .click();
  await expect(page.getByRole("textbox")).toHaveJSProperty("value", "@Honey ");
  await expect(recipients.getByRole("button")).toHaveCount(1);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(3);
  const afterRemoval = await page.evaluate(() =>
    window.mentionFixture.publications.at(-1),
  );
  expect(afterRemoval.content).toBe("@Honey");
  expect(afterRemoval.tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", keys.second],
  ]);
  // A tool can set routing before a human Send without making it an explicit ping.
  await expect
    .poll(() =>
      page.evaluate(
        () => window.mentionFixture.ownerMention("a".repeat(64))?.eventId,
      ),
    )
    .toBe(afterRemoval.id);
  await page.evaluate(
    (pubkey) =>
      window.mentionFixture.replaceRecipients([
        { pubkey, name: "Honey", explicit: true },
      ]),
    keys.second,
  );
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(4);
  const automatic = await page.evaluate(() =>
    window.mentionFixture.publications.at(-1),
  );
  expect(automatic.tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", keys.second],
  ]);
  const threadRoot = "a".repeat(64);
  await expect
    .poll(() =>
      page.evaluate(
        ({ root, id }) => window.mentionFixture.confirmedOwnerSends(root, [id]),
        { root: threadRoot, id: automatic.id },
      ),
    )
    .toEqual([automatic.id]);
  expect(
    await page.evaluate(
      (root) => window.mentionFixture.ownerMention(root)?.eventId,
      threadRoot,
    ),
  ).toBe(afterRemoval.id);
  const ordinary = page.getByRole("textbox", { name: "Reply to thread" });
  await ordinary.fill("An ordinary owner update");
  await ordinary.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(5);
  const human = await page.evaluate(() =>
    window.mentionFixture.publications.at(-1),
  );
  expect(human.tags.filter(([name]) => name === "p")).toEqual([]);
  const programmatic = await page.evaluate(
    (root) =>
      window.mentionFixture.programmaticOwnerSend(
        root,
        "An ordinary owner update",
      ),
    threadRoot,
  );
  await expect
    .poll(() =>
      page.evaluate(
        (id) => window.mentionFixture.publications.some((row) => row.id === id),
        programmatic,
      ),
    )
    .toBe(true);
  expect(
    await page.evaluate(
      (id) =>
        window.mentionFixture.publications.find((row) => row.id === id)?.pubkey,
      programmatic,
    ),
  ).toBe(human.pubkey);
  await expect
    .poll(() =>
      page.evaluate(
        ({ root, ids }) => window.mentionFixture.confirmedOwnerSends(root, ids),
        { root: threadRoot, ids: [programmatic, human.id] },
      ),
    )
    .toEqual([human.id]);
  expect(errors.unexplained()).toEqual([]);
});

test("owner send proof stays in the invocation when the composer targets an inner reply", async ({
  page,
}) => {
  // A trusted browser Send must carry the composer address through delivery.
  await page.addInitScript(() => {
    localStorage.setItem("buzz-remember-mentioned-agents.v1", "off");
  });
  await page.goto(`${fixture}?invocation`);
  const composer = page.getByRole("textbox", { name: "Reply to thread" });
  await expect(composer).toBeVisible();
  const { invocation, first, second } = await page.evaluate(() => {
    const { invocation, first, second } = window.mentionFixture;
    return { invocation, first, second };
  });
  const { anchorId, rootId, siblingId } = invocation;
  let sent = 0;
  const send = async () => {
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    const index = sent++;
    await expect
      .poll(() =>
        page.evaluate(() => window.mentionFixture.publications.length),
      )
      .toBe(sent);
    return page.evaluate((index) => {
      const { id, tags } = window.mentionFixture.publications[index];
      return { id, tags };
    }, index);
  };
  const mention = async (key) => {
    await page
      .getByRole("button", { name: "Mention a member", exact: true })
      .click();
    const picker = page.getByRole("dialog", {
      name: "Mention a member or agent",
    });
    await picker.locator(`[data-mention-choice="${key}"]`).click();
    return send();
  };
  const latest = (root) =>
    page.evaluate((root) => window.mentionFixture.ownerMention(root), root);
  const confirmed = (root, ids) =>
    page.evaluate(
      ({ root, ids }) => window.mentionFixture.confirmedOwnerSends(root, ids),
      { root, ids },
    );

  const direct = await mention(first);
  expect(direct.tags.filter(([name]) => name === "e")).toEqual([
    ["e", rootId, "", "root"],
    ["e", anchorId, "", "reply"],
  ]);
  await composer.fill("Direct owner update");
  const ordinary = await send();
  expect(ordinary.tags.filter(([name]) => name === "p")).toEqual([]);
  const ids = [direct.id, ordinary.id];
  await expect.poll(() => confirmed(anchorId, ids)).toEqual(ids);
  expect(await latest(anchorId)).toMatchObject({
    eventId: direct.id,
    recipientIds: [first],
  });

  await page
    .getByRole("button", { name: "Reply to first invocation message" })
    .click();
  const nested = await mention(second);
  expect(nested.tags.filter(([name]) => name === "e")).toEqual([
    ["e", rootId, "", "root"],
    ["e", direct.id, "", "reply"],
  ]);
  await composer.fill("Nested owner update");
  const nestedOrdinary = await send();
  expect(nestedOrdinary.tags.filter(([name]) => name === "p")).toEqual([]);
  ids.push(nested.id, nestedOrdinary.id);
  await expect.poll(() => confirmed(anchorId, ids)).toEqual(ids);
  expect(await latest(anchorId)).toMatchObject({
    eventId: nested.id,
    recipientIds: [second],
  });
  for (const other of [rootId, siblingId, direct.id, null]) {
    expect(await latest(other)).toBeNull();
    expect(await confirmed(other, ids)).toEqual([]);
  }
});

test("a send gate's rewrite publishes as the owner's send, for only the people it still notifies", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("buzz-remember-mentioned-agents.v1", "off");
  });
  await page.goto(`${fixture}?send-gate-rewrite`);
  const { first, second } = await page.evaluate(() => {
    const { first, second } = window.mentionFixture;
    return { first, second };
  });
  for (const key of [first, second]) {
    await page
      .getByRole("button", { name: "Mention a member", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "Mention a member or agent" })
      .locator(`[data-mention-choice="${key}"]`)
      .click();
  }
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(1);
  const { id, content, tags } = await page.evaluate(
    () => window.mentionFixture.publications[0],
  );
  expect(content).toMatch(/ \(quiet\)$/);
  expect(tags.filter(([name]) => name === "p")).toEqual([["p", second]]);
  expect(tags.filter(([name]) => name === "mention")).toEqual([
    ["mention", first],
  ]);
  await expect
    .poll(() =>
      page.evaluate(
        (id) => window.mentionFixture.confirmedOwnerSends(null, [id]),
        id,
      ),
    )
    .toEqual([id]);
  expect(
    await page.evaluate(() => window.mentionFixture.ownerMention(null)),
  ).toMatchObject({ eventId: id, recipientIds: [second] });
  // Someone is still notified, so this isn't a send quieted to no one.
  expect(
    await page.evaluate(
      (id) => window.mentionFixture.quietedOwnerSends(null, [id]),
      id,
    ),
  ).toEqual([]);

  // Addressed only to the person the gate quiets: notifying no one, it is
  // marked so nothing picks a recipient for it as if it were untagged.
  await page
    .getByRole("button", { name: "Mention a member", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Mention a member or agent" })
    .locator(`[data-mention-choice="${first}"]`)
    .click();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(2);
  const quiet = await page.evaluate(
    () => window.mentionFixture.publications[1],
  );
  expect(quiet.tags.filter(([name]) => name === "p")).toEqual([]);
  await expect
    .poll(() =>
      page.evaluate(
        (id) => window.mentionFixture.quietedOwnerSends(null, [id]),
        quiet.id,
      ),
    )
    .toEqual([quiet.id]);
});

test("selected mentions inside code remain visible through draft restore and channel/reply publication", async ({
  page,
}) => {
  // Browser-only boundary: real picker insertion and source selection in a code literal.
  await page.addInitScript(() => {
    localStorage.setItem("buzz-remember-mentioned-agents.v1", "off");
  });
  await page.goto(`${fixture}?test-controls`);
  await expect(page.getByRole("textbox")).toBeVisible();
  const keys = await page.evaluate(() => [
    window.mentionFixture.first,
    window.mentionFixture.second,
  ]);
  const input = page.getByRole("textbox");
  const labels = ["@Honey", "@Honey (agent)"];
  for (const reply of [false, true]) {
    await input.fill("` `");
    await input.evaluate((element) => element.setSelectionRange(1, 1));
    for (const key of keys) {
      await page
        .getByRole("button", { name: "Mention a member", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: "Mention a member or agent" })
        .getByRole("button")
        .and(page.locator(`[data-mention-choice="${key}"]`))
        .click();
    }
    const source = "`@Honey @Honey  `";
    await expect(input).toHaveJSProperty("value", source);
    await expect(input.locator(".inline-chip")).toHaveText(labels);
    // Retargeting unmounts the destination's composer and restores its saved draft.
    await page.getByRole("button", { name: "Toggle thread" }).click();
    await expect(input).toHaveJSProperty("value", "");
    await page.getByRole("button", { name: "Toggle thread" }).click();
    await expect(input).toHaveJSProperty("value", source);
    await expect(input.locator(".inline-chip")).toHaveText(labels);
    await input.focus();
    await input.press("ControlOrMeta+a");
    const copied = await input.evaluate((element) => {
      const clipboardData = new DataTransfer();
      element.dispatchEvent(
        new ClipboardEvent("copy", {
          bubbles: true,
          cancelable: true,
          clipboardData,
        }),
      );
      return clipboardData.getData("text/plain");
    });
    expect(copied).toBe(source);
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() => window.mentionFixture.publications.length),
      )
      .toBe(reply ? 2 : 1);
    const sent = await page.evaluate(() =>
      window.mentionFixture.publications.at(-1),
    );
    expect(sent.content).toBe(source);
    expect(sent.tags.filter(([tag]) => tag === "p")).toEqual(
      keys.map((key) => ["p", key]),
    );
    expect(sent.tags.filter(([tag]) => tag === "h")).toEqual([["h", "c"]]);
    expect(sent.tags.filter(([tag]) => tag === "e")).toEqual(
      reply ? [["e", "a".repeat(64), "", "reply"]] : [],
    );
    if (!reply)
      await page.getByRole("button", { name: "Toggle thread" }).click();
  }
});

// Browser-only contract: qualifiers remain visible without hover at touch width.
test("namesake recipient qualifiers remain visible on touch after live name changes", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await context.newPage();
  try {
    await page.goto(`${fixture}?identity-names`);
    const keys = await page.evaluate(() => [
      window.mentionFixture.first,
      window.mentionFixture.second,
    ]);
    const choose = async (key) => {
      await page
        .getByRole("button", { name: "Mention a member", exact: true })
        .tap();
      await page
        .getByRole("dialog", { name: "Mention a member or agent" })
        .getByRole("button")
        .and(page.locator(`[data-mention-choice="${key}"]`))
        .tap();
    };
    await page.evaluate(() => window.mentionFixture.collide(false));
    await choose(keys[0]);
    await choose(keys[1]);
    const input = page.getByRole("textbox");
    const chips = input.locator(".inline-chip");
    const labels = keys.map((key) => `@Honey · ${npubEncode(key).slice(-4)}`);
    await expect(chips).toHaveText(["@Honey", "@Other Honey"]);
    await page.evaluate(() => window.mentionFixture.collide(true));
    await expect(chips).toHaveText(labels);
    for (const chip of await chips.all()) {
      await expect(chip).toBeVisible();
      expect(
        await chip.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth;
        }),
      ).toBe(true);
    }
    await input.evaluate((el) =>
      el.setSelectionRange(el.value.indexOf("@", 1), el.value.trimEnd().length),
    );
    await input.press("Backspace");
    await expect(chips).toHaveText([labels[0]]);
    await choose(keys[1]);
    await expect(chips).toHaveText(labels);
    await page.evaluate(() => window.mentionFixture.collide(false));
    await expect(chips).toHaveText(["@Honey", "@Other Honey"]);
    await expect(input).toHaveJSProperty("value", "@Honey @Honey  ");
    await page.getByRole("button", { name: "Send message", exact: true }).tap();
    await expect
      .poll(() =>
        page.evaluate(() => window.mentionFixture.publications.length),
      )
      .toBe(1);
    const notified = await page.evaluate(() =>
      window.mentionFixture.publications[0].tags
        .filter((tag) => tag[0] === "p")
        .map((tag) => tag[1]),
    );
    expect(notified.sort()).toEqual(keys.sort());
  } finally {
    await context.close();
  }
});
