import { expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { ySyncPluginKey, yUndoPluginKey } from "y-prosemirror";
import { BlockNoteEditor } from "../../index.js";
import { withCollaboration } from "./index.js";

/**
 * @vitest-environment jsdom
 */

const createCollaborativeEditor = (
  doc: Y.Doc,
  undoManager?: Y.UndoManager,
) =>
  BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("doc"),
        user: { name: "Hello", color: "#FFFFFF" },
        provider: { awareness: new Awareness(doc) },
        undoManager,
      },
    }),
  );

// [fork:host-undo-manager]
it("adopts a host-owned UndoManager and leaves it alive when the editor is destroyed", () => {
  const doc = new Y.Doc();
  const hostManager = new Y.UndoManager(doc.getXmlFragment("doc"), {
    trackedOrigins: new Set([ySyncPluginKey]),
  });
  const destroySpy = vi.spyOn(hostManager, "destroy");

  const editor = createCollaborativeEditor(doc, hostManager);
  editor.mount(document.createElement("div"));
  expect(yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager).toBe(
    hostManager,
  );

  editor._tiptapEditor.destroy();
  expect(destroySpy).not.toHaveBeenCalled();
});

// [fork:host-undo-manager]
it("a second editor on the same fragment undoes what the first one recorded", () => {
  const doc = new Y.Doc();
  const hostManager = new Y.UndoManager(doc.getXmlFragment("doc"), {
    trackedOrigins: new Set([ySyncPluginKey]),
  });

  const first = createCollaborativeEditor(doc, hostManager);
  first.mount(document.createElement("div"));
  first.replaceBlocks(first.document, [
    { type: "paragraph", content: "carried across editors" },
  ]);
  hostManager.stopCapturing();
  expect(hostManager.undoStack.length).toBeGreaterThan(0);
  first._tiptapEditor.destroy();

  const second = createCollaborativeEditor(doc, hostManager);
  second.mount(document.createElement("div"));
  expect(JSON.stringify(second.document)).toContain("carried across editors");

  second.undo();
  expect(JSON.stringify(second.document)).not.toContain(
    "carried across editors",
  );
  second._tiptapEditor.destroy();
});

it("without a host manager the editor still destroys its own manager with itself", () => {
  const doc = new Y.Doc();
  const editor = createCollaborativeEditor(doc);
  editor.mount(document.createElement("div"));
  const ownManager = yUndoPluginKey.getState(
    editor.prosemirrorState,
  )?.undoManager;
  expect(ownManager).toBeDefined();
  const destroySpy = vi.spyOn(ownManager!, "destroy");

  editor._tiptapEditor.destroy();
  expect(destroySpy).toHaveBeenCalled();
});
