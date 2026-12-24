import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CommandPalette, fuzzyMatch, type PaletteFiles, type PaletteItem } from './CommandPalette';

afterEach(cleanup);

describe('fuzzyMatch', () => {
  it('matches subsequences, empty query matches all', () => {
    expect(fuzzyMatch('nt', 'New tab')).toBe(true);
    expect(fuzzyMatch('set', 'Open settings')).toBe(true);
    expect(fuzzyMatch('xyz', 'New tab')).toBe(false);
    expect(fuzzyMatch('', 'anything')).toBe(true);
  });
});

describe('CommandPalette', () => {
  const mkItems = (run: () => void): PaletteItem[] => [
    { key: 'newTab', label: 'New tab', hint: 'Ctrl+Shift+T', run },
    { key: 'settings', label: 'Open settings', hint: 'Ctrl+,', run: () => {} },
  ];

  it('filters by query and runs the selected item on Enter', () => {
    const run = vi.fn();
    const onClose = vi.fn();
    render(<CommandPalette items={mkItems(run)} onClose={onClose} />);
    fireEvent.change(screen.getByTestId('palette-input'), { target: { value: 'new' } });
    expect(screen.queryByTestId('palette-item-settings')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'Enter' });
    expect(run).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('runs an item on click', () => {
    const run = vi.fn();
    render(<CommandPalette items={mkItems(run)} onClose={() => {}} />);
    fireEvent.pointerDown(screen.getByTestId('palette-item-newTab'));
    expect(run).toHaveBeenCalledOnce();
  });

  it('closes on Escape', () => {
    const onClose = vi.fn();
    render(<CommandPalette items={mkItems(() => {})} onClose={onClose} />);
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  describe('vim input mode', () => {
    it('vimMode off: typing filters normally and renders no vim badge', async () => {
      const user = userEvent.setup();
      render(<CommandPalette items={mkItems(() => {})} onClose={() => {}} />);
      expect(screen.queryByTestId('palette-vim-mode')).toBeNull();

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('new');

      expect(input).toHaveValue('new');
      expect(screen.getByTestId('palette-item-newTab')).toBeInTheDocument();
      expect(screen.queryByTestId('palette-item-settings')).toBeNull();
      expect(screen.queryByTestId('palette-vim-mode')).toBeNull();
    });

    it('vimMode on: badge starts INSERT and typing filters normally', async () => {
      const user = userEvent.setup();
      render(<CommandPalette items={mkItems(() => {})} onClose={() => {}} vimMode />);
      expect(screen.getByTestId('palette-vim-mode')).toHaveTextContent('INSERT');

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('new');

      expect(input).toHaveValue('new');
      expect(screen.queryByTestId('palette-item-settings')).toBeNull();
      expect(screen.getByTestId('palette-vim-mode')).toHaveTextContent('INSERT');
    });

    it('vimMode on: Escape enters NORMAL mode without closing the palette', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(<CommandPalette items={mkItems(() => {})} onClose={onClose} vimMode />);

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('{Escape}');

      expect(screen.getByTestId('palette-vim-mode')).toHaveTextContent('NORMAL');
      expect(onClose).not.toHaveBeenCalled();
    });

    it('vimMode on: a SECOND Escape (normal mode, nothing pending) closes the palette', async () => {
      // Without this, vim users have no keyboard way out of the palette at all.
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(<CommandPalette items={mkItems(() => {})} onClose={onClose} vimMode />);

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('{Escape}'); // insert → normal
      expect(onClose).not.toHaveBeenCalled();
      await user.keyboard('{Escape}'); // normal, nothing pending → close

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('vimMode on: Escape with a pending operator cancels it instead of closing', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(<CommandPalette items={mkItems(() => {})} onClose={onClose} vimMode />);

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('abc{Escape}'); // → normal
      await user.keyboard('d'); // pending operator
      await user.keyboard('{Escape}'); // cancels the operator, palette stays

      expect(onClose).not.toHaveBeenCalled();
      expect((input as HTMLInputElement).value).toBe('abc');
    });

    it('normal mode: an unmapped letter does not type into the query', async () => {
      const user = userEvent.setup();
      render(<CommandPalette items={mkItems(() => {})} onClose={() => {}} vimMode />);

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('new{Escape}');
      expect(input).toHaveValue('new');

      // 'z' is not a vim motion/command in this reducer, so normal mode must
      // swallow it rather than typing it into the query.
      await user.keyboard('z');

      expect(input).toHaveValue('new');
      expect(screen.getByTestId('palette-vim-mode')).toHaveTextContent('NORMAL');
    });

    it("normal mode: 'i' returns to INSERT and typing resumes", async () => {
      const user = userEvent.setup();
      render(<CommandPalette items={mkItems(() => {})} onClose={() => {}} vimMode />);

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('{Escape}');
      expect(screen.getByTestId('palette-vim-mode')).toHaveTextContent('NORMAL');

      await user.keyboard('i');
      expect(screen.getByTestId('palette-vim-mode')).toHaveTextContent('INSERT');

      await user.keyboard('ok');
      expect(input).toHaveValue('ok');
    });

    it("normal mode: 'dd' clears the query and resets the filter", async () => {
      const user = userEvent.setup();
      render(<CommandPalette items={mkItems(() => {})} onClose={() => {}} vimMode />);

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('new{Escape}');
      expect(screen.queryByTestId('palette-item-settings')).toBeNull();

      await user.keyboard('dd');

      expect(input).toHaveValue('');
      expect(screen.getByTestId('palette-item-newTab')).toBeInTheDocument();
      expect(screen.getByTestId('palette-item-settings')).toBeInTheDocument();
    });

    it('vimMode on, INSERT mode: arrow keys and Enter still navigate and select', async () => {
      const user = userEvent.setup();
      const run = vi.fn();
      const onClose = vi.fn();
      render(<CommandPalette items={mkItems(run)} onClose={onClose} vimMode />);

      const input = screen.getByTestId('palette-input');
      input.focus();
      await user.keyboard('{ArrowDown}{Enter}');

      // ArrowDown moved selection off "New tab" onto "Open settings", so
      // Enter must run the settings item (a no-op) rather than `run`.
      expect(run).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledOnce();
    });
  });
});

describe('files mode', () => {
  const FILES = [
    'README.md',
    'src/App.tsx',
    'src/keybindings/keybindings.test.ts',
    'src/keybindings/keybindings.ts',
  ];
  const listing = (over: Partial<{ files: string[]; truncated: boolean }> = {}): PaletteFiles => ({
    status: 'ready',
    root: '/work/app',
    files: FILES,
    truncated: false,
    ...over,
  });
  const open = (files: PaletteFiles) => {
    const onOpenFile = vi.fn();
    const onClose = vi.fn();
    render(<CommandPalette files={files} onOpenFile={onOpenFile} onClose={onClose} />);
    return { onOpenFile, onClose };
  };
  const type = (value: string) =>
    fireEvent.change(screen.getByTestId('palette-input'), { target: { value } });
  const row = (path: string) => screen.getByTestId(`palette-item-${path}`);

  it('lists the project’s files, each by name with its folder beside it', () => {
    open(listing());
    expect(screen.getByRole('dialog', { name: 'Go to file' })).toBeInTheDocument();
    expect(screen.getAllByTestId(/^palette-item-/)).toHaveLength(FILES.length);
    expect(row('src/App.tsx')).toHaveTextContent('App.tsx');
    expect(row('src/App.tsx').querySelector('.palette-hint')).toHaveTextContent('src');
    expect(row('src/App.tsx')).toHaveAttribute('title', 'src/App.tsx');
    // A file at the top of the project has no folder to name.
    expect(row('README.md').querySelector('.palette-hint')).toBeNull();
  });

  it('opens the absolute path of the best match on Enter, then closes', () => {
    const { onOpenFile, onClose } = open(listing());
    type('kbind');
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'Enter' });
    expect(onOpenFile.mock.calls).toEqual([['/work/app/src/keybindings/keybindings.ts']]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('opens the row the arrows chose, or the one that was clicked', () => {
    const { onOpenFile } = open(listing());
    type('kbind');
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'Enter' });
    expect(onOpenFile).toHaveBeenLastCalledWith('/work/app/src/keybindings/keybindings.test.ts');
    fireEvent.pointerDown(row('src/keybindings/keybindings.ts'));
    expect(onOpenFile).toHaveBeenLastCalledWith('/work/app/src/keybindings/keybindings.ts');
  });

  it('scrolls the row the arrows chose into view, and back to the first on a new query', () => {
    const seen: (string | undefined)[] = [];
    const scrolled = vi
      .spyOn(HTMLElement.prototype, 'scrollIntoView')
      .mockImplementation(function (this: HTMLElement) {
        seen.push(this.dataset['testid']);
      });
    open(listing());
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'ArrowDown' });
    expect(seen).toEqual(['palette-item-src/App.tsx']);
    type('s');
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe('palette-item-README.md');
    scrolled.mockRestore();
  });

  it('draws at most 50 rows of a large project', () => {
    open(listing({ files: Array.from({ length: 20_000 }, (_, i) => `src/file-${i}.ts`) }));
    expect(screen.getAllByTestId(/^palette-item-/)).toHaveLength(50);
    type('file-19999');
    expect(screen.getAllByTestId(/^palette-item-/)).toHaveLength(1);
  });

  it('says so when a limit cut the listing, and only then', () => {
    open(listing({ truncated: true }));
    expect(screen.getByTestId('palette-truncated')).toHaveTextContent(
      'The project has more files than palmux lists',
    );
    cleanup();
    open(listing());
    expect(screen.queryByTestId('palette-truncated')).toBeNull();
  });

  it('asks for a project when none is active, and Enter opens nothing', () => {
    const { onOpenFile, onClose } = open({ status: 'no-project' });
    expect(screen.getByTestId('palette-empty')).toHaveTextContent(
      'Add a project in Source Control to search its files',
    );
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'Enter' });
    expect(onOpenFile).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps what was typed while the listing loads', () => {
    const { rerender } = render(
      <CommandPalette files={{ status: 'loading' }} onOpenFile={vi.fn()} onClose={vi.fn()} />,
    );
    expect(screen.getByTestId('palette-empty')).toHaveTextContent('Listing files…');
    type('kbind');
    rerender(<CommandPalette files={listing()} onOpenFile={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('palette-input')).toHaveValue('kbind');
    expect(screen.getAllByTestId(/^palette-item-/)[0]).toBe(row('src/keybindings/keybindings.ts'));
  });

  it('shows why a listing failed', () => {
    open({ status: 'failed', error: 'git took too long' });
    expect(screen.getByTestId('palette-empty')).toHaveTextContent('git took too long');
  });

  it('says No matches for a query no path has', () => {
    open(listing());
    type('zzz');
    expect(screen.getByTestId('palette-empty')).toHaveTextContent('No matches');
  });
});
