import { test, expect } from "./source-fixture.mjs";
import { watchPageErrors } from "./page-errors.mjs";

test.use({ video: "on", threadPlacement: "inline" });

test("switches contact and latest-message defaults and preserves the edited reply's outgoing tags", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    "/tests/fixtures/mentions.html?test-controls&recipient-sets&identity-names",
  );
  const input = page.getByRole("textbox");
  await expect(input).toBeVisible();
  await page.getByRole("button", { name: "Load history", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await page
    .getByRole("button", { name: "No recipients", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "");
  await page
    .getByRole("button", { name: "Use latest message", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await input.click();
  await input.press("End");
  await input.pressSequentially("Reply from the handoff");
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(1);
  const sent = await page.evaluate(() => ({
    tags: window.mentionFixture.publications[0].tags.filter(
      ([tag]) => tag === "p",
    ),
    keys: [window.mentionFixture.first, window.mentionFixture.second],
  }));
  expect(sent.tags).toEqual(sent.keys.map((key) => ["p", key]));
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]') ??
            "null",
        ),
      ),
    )
    .toMatchObject({ text: "", recipients: [] });
  await page
    .getByRole("button", { name: "Use latest message", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  expect(errors.unexplained()).toEqual([]);
  await input.click();
  await input.press("ControlOrMeta+A");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "");
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "");
  expect(errors.unexplained()).toEqual([]);
});

for (const [saved, edit] of [
  ["chosen", "typing"],
  ["chosen", "untouched"],
  ["chosen", "picked"],
  ["chosen", "cleared"],
  ["blank", "typing"],
  ["same", "typing"],
  ["absent", "typing"],
]) {
  test(`a confirmed reply preserves ${saved} recipients after held ${edit}`, async ({
    page,
  }) => {
    const errors = watchPageErrors(page);
    await page.goto(
      "/tests/fixtures/mentions.html?recipient-sets&held-recipients&invocation&identity-names",
    );
    const input = page.getByRole("textbox");
    await expect(input).toHaveJSProperty("value", "@Other Honey ");
    if (saved !== "absent") {
      await input.fill("");
      if (saved !== "blank") {
        await input.pressSequentially(saved === "same" ? "@Other" : "@Honey");
        await page
          .getByRole("option", {
            name: saved === "same" ? /^Other Honey\b/ : /^Honey\b/,
          })
          .click();
        await input.pressSequentially("Saved words");
      }
    }
    await page.getByRole("button", { name: "Hold reply", exact: true }).click();
    await expect(input).toHaveJSProperty("value", "@Other Honey ");
    if (edit === "picked") {
      await input.fill("");
      await input.pressSequentially("@Other");
      await page.getByRole("option", { name: /^Other Honey\b/ }).click();
    } else if (edit === "cleared") await input.fill("");
    if (edit !== "untouched") {
      await input.press("End");
      await input.pressSequentially("Held words");
    }
    const send = page.getByRole("button", {
      name: "Send message",
      exact: true,
    });
    await expect(send).toBeDisabled();
    await input.press("Enter");
    await page
      .getByRole("button", { name: "Reopen composer", exact: true })
      .click();
    expect(
      await page.evaluate(() =>
        window.mentionFixture.publications.filter((e) => e.kind === 9),
      ),
    ).toEqual([]);
    await page
      .getByRole("button", { name: "Confirm reply", exact: true })
      .click();
    if (saved === "chosen" || saved === "same")
      await expect(input).toContainText("Saved words");
    if (edit !== "untouched") await expect(input).toContainText("Held words");
    // Carrying twice or reopening must neither restore the automatic tag nor resend.
    await page
      .getByRole("button", { name: "Reopen composer", exact: true })
      .click();
    await expect(send).toBeEnabled();
    await send.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.mentionFixture.publications.filter((e) => e.kind === 9)
              .length,
        ),
      )
      .toBe(1);
    const sent = await page.evaluate(() => ({
      events: window.mentionFixture.publications.filter((e) => e.kind === 9),
      first: window.mentionFixture.first,
      second: window.mentionFixture.second,
      invocation: window.mentionFixture.invocation,
    }));
    const [event] = sent.events;
    expect(event.tags.filter(([tag]) => tag === "p")).toEqual(
      (saved === "blank"
        ? []
        : saved === "same" || saved === "absent"
          ? [sent.second]
          : edit === "picked"
            ? [sent.first, sent.second]
            : [sent.first]
      ).map((key) => ["p", key]),
    );
    expect(event.tags).toContainEqual([
      "e",
      sent.invocation.rootId,
      "",
      "root",
    ]);
    expect(event.tags).toContainEqual([
      "e",
      sent.invocation.anchorId,
      "",
      "reply",
    ]);
    if (saved === "chosen" || saved === "same")
      expect(event.content).toContain("Saved words");
    if (edit !== "untouched") expect(event.content).toContain("Held words");
    await page
      .getByRole("button", { name: "Reopen composer", exact: true })
      .click();
    await expect(input).not.toContainText("Saved words");
    expect(
      await page.evaluate(
        () =>
          window.mentionFixture.publications.filter((e) => e.kind === 9).length,
      ),
    ).toBe(1);
    expect(errors.unexplained()).toEqual([]);
  });
}
