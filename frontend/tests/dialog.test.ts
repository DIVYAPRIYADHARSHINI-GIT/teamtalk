import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Button, Dialog } from '../src/components/ui.tsx';

describe('dialog scroll-body accessibility', () => {
  it('gives read-only content its own labelled keyboard-focusable scroll region', () => {
    const html = renderToStaticMarkup(createElement(Dialog, { title: 'Task details', onClose: () => {}, children: 'Read-only task and review text' }));
    expect(html).toMatch(/role="region" aria-label="Task details content" tabindex="0"/);
    expect(html).toContain('focus-visible:ring-2');
    expect(html).toContain('Read-only task and review text');
  });
  it('retains the labelled modal and its header/footer controls', () => {
    const html = renderToStaticMarkup(createElement(Dialog, { title: 'Task details', onClose: () => {},
      children: 'Text', footer: createElement(Button, { children: 'Close task' }) }));
    expect(html).toMatch(/role="dialog" aria-modal="true" aria-labelledby="[^"]+"/);
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain('Close task');
  });
  it('escapes the content-region name rather than inserting title markup', () => {
    const html = renderToStaticMarkup(createElement(Dialog, { title: 'Read <task>', onClose: () => {}, children: 'Text' }));
    expect(html).toContain('aria-label="Read &lt;task&gt; content"');
    expect(html).not.toContain('<task>');
  });
});
