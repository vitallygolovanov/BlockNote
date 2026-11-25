import { Plugin } from "prosemirror-state";
import {
  defaultDeleteFilter,
  defaultProtectedNodes,
  getRelativeSelection,
  redoCommand,
  undoCommand,
  ySyncPluginKey,
  yUndoPluginKey,
} from "y-prosemirror";
import { UndoManager } from "yjs";
import {
  createExtension,
  ExtensionOptions,
} from "../../editor/BlockNoteExtension.js";

/**
 * State held by the {@link createRemountSafeYUndoPlugin} ProseMirror plugin.
 * Mirrors y-prosemirror's internal `UndoPluginState`.
 */
type YUndoPluginState = {
  undoManager: UndoManager;
  prevSel: ReturnType<typeof getRelativeSelection> | null;
  hasUndoOps: boolean;
  hasRedoOps: boolean;
};

/**
 * Remount-safe re-implementation of y-prosemirror's `yUndoPlugin`.
 *
 * Upstream `yUndoPlugin` ties the Yjs `UndoManager` lifetime to the ProseMirror
 * **view**: its `view().destroy()` calls `undoManager.destroy()`, unregistering
 * the manager's observers from the shared Y type. That assumption — "view
 * destroyed == editor gone" — is wrong for tiptap 3, which DESTROYS AND
 * RECREATES the EditorView on remount while **preserving** `editor.editorState`
 * (see `Editor.unmount()` / `Editor.createView()` — the new view is built from
 * the retained state and `EditorState.reconfigure` keeps existing plugin state).
 *
 * The view is remounted by React StrictMode's double-mount and whenever
 * BlockNoteView's `mount` callback changes (a new `portalTarget`). It used to
 * remount on every `isEditable` toggle too, which in a collaborative app meant
 * every connection blip; the fork now applies `editable` in place.
 *
 * Concretely, with upstream's plugin: first view teardown -> `undoManager.destroy()`
 * -> the now-dead manager stays in the preserved plugin state -> the remounted
 * view re-binds to it -> it no longer tracks local edits -> Ctrl+Z no-ops
 * (`undoStack.length` stuck at 0). A full editor recreate (fast refresh) hides it
 * by building a fresh live manager.
 *
 * This variant keeps the manager alive across view remounts: `view().destroy()`
 * detaches only the per-view selection-tracking listeners it added. The manager
 * lives in plugin state alongside `editor.editorState` and is garbage-collected
 * with the editor and its Y.Doc. Behaviour is otherwise identical to upstream.
 */
const createRemountSafeYUndoPlugin = ({
  protectedNodes = defaultProtectedNodes,
  trackedOrigins = [],
  undoManager = null,
}: {
  protectedNodes?: Set<string>;
  trackedOrigins?: any[];
  undoManager?: UndoManager | null;
} = {}) =>
  new Plugin<YUndoPluginState>({
    key: yUndoPluginKey,
    state: {
      init: (_initargs, state) => {
        const ystate = ySyncPluginKey.getState(state);
        const _undoManager =
          undoManager ||
          new UndoManager(ystate.type, {
            trackedOrigins: new Set([ySyncPluginKey, ...trackedOrigins]),
            deleteFilter: (item) => defaultDeleteFilter(item, protectedNodes),
            captureTransaction: (tr) => tr.meta.get("addToHistory") !== false,
          });
        return {
          undoManager: _undoManager,
          prevSel: null,
          hasUndoOps: _undoManager.undoStack.length > 0,
          hasRedoOps: _undoManager.redoStack.length > 0,
        };
      },
      apply: (_tr, val, oldState, state) => {
        const binding = ySyncPluginKey.getState(state).binding;
        const undoManager = val.undoManager;
        const hasUndoOps = undoManager.undoStack.length > 0;
        const hasRedoOps = undoManager.redoStack.length > 0;
        if (binding) {
          return {
            undoManager,
            prevSel: getRelativeSelection(binding, oldState),
            hasUndoOps,
            hasRedoOps,
          };
        } else if (
          hasUndoOps !== val.hasUndoOps ||
          hasRedoOps !== val.hasRedoOps
        ) {
          return Object.assign({}, val, { hasUndoOps, hasRedoOps });
        } else {
          // nothing changed
          return val;
        }
      },
    },
    view: (view) => {
      const ystate = ySyncPluginKey.getState(view.state);
      const undoManager = yUndoPluginKey.getState(view.state)!.undoManager;
      const onStackItemAdded = ({ stackItem }: { stackItem: any }) => {
        const binding = ystate.binding;
        if (binding) {
          stackItem.meta.set(
            binding,
            yUndoPluginKey.getState(view.state)!.prevSel,
          );
        }
      };
      // [fork] No `stack-item-popped` handler. Upstream copies the stored selection into
      // `binding.beforeTransactionSelection` there so the sync plugin restores it while applying the
      // undo. yjs 13.6 emits `stack-item-popped` only AFTER that transaction, so the value always
      // arrives too late, survives `afterAllTransactions`, and is restored by the NEXT remote change
      // instead: the caret jumps to an old undo position. The stored selection stays readable as
      // `stackItem.meta.get(binding)`; restoring it after undo/redo is left to the host editor.
      undoManager.on("stack-item-added", onStackItemAdded);
      return {
        destroy: () => {
          // Detach only the per-view listeners. Deliberately NOT
          // `undoManager.destroy()`: tiptap recreates the view on remount while
          // preserving the plugin state that holds this manager, so destroying it
          // would leave a dead manager bound to the remounted view (the broken
          // collaborative-undo bug). The manager is GC'd with the editor/Y.Doc.
          undoManager.off("stack-item-added", onStackItemAdded);
        },
      };
    },
  });

export const YUndoExtension = createExtension(
  ({
    editor,
    options,
  }: ExtensionOptions<{ undoManager?: UndoManager } | undefined>) => {
    // [fork:host-undo-manager] A host-owned manager is adopted and left alive: the host outlives this
    // editor and hands the manager to the next one (see CollaborationOptions.undoManager).
    const hostUndoManager = options?.undoManager ?? null;
    // The UndoManager now outlives the ProseMirror *view* (so undo survives view
    // remounts — see createRemountSafeYUndoPlugin), which means it is no longer
    // torn down on view destroy. It must instead be destroyed when the *editor* is
    // destroyed, otherwise its Yjs observers linger on the Y.Doc. `mount()` runs on
    // every (re)mount, so bind the editor's one-time "destroy" event once. tiptap
    // emits "destroy" before tearing the view down, so the manager is still
    // reachable via the captured reference when it fires.
    let editorDestroyBound = false;
    return {
      key: "yUndo",
      prosemirrorPlugins: [
        createRemountSafeYUndoPlugin({ undoManager: hostUndoManager }),
      ],
      dependsOn: ["yCursor", "ySync"],
      undoCommand: undoCommand,
      redoCommand: redoCommand,
      mount() {
        if (!editorDestroyBound && !hostUndoManager) {
          editorDestroyBound = true;
          const undoManager =
            yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager ??
            null;
          editor._tiptapEditor.on("destroy", () => undoManager?.destroy());
        }
        return undefined;
      },
    } as const;
  },
);
