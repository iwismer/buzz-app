import { expect } from "@playwright/test";

// The Notes fixture claims every panel, including profile details.
export async function disableNotesFixture(page) {
  await page.addInitScript(() => {
    const key = "buzzodz.plugins.v1";
    const choices = JSON.parse(localStorage.getItem(key) ?? "null") ?? {
      version: 3,
      enabled: { "buzz.reminders": false, "buzz.workflows": false },
    };
    choices.enabled["fixture.notes"] = false;
    localStorage.setItem(key, JSON.stringify(choices));
  });
}

// The details trigger stays named while Enable/Disable changes after activation.
export function pluginAction(page, name) {
  return page
    .getByRole("region", { name: /^(Your|Explore) plugins$/ })
    .getByRole("article")
    .filter({
      has: page.getByRole("button", {
        name: `View ${name} details`,
        exact: true,
      }),
    })
    .getByRole("button", { name: /^(Enable|Disable|Unavailable) / });
}

export async function openPluginView(page, name) {
  const view = page.getByRole("region", { name, exact: true });
  const tab = page.locator("[data-manage-plugins-page]").getByRole("tab", {
    name: name === "Explore plugins" ? "All" : /^Your plugins\b/,
    exact: true,
  });
  await expect(view.or(tab).first()).toBeVisible();
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
  await expect(view).toBeVisible();
}

export async function searchBrowsePlugins(page, query) {
  await openPluginView(page, "Explore plugins");
  const search = page.getByRole("searchbox", { name: "Search plugins" });
  if (!(await search.isVisible()))
    await page
      .getByRole("button", { name: "Search plugins", exact: true })
      .click();
  await search.fill(query);
}

export async function setPluginEnabled(page, name, enabled) {
  const action = pluginAction(page, name);
  const target = `${enabled ? "Disable" : "Enable"} ${name}`;
  if (!(await action.isVisible())) {
    await openPluginView(page, "Your plugins");
    if (!(await action.isVisible())) await searchBrowsePlugins(page, name);
  }
  await expect(action).toBeVisible();
  if ((await action.getAttribute("aria-label")) === target) return;
  await action.click();
  await expect
    .poll(async () => {
      if (await action.count()) return action.getAttribute("aria-label");
      return target;
    })
    .toBe(target);
  if (!(await action.isVisible())) {
    if (enabled) await openPluginView(page, "Your plugins");
    else await searchBrowsePlugins(page, name);
  }
  await expect(action).toHaveAccessibleName(target);
}
