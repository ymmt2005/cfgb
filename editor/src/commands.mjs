import { commandsCtx, editorViewCtx } from "@milkdown/kit/core";
import { redoCommand, undoCommand } from "@milkdown/kit/plugin/history";
import {
  createCodeBlockCommand, insertHrCommand, toggleBlockquoteCommand, toggleBulletListCommand, toggleEmphasisCommand,
  toggleInlineCodeCommand, toggleOrderedListCommand, toggleStrongCommand, wrapInHeadingCommand,
} from "@milkdown/kit/preset/commonmark";
import {
  addColAfterCommand, addColBeforeCommand, addRowAfterCommand, addRowBeforeCommand, getGfmFormat, insertTableCommand,
  toggleStrikethroughCommand, toggleTaskListCommand,
} from "@milkdown/kit/preset/gfm";
import { NodeSelection, Selection, TextSelection } from "@milkdown/kit/prose/state";
import { deleteColumn, deleteRow, deleteTable, isInTable, selectedRect } from "@milkdown/kit/prose/tables";

// The kinds of GitHub alert the renderer draws.
export const ALERTS = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"];

const call = (command, payload) => (ctx) => ctx.get(commandsCtx).call(command.key, payload);
const view = (ctx) => ctx.get(editorViewCtx);
// A ProseMirror command run on the editor's view.
const prose = (command) => (ctx) => command(view(ctx).state, view(ctx).dispatch);

// A quote that starts with an alert's marker paragraph, around the selected
// blocks. The marker is text, as the renderer and serializer read it.
const insertAlert = (kind) => (ctx) => {
  const { state, dispatch } = view(ctx);
  const { schema } = state;
  const { $from, $to } = state.selection;
  const range = $from.blockRange($to, (node) => node.type.contentMatch.matchType(schema.nodes.blockquote) !== null);
  if (!range) return false;
  const marker = schema.nodes.paragraph.create(null, schema.text(`[!${kind}]`));
  const quote = schema.nodes.blockquote.create({ alert: kind }, [marker, ...state.doc.slice(range.start, range.end).content.content]);
  const shift = 1 + marker.nodeSize;
  const tr = state.tr.replaceWith(range.start, range.end, quote);
  tr.setSelection(TextSelection.create(tr.doc, state.selection.from + shift, state.selection.to + shift));
  dispatch(tr.scrollIntoView());
  return true;
};

// A divider in place of an empty paragraph, or after the cursor's
// paragraph, with the cursor in the block after it.
const insertDivider = (ctx) => {
  const { state, dispatch } = view(ctx);
  const { schema } = state;
  const { $from } = state.selection;
  const hr = schema.nodes.hr.create();
  const empty = $from.parent.type.name === "paragraph" && !$from.parent.content.size;
  const parent = $from.depth > 0 && $from.node($from.depth - 1);
  const index = $from.depth > 0 && $from.index($from.depth - 1);
  if (!parent || !parent.canReplaceWith(index, empty ? index + 1 : index, hr.type)) return call(insertHrCommand)(ctx);
  const tr = empty ? state.tr.replaceWith($from.before(), $from.after(), hr) : state.tr.insert($from.after(), hr);
  const after = (empty ? $from.before() : $from.after()) + hr.nodeSize;
  if (after === tr.doc.content.size) tr.insert(after, schema.nodes.paragraph.create());
  tr.setSelection(Selection.findFrom(tr.doc.resolve(after), 1, true) ?? Selection.near(tr.doc.resolve(after)));
  dispatch(tr.scrollIntoView());
  return true;
};

// Align the column of the selected cell, as GFM aligns whole columns.
const alignColumn = (alignment) => (ctx) => {
  const { state, dispatch } = view(ctx);
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  const tr = state.tr;
  for (let row = 0; row < rect.map.height; row++) {
    for (let column = rect.left; column < rect.right; column++)
      tr.setNodeAttribute(rect.tableStart + rect.map.map[row * rect.map.width + column], "alignment", alignment);
  }
  dispatch(tr);
  return true;
};

// The header row of a GFM table cannot be removed on its own.
const deleteBodyRow = (ctx) => {
  const { state } = view(ctx);
  if (!isInTable(state) || selectedRect(state).top === 0) return false;
  return prose(deleteRow)(ctx);
};
const deleteTableColumn = (ctx) => {
  const { state } = view(ctx);
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  return prose(rect.right - rect.left === rect.map.width ? deleteTable : deleteColumn)(ctx);
};

const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
// A shortcut as the reader's keyboard labels it.
export function shortcutLabel(keys) {
  if (!keys) return "";
  return keys.split("-").map((key) => ({
    Mod: mac ? "⌘" : "Ctrl", Alt: mac ? "⌥" : "Alt", Shift: mac ? "⇧" : "Shift",
  })[key] ?? key.toUpperCase()).join(mac ? "" : "+");
}

// What the toolbar, the slash menu and the selection bubble do, by name: a
// label, the shortcut Milkdown or the editor binds, and the action on the
// editor's context.
export const ACTIONS = {
  undo: { label: "Undo", keys: "Mod-z", run: call(undoCommand) },
  redo: { label: "Redo", keys: "Mod-Shift-z", run: call(redoCommand) },
  paragraph: { label: "Text", keys: "Mod-Alt-0", run: call(wrapInHeadingCommand, 0) },
  heading2: { label: "Heading", keys: "Mod-Alt-2", run: call(wrapInHeadingCommand, 2) },
  heading3: { label: "Subheading", keys: "Mod-Alt-3", run: call(wrapInHeadingCommand, 3) },
  heading4: { label: "Minor heading", keys: "Mod-Alt-4", run: call(wrapInHeadingCommand, 4) },
  bold: { label: "Bold", keys: "Mod-b", run: call(toggleStrongCommand) },
  italic: { label: "Italic", keys: "Mod-i", run: call(toggleEmphasisCommand) },
  strike: { label: "Strikethrough", keys: "Mod-Alt-x", run: call(toggleStrikethroughCommand) },
  code: { label: "Inline code", keys: "Mod-e", run: call(toggleInlineCodeCommand) },
  list: { label: "Bulleted list", keys: "Mod-Alt-8", run: call(toggleBulletListCommand) },
  ordered: { label: "Numbered list", keys: "Mod-Alt-7", run: call(toggleOrderedListCommand) },
  task: { label: "Task list", run: call(toggleTaskListCommand) },
  quote: { label: "Quote", keys: "Mod-Shift-b", run: call(toggleBlockquoteCommand) },
  codeBlock: { label: "Code block", keys: "Mod-Alt-c", run: call(createCodeBlockCommand, "") },
  diagram: { label: "Mermaid diagram", run: call(createCodeBlockCommand, "mermaid") },
  table: { label: "Table", run: call(insertTableCommand, { row: 3, col: 3 }) },
  divider: { label: "Divider", run: insertDivider },
  ...Object.fromEntries(ALERTS.map((kind) => [`alert${kind}`, {
    label: kind[0] + kind.slice(1).toLowerCase(), run: insertAlert(kind),
  }])),
  rowAbove: { label: "Row above", run: call(addRowBeforeCommand) },
  rowBelow: { label: "Row below", run: call(addRowAfterCommand) },
  columnLeft: { label: "Column left", run: call(addColBeforeCommand) },
  columnRight: { label: "Column right", run: call(addColAfterCommand) },
  deleteRow: { label: "Delete row", run: deleteBodyRow },
  deleteColumn: { label: "Delete column", run: deleteTableColumn },
  alignLeft: { label: "Align left", run: alignColumn("left") },
  alignCenter: { label: "Align center", run: alignColumn("center") },
  alignRight: { label: "Align right", run: alignColumn("right") },
  deleteTable: { label: "Delete table", run: prose(deleteTable) },
};

// Run an action by name on the editor and return focus to the text.
export function runAction(editor, name) {
  return editor.action((ctx) => {
    const done = ACTIONS[name].run(ctx);
    view(ctx).focus();
    return done;
  });
}

// The formatting at the selection, as the toolbar shows it.
export function formatState(ctx, state = view(ctx).state) {
  const format = getGfmFormat(ctx, state);
  // A selected image is in the style of its paragraph.
  const parent = state.selection.$from.parent;
  const inline = state.selection instanceof NodeSelection && state.selection.node.isInline;
  const block = inline ? parent.type.name : format.block;
  const level = inline ? (block === "heading" ? parent.attrs.level : null) : format.headingLevel;
  return {
    block: level ? `heading${level}` : block === "paragraph" ? "paragraph" : "",
    marks: { bold: format.strong, italic: format.emphasis, strike: format.strikethrough, code: format.inlineCode, link: Boolean(format.link) },
    list: format.list,
    quote: format.blockquote,
    table: isInTable(state),
  };
}
