// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Schema } from "prosemirror-model";
import { createRef, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { EditableInput } from "./EditableInput";
import type { ComposerInputElement } from "./composer-dom";
import { composerDOMFixture } from "./composer-testing";
import { composerSchema } from "./composer-document";
import { mentionDraft, type MentionDraft } from "./mention-draft";

composerDOMFixture();
afterEach(cleanup);

const design = { id: "33333333-3333-4333-8333-333333333333", handle: "design" };

function mount(initial: MentionDraft | string) {
  const ref = createRef<ComposerInputElement>();
  let draft = mentionDraft(initial);
  function Editor() {
    const [value, setValue] = useState(draft);
    return (
      <EditableInput
        ref={ref}
        draft={value}
        value={value.text}
        disabled={false}
        placeholder="Draft"
        maxLength={16000}
        decorationsFor={() => []}
        onFormatsChange={() => {}}
        onDraftChange={(next) => {
          draft = next;
          setValue(next);
        }}
      />
    );
  }
  render(<Editor />, { reactStrictMode: true });
  const input = ref.current;
  if (!input) throw new Error("Editor did not mount");
  act(() => {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  return { input, draft: () => mentionDraft(draft) };
}

it("makes a closing key after an exact handle the group chip's terminator, and drops the group when its text is edited", () => {
  const f = mount("Ping @design");
  act(() => {
    expect(f.input.insertGroup(design, { start: 5, end: 12 }, ".")).toBe(true);
  });
  expect(f.input).toHaveValue("Ping @design.");
  expect(f.draft().groups).toEqual([{ ...design, start: 5, end: 12 }]);
  expect(f.draft().recipients).toEqual([]);
  // Opening the chip to edit its text returns it to text: no group.
  act(() => {
    f.input.insertText("er", undefined, { start: 12, end: 12 });
  });
  expect(f.input.value).toContain("@designer");
  expect(f.draft().groups).toBeUndefined();
});

it("restores a saved group chip, and a build without group chips keeps it as an inert token of its text", () => {
  const f = mount("Ping @des");
  act(() => {
    f.input.insertGroup(design, { start: 5, end: 9 });
  });
  const saved = JSON.parse(JSON.stringify(f.draft()));
  cleanup();
  const restored = mount(saved);
  expect(restored.draft().groups).toEqual([{ ...design, start: 5, end: 12 }]);
  expect(screen.getByRole("img", { name: "Group @design" })).toBeVisible();
  // The current Stable schema is this one without the token's `group`
  // attribute. ProseMirror drops an attribute its schema doesn't define, so
  // that build keeps the chip as an inert token, with no semantic, recipient
  // or resource, that still sends `@design` as text with no tags.
  const token = composerSchema.spec.nodes.get("token");
  if (!token?.attrs) throw new Error("The schema has no token attributes");
  const { group: _new, ...stableAttrs } = token.attrs;
  const stable = new Schema({
    nodes: composerSchema.spec.nodes.update("token", {
      ...token,
      attrs: stableAttrs,
    }),
    marks: composerSchema.spec.marks,
  });
  const doc = stable.nodeFromJSON(saved.document.content);
  doc.check();
  const tokens: Record<string, unknown>[] = [];
  doc.descendants((node) => {
    if (node.type.name === "token") tokens.push(node.attrs);
  });
  expect(tokens).toHaveLength(1);
  expect(tokens[0]).not.toHaveProperty("group");
  expect(tokens[0]).toMatchObject({
    source: "@design",
    recipient: null,
    resource: null,
    semantic: null,
  });
  expect(doc.textContent).toBe("Ping @design ");
});
