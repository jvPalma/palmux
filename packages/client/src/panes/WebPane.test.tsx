// Web pane: sandboxed iframe, URL edit → normalized updateTab, reload remount,
// open-externally fallback, phone width.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { parse, Rule } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabMeta } from '@palmux/shared';
import { WebPane } from './WebPane';
import { Icon } from '../ui/icons';
import { useKeybindings } from '../keybindings/useKeybindings';

const TAB: TabMeta = { id: '4', kind: 'web', url: 'https://sb.local' };

afterEach(() => vi.restoreAllMocks());

/** The drawn shapes of a registered icon, to compare against what a control
 *  rendered. Rendered into a detached node so `screen` never sees it. */
const iconPaths = (name: string): string | undefined => {
  const host = document.createElement('div');
  render(<Icon name={name} />, { container: host });
  return host.querySelector('svg')?.innerHTML;
};

const renderPane = () => {
  const onChangeUrl = vi.fn();
  const onMenu = vi.fn();
  render(<WebPane tab={TAB} onChangeUrl={onChangeUrl} onMenu={onMenu} />);
  return { onChangeUrl, onMenu };
};

describe('WebPane', () => {
  it('renders a sandboxed iframe pointed at the tab url (cross-origin keeps allow-same-origin)', () => {
    renderPane();
    const iframe = screen.getByTestId('pane-iframe-4') as HTMLIFrameElement;
    expect(iframe.getAttribute('src')).toBe('https://sb.local');
    expect(iframe.getAttribute('sandbox')).toBe(
      'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads',
    );
  });

  it('drops allow-same-origin for a SAME-ORIGIN artifact (no sandbox escape)', () => {
    render(
      <WebPane
        tab={{ id: '5', kind: 'web', url: '/artifacts/report.html' }}
        onChangeUrl={vi.fn()}
        onMenu={undefined}
      />,
    );
    const iframe = screen.getByTestId('pane-iframe-5') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe(
      'allow-scripts allow-forms allow-popups allow-downloads',
    );
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('never puts a non-embeddable url in src (renders about:blank instead)', () => {
    // A hostile value that slipped past the server would still not execute.
    render(
      <WebPane
        tab={{ id: '6', kind: 'web', url: 'javascript:alert(1)' }}
        onChangeUrl={vi.fn()}
        onMenu={undefined}
      />,
    );
    const iframe = screen.getByTestId('pane-iframe-6') as HTMLIFrameElement;
    expect(iframe.getAttribute('src')).toBe('about:blank');
  });

  it('commits a normalized URL on Enter', () => {
    const p = renderPane();
    const input = screen.getByTestId('pane-url');
    fireEvent.change(input, { target: { value: 'grafana.local/d/1' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(p.onChangeUrl).toHaveBeenCalledWith('https://grafana.local/d/1');
  });

  it('does not commit on Escape or an unchanged/invalid URL', () => {
    const p = renderPane();
    const input = screen.getByTestId('pane-url');
    fireEvent.change(input, { target: { value: 'javascript:alert(1)' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: 'somewhere.new' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(p.onChangeUrl).not.toHaveBeenCalled();
    expect((input as HTMLInputElement).value).toBe('https://sb.local'); // draft reset
  });

  it('open-externally uses a real browser tab (frame-refusal fallback)', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderPane();
    fireEvent.click(screen.getByTestId('pane-external'));
    expect(open).toHaveBeenCalledWith('https://sb.local', '_blank', 'noopener');
  });

  it('the menu button opens the drawer on mobile', () => {
    const p = renderPane();
    const menu = screen.getByTestId('pane-menu');
    expect(menu.querySelector('svg')?.innerHTML).toBe(iconPaths('menu'));
    expect(menu).toHaveAttribute('aria-label', 'Open drawer');
    fireEvent.pointerDown(menu);
    expect(p.onMenu).toHaveBeenCalled();
  });

  // Every header control is icon-only now, and the icon is aria-hidden: the
  // label is the whole accessible name, so losing one would leave a nameless button.
  it('draws each header control as an icon and keeps its accessible name', () => {
    renderPane();
    for (const [id, label, icon] of [
      ['pane-back', 'Back', 'arrow-left'],
      ['pane-forward', 'Forward', 'arrow-right'],
      ['pane-reload', 'Reload', 'reload'],
      ['pane-external', 'Open externally', 'external'],
      ['web-phone', 'Phone width', 'phone'],
    ] as const) {
      const button = screen.getByTestId(id);
      expect(button.querySelectorAll('svg')).toHaveLength(1);
      // Back points left and forward points right: swapping them would still
      // draw four different shapes, so each is compared to ITS icon.
      expect(button.querySelector('svg')?.innerHTML, id).toBe(iconPaths(icon));
      expect(button).toHaveAttribute('aria-label', label);
      expect(button.textContent).toBe('');
    }
  });

  it('routes a loopback url through the proxy and KEEPS allow-same-origin', () => {
    // Without it the framed app's ESM assets are fetched uncredentialed (CORS
    // mode + opaque origin) and the cookie gate / workstation ingress bounces
    // them — measured as a 302 to _workstation/forwardAuthCookie. The proxy is
    // useless without this, unlike /artifacts/* which must stay opaque.
    render(
      <WebPane
        tab={{ id: '7', kind: 'web', url: 'http://localhost:5173' }}
        onChangeUrl={vi.fn()}
        onMenu={undefined}
      />,
    );
    const iframe = screen.getByTestId('pane-iframe-7') as HTMLIFrameElement;
    expect(iframe.getAttribute('src')).toBe('/webproxy/5173/');
    expect(iframe.getAttribute('sandbox')).toContain('allow-same-origin');
  });

  it('a same-origin ARTIFACT still gets the opaque origin (proxy is the exception)', () => {
    render(
      <WebPane
        tab={{ id: '8', kind: 'web', url: '/artifacts/x.html' }}
        onChangeUrl={vi.fn()}
        onMenu={undefined}
      />,
    );
    expect(screen.getByTestId('pane-iframe-8').getAttribute('sandbox')).not.toContain(
      'allow-same-origin',
    );
  });

  it('back / forward walk the top-level joint history (the framed page is unreachable)', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const forward = vi.spyOn(window.history, 'forward').mockImplementation(() => {});
    renderPane();
    fireEvent.click(screen.getByTestId('pane-back'));
    fireEvent.click(screen.getByTestId('pane-forward'));
    expect(back).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('a url change navigates the SAME frame element (history survives)', () => {
    // Keying the iframe on the url tore down the browsing context on every
    // url-bar commit, which pruned its session-history entries and left ←
    // nothing to walk back to. Same sandbox class ⇒ same element.
    const { rerender } = render(<WebPane tab={TAB} onChangeUrl={vi.fn()} onMenu={undefined} />);
    const before = screen.getByTestId('pane-iframe-4');
    rerender(
      <WebPane
        tab={{ ...TAB, url: 'https://sb.local/next' }}
        onChangeUrl={vi.fn()}
        onMenu={undefined}
      />,
    );
    const after = screen.getByTestId('pane-iframe-4');
    expect(after).toBe(before);
    expect(after.getAttribute('src')).toBe('https://sb.local/next');
  });

  it('REMOUNTS when the sandbox class flips (the attribute applies at navigation time)', () => {
    // cross-origin → same-origin must not reuse a frame carrying
    // allow-same-origin, or the artifact would inherit our authenticated origin.
    const { rerender } = render(<WebPane tab={TAB} onChangeUrl={vi.fn()} onMenu={undefined} />);
    const before = screen.getByTestId('pane-iframe-4');
    rerender(
      <WebPane
        tab={{ ...TAB, url: '/artifacts/report.html' }}
        onChangeUrl={vi.fn()}
        onMenu={undefined}
      />,
    );
    const after = screen.getByTestId('pane-iframe-4');
    expect(after).not.toBe(before);
    expect(after.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('reload remounts the frame', () => {
    renderPane();
    const before = screen.getByTestId('pane-iframe-4');
    fireEvent.click(screen.getByTestId('pane-reload'));
    expect(screen.getByTestId('pane-iframe-4')).not.toBe(before);
  });
});

describe('phone width', () => {
  const DEV: TabMeta = { id: '4', kind: 'web', url: 'http://localhost:5173/' };
  const ENTRY = '4|http://localhost:5173/';

  beforeEach(() => localStorage.clear());

  const mount = (tab: TabMeta = DEV) => render(<WebPane tab={tab} onChangeUrl={vi.fn()} />);
  const toggle = () => screen.getByTestId('web-phone');
  const frame = () => screen.getByTestId('pane-iframe-4');
  const stored = (): unknown => JSON.parse(localStorage.getItem('palmux-web-phone') ?? 'null');

  it('narrows the frame that is on screen, without a reload, and gives the width back', () => {
    mount();
    const before = frame();
    const src = before.getAttribute('src');
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(before).not.toHaveAttribute('data-phone');

    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(frame()).toBe(before);
    expect(frame().getAttribute('src')).toBe(src);
    expect(frame()).toHaveAttribute('data-phone', 'true');

    fireEvent.click(toggle());
    expect(frame()).toBe(before);
    expect(frame()).not.toHaveAttribute('data-phone');
    expect(stored()).toEqual([]);
  });

  it('is remembered on this device for the tab and its url', () => {
    const first = mount();
    fireEvent.click(toggle());
    expect(stored()).toEqual([ENTRY]);
    first.unmount();
    mount();
    expect(frame()).toHaveAttribute('data-phone', 'true');
  });

  // Ids are recycled lowest-free, so a new web tab can take the id of one that was narrow.
  it('starts off for a recycled id with another url, mounted afresh or already on screen', () => {
    localStorage.setItem('palmux-web-phone', JSON.stringify([ENTRY]));
    const other = { ...DEV, url: 'http://localhost:3000/' };
    const first = mount(other);
    expect(frame()).not.toHaveAttribute('data-phone');
    first.unmount();

    const { rerender } = mount();
    expect(frame()).toHaveAttribute('data-phone', 'true');
    rerender(<WebPane tab={other} onChangeUrl={vi.fn()} />);
    expect(frame()).not.toHaveAttribute('data-phone');
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
  });

  it('turns one tab off and keeps the others', () => {
    localStorage.setItem('palmux-web-phone', JSON.stringify(['9|https://a.test/', ENTRY]));
    mount();
    fireEvent.click(toggle());
    expect(stored()).toEqual(['9|https://a.test/']);
  });

  it.each(['not json', '{"a":1}', '[1,null]'])('reads the stored value %s as off', (value) => {
    localStorage.setItem('palmux-web-phone', value);
    mount();
    expect(frame()).not.toHaveAttribute('data-phone');
    fireEvent.click(toggle());
    expect(stored()).toEqual([ENTRY]);
  });

  it('still toggles when storage refuses the write', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    mount();
    fireEvent.click(toggle());
    expect(frame()).toHaveAttribute('data-phone', 'true');
  });

  // happy-dom lays nothing out, and the component's sheet is not applied in a test: the width is
  // read from the rule. It must also beat index.css's `.pane-iframe { width: 100% }`, whatever
  // order the bundler emits the two sheets in.
  it('is 390px, centred, by a rule that outranks the frame’s own width', () => {
    const rules: Record<string, Record<string, string>> = {};
    parse(readFileSync(join(__dirname, 'web-pane.css'), 'utf8')).walkRules((rule: Rule) => {
      const declarations: Record<string, string> = {};
      rule.walkDecls((d) => {
        declarations[d.prop] = d.value;
      });
      rules[rule.selector] = declarations;
    });
    // No `max-width`, and no shrinking: a narrower pane scrolls to the rest of the page.
    expect(rules[".pane-iframe[data-phone='true']"]).toEqual({
      flex: 'none',
      width: '390px',
      margin: '0 auto',
    });
    expect(rules['.web-scroll']).toMatchObject({ display: 'flex', 'overflow-x': 'auto' });
    mount();
    expect(frame().parentElement).toHaveClass('web-scroll');
  });
});

// A key typed inside a frame fires in the frame's window, so Ctrl+Alt+D never reached the app
// while a proxied localhost page had focus. happy-dom loads no proxied page, so the frame's
// window is stood in for: an EventTarget where the browser would allow a listener, a throwing
// one where it would refuse (a cross-origin site, an opaque artifact).
describe('shortcuts typed inside the frame', () => {
  const LOOPBACK: TabMeta = { id: '5', kind: 'web', url: 'http://localhost:5173/' };

  const mount = (contentWindow: () => unknown) => {
    const dictate = vi.fn();
    const Host = () => {
      useKeybindings({ dictate });
      return <WebPane tab={LOOPBACK} onChangeUrl={vi.fn()} />;
    };
    render(<Host />);
    const iframe = screen.getByTestId('pane-iframe-5');
    Object.defineProperty(iframe, 'contentWindow', { get: contentWindow });
    return { dictate, iframe };
  };

  const key = (init: KeyboardEventInit) =>
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });

  it('run the app action once the frame has loaded, and are taken from the page', () => {
    const frameWindow = new EventTarget();
    const { dictate, iframe } = mount(() => frameWindow);
    fireEvent.load(iframe);
    fireEvent.load(iframe); // a second load of the same window adds nothing
    const chord = key({ key: 'd', code: 'KeyD', ctrlKey: true, altKey: true });
    frameWindow.dispatchEvent(chord);
    expect(dictate).toHaveBeenCalledTimes(1);
    expect(chord.defaultPrevented).toBe(true);
  });

  it('leave every other key to the page', () => {
    const frameWindow = new EventTarget();
    const { dictate, iframe } = mount(() => frameWindow);
    fireEvent.load(iframe);
    const typed = key({ key: 'd', code: 'KeyD' });
    frameWindow.dispatchEvent(typed);
    expect(dictate).not.toHaveBeenCalled();
    expect(typed.defaultPrevented).toBe(false);
  });

  it('leave the hidden page once the pane is hidden, so the next keys cannot reach it', () => {
    const { rerender } = render(<WebPane tab={LOOPBACK} onChangeUrl={vi.fn()} />);
    const iframe = screen.getByTestId('pane-iframe-5');
    iframe.focus();
    expect(document.activeElement).toBe(iframe);
    rerender(<WebPane tab={LOOPBACK} onChangeUrl={vi.fn()} visible={false} />);
    expect(document.activeElement).not.toBe(iframe);
  });

  it('do not break a frame the browser will not let us listen to', () => {
    const refusing = {
      addEventListener: () => {
        throw new DOMException(
          'Blocked a frame from accessing a cross-origin frame.',
          'SecurityError',
        );
      },
    };
    const { iframe } = mount(() => refusing);
    expect(() => fireEvent.load(iframe)).not.toThrow();
  });
});
