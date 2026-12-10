// The breadcrumb navigator: how a path is cut into crumbs, what a crumb's menu lists, how the
// menu walks into other folders, and what it refuses to show. The listing call is stubbed by
// folder, so a test names what the SERVER would answer for each `dir` it is asked about.

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Breadcrumbs, MAX_MENU_ENTRIES, crumbsOf } from './Breadcrumbs';
import { __setIconIndex } from './file-icons';
import type { FileEntry } from './files-api';

const dirE = (name: string): FileEntry => ({ name, dir: true, size: 0, mtime: 1, symlink: false });
const fileE = (name: string): FileEntry => ({ name, dir: false, size: 1, mtime: 1, symlink: false });

/** What the server answers for a dir: entries, a different reported path, or a failure. */
type Answer = FileEntry[] | { reported: string; entries: FileEntry[] } | { status: number; error?: string };

let fetchMock: ReturnType<typeof vi.fn>;
let answers: Record<string, Answer>;
const asked = (): string[] =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/files/list'))
    .map((url) => decodeURIComponent(url.split('dir=')[1] ?? ''));

const respond = (url: string) => {
  if (!url.startsWith('/files/list')) return { ok: false, status: 404, json: async () => ({}) };
  const dir = decodeURIComponent(url.split('dir=')[1] ?? '');
  const answer = answers[dir];
  if (answer === undefined) return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  if ('status' in answer) {
    return { ok: false, status: answer.status, json: async () => (answer.error ? { error: answer.error } : {}) };
  }
  const [path, entries] = Array.isArray(answer) ? [dir, answer] : [answer.reported, answer.entries];
  const parent = path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/';
  return { ok: true, status: 200, json: async () => ({ path, parent, entries }) };
};

beforeEach(() => {
  // The icon index is module state: a test that held its fetch must not leave it in flight for the next.
  __setIconIndex(null);
  answers = {};
  fetchMock = vi.fn((url: string) => Promise.resolve(respond(url)));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const labels = (): string[] => screen.getAllByRole('menuitem').map((item) => item.textContent ?? '');
const crumb = (i: number) => screen.getByTestId(`bc-crumb-${i}`);
const open = async (i: number) => {
  await userEvent.click(crumb(i));
  await screen.findByRole('menu');
};

describe('crumbsOf', () => {
  it('cuts an absolute path into one crumb per segment, the file last', () => {
    expect(crumbsOf('/home/user/notes.md')).toEqual([
      { label: 'home', dir: '/home', file: false },
      { label: 'user', dir: '/home/user', file: false },
      // The file's menu lists the folder it sits in: its siblings.
      { label: 'notes.md', dir: '/home/user', file: true },
    ]);
  });

  it('builds the crumbs from the canonical path', () => {
    expect(crumbsOf('/work/./notes.md').map((c) => [c.label, c.dir])).toEqual([
      ['work', '/work'],
      ['notes.md', '/work'],
    ]);
    expect(crumbsOf('//work//a/../notes.md').map((c) => c.label)).toEqual(['work', 'notes.md']);
  });

  it('keeps a trailing space, which names a different folder', () => {
    expect(crumbsOf('/work/report /x.md').map((c) => c.dir)).toEqual(['/work', '/work/report ', '/work/report ']);
  });

  it('puts a file in the root under a crumb that lists the root', () => {
    expect(crumbsOf('/a.md')).toEqual([{ label: 'a.md', dir: '/', file: true }]);
  });

  it('has no crumbs for a path that is not absolute, or for the root', () => {
    for (const path of ['', 'a/b.md', ' /a.md', '/']) expect(crumbsOf(path), path).toEqual([]);
  });
});

describe('the bar', () => {
  it('draws the crumbs in order with the file last and bold, and the whole path as its title', () => {
    render(<Breadcrumbs path="/p/q/CLAUDE.md" onOpenFile={vi.fn()} />);
    const bar = screen.getByTestId('breadcrumbs');
    expect(bar).toHaveAttribute('title', '/p/q/CLAUDE.md');
    expect(within(bar).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['p', 'q', 'CLAUDE.md']);
    expect(crumb(2).querySelector('b')?.textContent).toBe('CLAUDE.md');
    expect(crumb(2)).toHaveAttribute('aria-current', 'page');
    expect(crumb(0).querySelector('b')).toBeNull();
  });

  it('draws plain text, with no menus, when the host cannot open files', () => {
    render(<Breadcrumbs path="/p/CLAUDE.md" />);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('pCLAUDE.md');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('draws a path with no crumbs as it is', () => {
    render(<Breadcrumbs path="notes.md" onOpenFile={vi.fn()} />);
    expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('notes.md');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('takes its test id from the host', () => {
    render(<Breadcrumbs path="/a.md" data-testid="file-pane-path" />);
    expect(screen.getByTestId('file-pane-path')).toBeInTheDocument();
  });

  it('shows the end of a long path, and again when a hidden bar first gets a width', () => {
    let scrollWidth = 0;
    const width = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(() => scrollWidth);
    const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => 0);
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    // Mounted under display: none, as a restored tab is: nothing to measure.
    render(<Breadcrumbs path="/a/b/c/d.md" onOpenFile={vi.fn()} />);
    const bar = screen.getByTestId('breadcrumbs');
    expect(bar.scrollLeft).toBe(0);
    // It is shown: the bar has a width and a path wider than it.
    scrollWidth = 480;
    client.mockImplementation(() => 200);
    for (const notify of observers) notify();
    expect(bar.scrollLeft).toBe(480);
    width.mockRestore();
    client.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe('a crumb menu', () => {
  beforeEach(() => {
    answers = {
      '/': [dirE('home'), fileE('boot.txt')],
      '/home': [dirE('user'), dirE('other'), fileE('readme')],
      '/home/user': [dirE('docs'), fileE('a.md'), fileE('b.md')],
      '/home/user/docs': [fileE('c.md')],
      '/home/user/empty': [],
    };
  });

  it('lists the folder of its crumb: folders first as the server sent them, then files', async () => {
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(0);
    expect(asked()).toEqual(['/home']);
    // /home has a way up, to /.
    expect(labels()).toEqual(['/', 'user', 'other', 'readme']);
  });

  it('lists the siblings of a file from the crumb of the file', async () => {
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(2);
    expect(asked()).toEqual(['/home/user']);
    expect(labels()).toEqual(['home', 'docs', 'a.md', 'b.md']);
  });

  it('starts with a loading row and replaces it with the listing', async () => {
    let answer: (value: unknown) => void = () => {};
    fetchMock.mockImplementation(
      (url: string) =>
        new Promise((resolve) => {
          answer = () => resolve(respond(url));
        }),
    );
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await userEvent.click(crumb(1));
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent('Loading…');
    expect(screen.getByTestId('bc-menu-status')).toHaveAttribute('data-disabled');
    answer(undefined);
    await screen.findByTestId('bc-menu-d:docs');
    expect(screen.queryByTestId('bc-menu-status')).toBeNull();
  });

  it('opens a file with the full path and closes', async () => {
    const onOpenFile = vi.fn();
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={onOpenFile} />);
    await open(2);
    await userEvent.click(await screen.findByTestId('bc-menu-f:b.md'));
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith('/home/user/b.md');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('walks into a folder and stays open, lists it, and goes back up', async () => {
    const onOpenFile = vi.fn();
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={onOpenFile} />);
    await open(1);
    await userEvent.click(await screen.findByTestId('bc-menu-d:docs'));
    await waitFor(() => expect(labels()).toEqual(['user', 'c.md']));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(asked()).toEqual(['/home/user', '/home/user/docs']);
    expect(onOpenFile).not.toHaveBeenCalled();

    // The up item is named for the folder it goes to.
    await userEvent.click(screen.getByTestId('bc-menu-up'));
    await waitFor(() => expect(labels()).toEqual(['home', 'docs', 'a.md', 'b.md']));
    expect(asked()).toEqual(['/home/user', '/home/user/docs', '/home/user']);

    await userEvent.click(screen.getByTestId('bc-menu-d:docs'));
    await userEvent.click(await screen.findByTestId('bc-menu-f:c.md'));
    expect(onOpenFile).toHaveBeenCalledWith('/home/user/docs/c.md');
  });

  it('reaches the root, which has no way further up', async () => {
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(0);
    await userEvent.click(await screen.findByTestId('bc-menu-up'));
    await waitFor(() => expect(labels()).toEqual(['home', 'boot.txt']));
    expect(screen.queryByTestId('bc-menu-up')).toBeNull();
  });

  it('works from the keyboard: Enter opens, arrows move, Enter walks in or picks, Escape closes', async () => {
    const onOpenFile = vi.fn();
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={onOpenFile} />);
    await userEvent.tab();
    expect(crumb(0)).toHaveFocus();
    await userEvent.keyboard('{Tab}');
    expect(crumb(1)).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await screen.findByTestId('bc-menu-d:docs');
    // A menu opened from the keyboard starts on its first item, the way up; one arrow reaches docs.
    // A folder keeps the menu open.
    expect(screen.getByTestId('bc-menu-up')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByTestId('bc-menu-d:docs')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await screen.findByTestId('bc-menu-f:c.md');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(screen.getByTestId('bc-menu-f:c.md')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onOpenFile).toHaveBeenCalledWith('/home/user/docs/c.md');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(crumb(1)).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    await screen.findByTestId('bc-menu-d:docs');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it('starts again from its own folder each time it opens', async () => {
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(1);
    await userEvent.click(await screen.findByTestId('bc-menu-d:docs'));
    await waitFor(() => expect(labels()).toEqual(['user', 'c.md']));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await open(1);
    await waitFor(() => expect(labels()).toEqual(['home', 'docs', 'a.md', 'b.md']));
    expect(asked().at(-1)).toBe('/home/user');
  });

  it('focuses the pane before it lists anything', async () => {
    const order: string[] = [];
    const onOpen = vi.fn(() => order.push('focus'));
    fetchMock.mockImplementation((url: string) => {
      order.push('fetch');
      return Promise.resolve(respond(url));
    });
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} onOpen={onOpen} />);
    await open(1);
    await screen.findByTestId('bc-menu-d:docs');
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(order.indexOf('focus')).toBeLessThan(order.indexOf('fetch'));
  });

  it('says so for an empty folder and for a failure, and offers no file in either', async () => {
    answers['/home/user'] = [dirE('empty')];
    answers['/home/user/empty'] = [];
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(1);
    await userEvent.click(await screen.findByTestId('bc-menu-d:empty'));
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent('Empty folder');

    answers['/home/user/empty'] = { status: 403, error: 'permission denied' };
    await userEvent.click(screen.getByTestId('bc-menu-up'));
    await userEvent.click(await screen.findByTestId('bc-menu-d:empty'));
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent('permission denied');
    expect(screen.queryByTestId('bc-menu-status')).toHaveAttribute('data-disabled');
    // The way back is still there.
    expect(screen.getByTestId('bc-menu-up')).toBeInTheDocument();
  });

  it('draws a status row for a failure with no message from the server', async () => {
    answers['/home'] = { status: 500 };
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(0);
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent('HTTP 500');
  });

  it('refuses a listing of another folder: the sibling "report" is not "report "', async () => {
    // A server that trims the name answers the folder "report " with the listing of "report".
    answers['/work'] = [dirE('report '), dirE('report')];
    answers['/work/report '] = { reported: '/work/report', entries: [fileE('secret.md')] };
    const onOpenFile = vi.fn();
    render(<Breadcrumbs path="/work/report /x.md" onOpenFile={onOpenFile} />);
    await open(1);
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent(
      'the server listed a different path: /work/report',
    );
    expect(asked()).toEqual(['/work/report ']);
    expect(screen.queryByTestId('bc-menu-f:secret.md')).toBeNull();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('refuses the same answer when it arrives for a folder walked into', async () => {
    answers['/home/user'] = [dirE('docs ')];
    answers['/home/user/docs '] = { reported: '/home/user/docs', entries: [fileE('c.md')] };
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(1);
    // Testing Library trims attribute values before it matches, so the trailing space is asked for by selector.
    await waitFor(() => expect(document.querySelector('[data-testid="bc-menu-d:docs "]')).not.toBeNull());
    await userEvent.click(document.querySelector('[data-testid="bc-menu-d:docs "]') as HTMLElement);
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent('different path');
    expect(screen.queryByTestId('bc-menu-f:c.md')).toBeNull();
  });

  it('asks for the canonical folder when the path has a dot segment', async () => {
    answers['/work'] = [fileE('notes.md')];
    render(<Breadcrumbs path="/work/./notes.md" onOpenFile={vi.fn()} />);
    expect(within(screen.getByTestId('breadcrumbs')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'work',
      'notes.md',
    ]);
    await open(1);
    expect(asked()).toEqual(['/work']);
    expect(await screen.findByTestId('bc-menu-f:notes.md')).toBeInTheDocument();
  });

  it('shows only the answer for the folder the user is in, never a slow earlier one', async () => {
    const slow: { resolve: (v: unknown) => void } = { resolve: () => {} };
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(1);
    await userEvent.click(await screen.findByTestId('bc-menu-d:docs'));
    await waitFor(() => expect(labels()).toEqual(['user', 'c.md']));

    // Walk into a folder whose answer is held back, go up before it lands, then let it land.
    answers['/home/user/docs'] = [dirE('deep'), fileE('c.md')];
    fetchMock.mockImplementation((url: string) =>
      url.includes('deep')
        ? new Promise((resolve) => {
            slow.resolve = resolve;
          })
        : Promise.resolve(respond(url)),
    );
    await userEvent.click(await screen.findByTestId('bc-menu-up'));
    await waitFor(() => expect(labels()).toEqual(['home', 'docs', 'a.md', 'b.md']));
    await userEvent.click(screen.getByTestId('bc-menu-d:docs'));
    await userEvent.click(await screen.findByTestId('bc-menu-d:deep'));
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent('Loading…');
    await userEvent.click(screen.getByTestId('bc-menu-up'));
    await waitFor(() => expect(labels()).toContain('c.md'));
    slow.resolve(respond('/files/list?dir=%2Fhome%2Fuser%2Fdocs%2Fdeep'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(labels()).toEqual(['user', 'deep', 'c.md']);
  });

  it('draws a very long folder as its first entries and one row for the rest', async () => {
    answers['/home/user'] = Array.from({ length: MAX_MENU_ENTRIES + 5 }, (_, i) => fileE(`f${i}.txt`));
    render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(1);
    expect(await screen.findByTestId('bc-menu-status')).toHaveTextContent('5 more not shown');
    // Up, the first MAX entries, the status row.
    expect(screen.getAllByRole('menuitem')).toHaveLength(MAX_MENU_ENTRIES + 2);
  });

  it('closes its menu when the file changes under it', async () => {
    const { rerender } = render(<Breadcrumbs path="/home/user/a.md" onOpenFile={vi.fn()} />);
    await open(1);
    rerender(<Breadcrumbs path="/home/user/docs/c.md" onOpenFile={vi.fn()} />);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });
});

describe('entry icons', () => {
  it('draws the Explorer icon of an entry once the index is there', async () => {
    answers = { '/home': [dirE('user'), fileE('a.md')] };
    const index = {
      fileExtensions: { md: 'markdown' },
      fileNames: {},
      folderNames: {},
      languageIds: {},
      file: 'file',
      folder: 'folder',
      folderExpanded: 'folder-open',
    };
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        url.startsWith('/file-icons/index.json')
          ? { ok: true, status: 200, json: async () => index }
          : respond(url),
      ),
    );
    render(<Breadcrumbs path="/home/a.md" onOpenFile={vi.fn()} />);
    await open(0);
    const file = await screen.findByTestId('bc-menu-f:a.md');
    await waitFor(() => expect(file.querySelector('img.bc-glyph')?.getAttribute('src')).toBe('/file-icons/markdown.svg'));
    expect(screen.getByTestId('bc-menu-d:user').querySelector('img.bc-glyph')?.getAttribute('src')).toBe(
      '/file-icons/folder.svg',
    );
  });
});
