/**
 * A CodeMirror 6 editor as a React component: line numbers, folding, bracket
 * matching, search (⌘F), undo history, and for JSON a linter that marks a parse
 * error where it is. The text stays the parent's: a change goes up through
 * `onChange`, and a new `value` from outside (a Variables edit, Discard) is put in
 * without losing the cursor's line.
 */
'use client';

import { useEffect, useRef } from 'react';
import { basicSetup } from 'codemirror';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { json, jsonParseLinter } from '@codemirror/lang-json';
import { javascript } from '@codemirror/lang-javascript';
import { linter, lintGutter } from '@codemirror/lint';
import { editorLook } from './cm-theme';

/** Props for the editor. */
export interface CodeEditorProps {
  /** The text. */
  value: string;
  /** json gets a linter; typescript is shown as code. */
  language: 'json' | 'typescript' | 'javascript';
  /** Names the editor for assistive tech (and tests). */
  label: string;
  /** Associate the editing surface with its visible field label. */
  labelledBy?: string;
  /** Associate optional field instructions with the editing surface. */
  describedBy?: string;
  /** Shown only: no typing. */
  readOnly?: boolean;
  /** The text changed. */
  onChange?: (text: string) => void;
  /** The cursor moved: its line and column, from 1. */
  onCursor?: (line: number, col: number) => void;
  /** ⌘S / Ctrl+S inside the editor. */
  onSave?: () => void;
}

/** The latest props, read by the editor's callbacks without rebuilding it. */
interface Latest {
  /** The props as last rendered. */
  current: CodeEditorProps;
}

/** The language support, with JSON's linter. */
const languageOf = (language: CodeEditorProps['language']): Extension[] =>
  language === 'json'
    ? [json(), linter(jsonParseLinter()), lintGutter()]
    : [javascript({ typescript: language === 'typescript' })];

/** Reports changes and cursor moves to the latest callbacks. */
function listener(props: Latest): Extension {
  return EditorView.updateListener.of((u) => {
    if (u.docChanged) props.current.onChange?.(u.state.doc.toString());
    if (u.selectionSet || u.docChanged) {
      const head = u.state.selection.main.head;
      const line = u.state.doc.lineAt(head);
      props.current.onCursor?.(line.number, head - line.from + 1);
    }
  });
}

/** Contenteditable needs an explicit keyboard and accessibility contract in viewer mode. */
function permissions({ label, labelledBy, describedBy, readOnly }: CodeEditorProps): Extension {
  const attrs = {
    'aria-label': label,
    'aria-readonly': String(!!readOnly),
    tabindex: '0',
    ...(labelledBy && { 'aria-labelledby': labelledBy }),
    ...(describedBy && { 'aria-describedby': describedBy }),
  };
  return [
    EditorState.readOnly.of(!!readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of(attrs),
  ];
}

/** Build a fresh history for the current document, including its language and editable state. */
function stateFor(props: Latest, lock: Compartment) {
  const { language, value, onSave } = props.current;
  const save = onSave
    ? keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (props.current.onSave?.(), true) }])
    : [];
  const extensions = [
    save,
    basicSetup,
    ...languageOf(language),
    ...editorLook,
    lock.of(permissions(props.current)),
    listener(props),
  ];
  return EditorState.create({ doc: value, extensions });
}

/** The editor, made once per language; outside changes to `value` are put in place. */
export default function CodeEditor(props: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef(props);
  const lock = useRef(new Compartment());
  useEffect(() => void (latest.current = props));
  useEffect(() => {
    const state = stateFor(latest, lock.current);
    view.current = new EditorView({ state, parent: host.current! });
    return () => view.current?.destroy();
  }, [props.language]);
  useEffect(() => {
    view.current?.dispatch({ effects: lock.current.reconfigure(permissions(latest.current)) });
  }, [props.language, props.readOnly, props.label, props.labelledBy, props.describedBy]);
  useEffect(() => {
    const v = view.current;
    if (!v || v.state.doc.toString() === props.value) return;
    if (props.language === 'javascript') v.setState(stateFor(latest, lock.current));
    else v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: props.value } });
  }, [props.value, props.language]);
  return <div ref={host} className="h-full min-h-0 overflow-hidden" />;
}
