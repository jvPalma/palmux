// ── One row of the chat ───────────────────────────────────────────────────────

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { JsonObject } from '@palmux/shared';
import { useMobileLayer } from '../review/review-density';
import { Collapsible, type RowComponentProps } from '../ui';
import { renderProse } from './agent-prose';
import type { ChatRow } from './useAgentTranscript';

type ToolRow = Extract<ChatRow, { kind: 'tool' }>;

export interface ChatRowProps {
  rows: readonly ChatRow[];
  /** The tool calls that are open, by `toolUseId`: a row that scrolls away unmounts. */
  openTools: Set<string>;
  /** A row's height, and whether it is a tool call that is open. */
  onMeasure: (index: number, height: number, open: boolean) => void;
}

/** What a reply was rendered to, so a row that scrolls back in is not plain text again first. */
const rendered = new WeakMap<ChatRow, string>();

/** Whether a row that was drawn has the form it keeps: a reply is plain text before it is markdown. */
export const isSettled = (row: ChatRow | undefined): boolean =>
  row?.kind !== 'assistant' || rendered.has(row);

const Reply = ({ row }: { row: ChatRow & { text: string } }) => {
  const [html, setHtml] = useState(() => rendered.get(row));
  useEffect(() => {
    if (html !== undefined) return;
    let live = true;
    void renderProse(row.text).then(
      (result) => {
        rendered.set(row, result);
        if (live) setHtml(result);
      },
      // The renderer did not load (a client rebuilt under this window): the text stays as it is.
      () => {},
    );
    return () => {
      live = false;
    };
  }, [row, html]);
  if (html === undefined) return <div className="chat-reply chat-plain">{row.text}</div>;
  return <div className="chat-reply md-body" dangerouslySetInnerHTML={{ __html: html }} />;
};

const inputText = (input: JsonObject): string =>
  Object.entries(input)
    .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join('\n');

const Tool = ({ row, openTools }: { row: ToolRow; openTools: Set<string> }) => {
  const { toolUseId, name, summary, input, result } = row;
  const mobile = useMobileLayer();
  const box = useRef<HTMLDivElement | null>(null);

  // The kit's section holds its own state and tells nobody, so it is read off the section as the
  // row goes.
  useLayoutEffect(() => {
    const section = box.current?.firstElementChild;
    return () => {
      if (section?.getAttribute('data-state') === 'open') openTools.add(toolUseId);
      else openTools.delete(toolUseId);
    };
  }, [toolUseId, openTools]);

  return (
    <div ref={box}>
      <Collapsible
        className="chat-tool"
        size={mobile ? 'xs' : 'sm'}
        defaultOpen={openTools.has(toolUseId)}
        data-testid="chat-tool"
        title={
          <span className="chat-tool-title" title={summary}>
            <span className="chat-tool-name">{name}</span> {summary}
          </span>
        }
      >
        <div className="chat-tool-body">
          <pre className="chat-pre" data-testid="chat-tool-input">
            {inputText(input)}
          </pre>
          {result && (
            <pre className="chat-pre" data-testid="chat-tool-result" data-error={result.isError}>
              {result.text || '(no output)'}
            </pre>
          )}
        </div>
      </Collapsible>
    </div>
  );
};

const RowBody = memo(({ row, openTools }: { row: ChatRow; openTools: Set<string> }) => {
  switch (row.kind) {
    case 'user':
      return <div className="chat-said chat-plain">{row.text}</div>;
    case 'assistant':
      return <Reply row={row} />;
    case 'tool':
      return <Tool row={row} openTools={openTools} />;
    case 'skipped':
      return <div className="chat-skipped">A record too large to show</div>;
  }
});

export const ChatRowItem = ({
  index,
  style,
  ariaAttributes,
  rows,
  openTools,
  onMeasure,
}: RowComponentProps<ChatRowProps>) => {
  const box = useRef<HTMLDivElement | null>(null);

  // Before the first paint, so a row never shows at the height it was guessed to have, and from
  // then on whenever it changes: a reply that became markdown, a tool call that was opened.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = (): void => {
      const { height } = element.getBoundingClientRect();
      onMeasure(index, height, element.querySelector('.chat-tool[data-state="open"]') !== null);
    };
    measure();
    // Observers run before the paint and React's own update would come after it: for a frame the row
    // would lie over the ones below.
    const observer = new ResizeObserver(() => flushSync(measure));
    observer.observe(element);
    return () => observer.disconnect();
  }, [index, onMeasure]);

  const row = rows[index];
  if (!row) return null;
  return (
    <div
      ref={box}
      {...ariaAttributes}
      className="chat-row"
      data-testid="chat-row"
      // The height is the row's own: it is what the list measures.
      style={{ ...style, height: 'auto' }}
    >
      <RowBody row={row} openTools={openTools} />
    </div>
  );
};
