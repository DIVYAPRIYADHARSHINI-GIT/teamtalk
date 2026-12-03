// Message text: Markdown (GitHub flavour) with code highlighting, @mentions and safe links.
// Raw HTML in a message is never rendered; it is shown as the text that was typed.
import { Check, Copy } from 'lucide-react';
import { memo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import ReactMarkdown, { type Components, type ExtraProps, type Options } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { isEmojiOnly, splitMentions } from '../lib/format.ts';
import { copyText } from '../lib/images.ts';
import { setModal, useApp } from '../store/store.ts';
import type { UserDto } from '../types.ts';
import { cx } from './ui.tsx';

// ---- @mentions --------------------------------------------------------------------------

/** The few parts of the syntax tree this file touches. */
type Node = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[] };
const SKIP = new Set(['code', 'pre', 'a']);
const MENTION_CLASS = 'tt-mention';

/** Wraps each "@handle" in a marked span, except inside code and links. */
function markMentions(node: Node): void {
  if (!node.children) return;
  const out: Node[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('@')) {
      const parts = splitMentions(child.value);
      if (parts.some((part) => part.handle !== null)) {
        for (const part of parts) {
          if (part.handle === null) out.push({ type: 'text', value: part.text });
          else out.push({ type: 'element', tagName: 'span', properties: { className: [MENTION_CLASS] }, children: [{ type: 'text', value: part.text }] });
        }
        continue;
      }
    } else if (child.type === 'element' && !SKIP.has(child.tagName ?? '')) {
      markMentions(child);
    }
    out.push(child);
  }
  node.children = out;
}
const rehypeMentions = () => (tree: Node) => markMentions(tree);

let indexedUsers: Record<number, UserDto> | null = null;
let byHandle = new Map<string, UserDto>();
function userByHandle(users: Record<number, UserDto>, handle: string): UserDto | undefined {
  if (indexedUsers !== users) {
    byHandle = new Map(Object.values(users).map((user) => [user.handle, user]));
    indexedUsers = users;
  }
  return byHandle.get(handle);
}

function Mention({ text }: { text: string }) {
  const handle = text.slice(1).toLowerCase();
  const user = useApp((s) => userByHandle(s.users, handle));
  const meId = useApp((s) => s.me?.id);
  if (handle === 'channel' || handle === 'here' || handle === 'everyone') return <span className="rounded bg-me-bg px-1 font-medium text-me-fg">{text}</span>;
  if (!user) return <>{text}</>;
  return (
    <button
      type="button"
      title={user.name}
      onClick={() => setModal({ kind: 'profile', userId: user.id })}
      className={cx('rounded px-1 font-medium hover:underline', user.id === meId ? 'bg-me-bg text-me-fg' : 'bg-mention-bg text-mention-fg')}
    >
      {text}
    </button>
  );
}

// ---- elements ---------------------------------------------------------------------------

function CodeBlock({ node: _node, children, ...rest }: ComponentProps<'pre'> & ExtraProps) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(ref.current?.innerText ?? ''))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="group/code relative">
      {/* Focusable so that wide code can be scrolled with the keyboard. */}
      <pre ref={ref} tabIndex={0} {...rest}>
        {children}
      </pre>
      <button
        type="button"
        aria-label={copied ? 'Copied' : 'Copy code'}
        title={copied ? 'Copied' : 'Copy code'}
        onClick={() => void copy()}
        className="touch-show absolute right-1.5 top-1.5 inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-bg text-fg-soft opacity-0 hover:text-fg focus-visible:opacity-100 group-hover/code:opacity-100"
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
}

/** Headings typed in a message are shown as bold lines, so they do not disturb the page's own headings. */
const heading = (level: number) =>
  function Heading({ node: _node, children }: { children?: ReactNode } & ExtraProps) {
    return <p className={`md-h md-h${level}`}>{children}</p>;
  };

const COMPONENTS: Components = {
  a: ({ node: _node, href, children, ...rest }) => (
    <a {...rest} href={href} target="_blank" rel="noopener noreferrer nofollow">
      {children}
    </a>
  ),
  // Pictures from other websites are not loaded into the conversation; they are shown as a link.
  img: ({ src, alt }) => (
    <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noopener noreferrer nofollow">
      {alt || 'image'} (picture link)
    </a>
  ),
  span: ({ node: _node, className, children, ...rest }) =>
    className === MENTION_CLASS && typeof children === 'string' ? (
      <Mention text={children} />
    ) : (
      <span className={className} {...rest}>
        {children}
      </span>
    ),
  pre: CodeBlock,
  table: ({ node: _node, children, ...rest }) => (
    <table tabIndex={0} {...rest}>
      {children}
    </table>
  ),
  input: ({ node: _node, checked, type }) => <input type={type} checked={Boolean(checked)} readOnly disabled aria-label={checked ? 'Done' : 'Not done'} />,
  h1: heading(1),
  h2: heading(2),
  h3: heading(3),
  h4: heading(3),
  h5: heading(3),
  h6: heading(3),
};

const REMARK: Options['remarkPlugins'] = [remarkGfm, remarkBreaks];
// Code is only coloured when its language is named; mentions are marked afterwards, outside code.
const REHYPE = [[rehypeHighlight, { detect: false }], rehypeMentions] as Options['rehypePlugins'];

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cx('md', isEmojiOnly(text) && 'md-emoji', className)}>
      <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={REHYPE} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
