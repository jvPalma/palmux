// PdfView against a faked pdf.js: what is asked of it, when, and what is released. pdf.js itself
// (its worker, its ranges, a real page) is checked in a browser; happy-dom has no canvas or layout.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfView } from './PdfView';

interface FakeTask {
  params: Record<string, unknown>;
  promise: Promise<unknown>;
  resolve: (doc: unknown) => void;
  reject: (error: unknown) => void;
  destroy: ReturnType<typeof vi.fn>;
  onPassword?: (submit: (password: string) => void, reason: number) => void;
}

const pdf = vi.hoisted(() => ({
  tasks: [] as FakeTask[],
  worker: {} as { workerSrc?: string },
  renders: [] as { canvas: HTMLCanvasElement; cancel: ReturnType<typeof vi.fn> }[],
  cleanups: 0,
}));

vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({
  default: '/assets/pdf.worker.test.mjs',
}));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: pdf.worker,
  PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
  getDocument: (params: Record<string, unknown>) => {
    let resolve!: (doc: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => {});
    const task: FakeTask = { params, promise, resolve, reject, destroy: vi.fn(async () => {}) };
    pdf.tasks.push(task);
    return task;
  },
}));

interface DocOptions {
  /** The page size at scale 1, in PDF units. */
  size?: [number, number];
  /** Pages whose render rejects. */
  failPages?: number[];
}

const fakeDoc = (numPages: number, { size = [600, 800], failPages = [] }: DocOptions = {}) => ({
  numPages,
  getPage: vi.fn(async (pageNumber: number) => ({
    getViewport: ({ scale }: { scale: number }) => ({
      width: size[0] * scale,
      height: size[1] * scale,
    }),
    render: ({ canvas }: { canvas: HTMLCanvasElement }) => {
      const cancel = vi.fn();
      pdf.renders.push({ canvas, cancel });
      const promise = failPages.includes(pageNumber)
        ? Promise.reject(new Error('bad page'))
        : Promise.resolve();
      return { promise, cancel };
    },
    cleanup: () => {
      pdf.cleanups += 1;
    },
  })),
});

// Observers: the test says which page is near and how wide the column is.
const observers: { callback: IntersectionObserverCallback; target: Element | null }[] = [];
class FakeIntersectionObserver {
  private entry: { callback: IntersectionObserverCallback; target: Element | null };
  constructor(callback: IntersectionObserverCallback) {
    this.entry = { callback, target: null };
    observers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.target = target;
  }
  disconnect() {
    this.entry.target = null;
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
}
let columnWidth = 600;
class FakeResizeObserver {
  constructor(private callback: ResizeObserverCallback) {}
  observe() {
    this.callback([{ contentRect: { width: columnWidth } } as ResizeObserverEntry], this as never);
  }
  disconnect() {}
  unobserve() {}
}
const setNear = (pageNumber: number, near: boolean) => {
  const box = screen.getByTestId(`pdf-page-${pageNumber}`);
  const o = observers.find((x) => x.target === box);
  act(() => o?.callback([{ isIntersecting: near } as IntersectionObserverEntry], o as never));
};

beforeEach(() => {
  pdf.tasks.length = 0;
  pdf.renders.length = 0;
  pdf.cleanups = 0;
  observers.length = 0;
  columnWidth = 600;
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});
afterEach(() => vi.unstubAllGlobals());

const open = async (
  numPages = 3,
  onError = vi.fn(),
  options: DocOptions & { onDownload?: () => void } = {},
) => {
  const view = render(
    <PdfView path="/docs/a b.pdf" onError={onError} onDownload={options.onDownload} />,
  );
  const task = pdf.tasks[0] as FakeTask;
  await act(async () => task.resolve(fakeDoc(numPages, options)));
  await screen.findByTestId('pdf-page-1');
  return { ...view, task, onError };
};

describe('opening a document', () => {
  it('hands pdf.js the file route and the same-origin runtime assets, and lists the pages', async () => {
    await open(3);
    const task = pdf.tasks[0] as FakeTask;
    const origin = window.location.origin;
    expect(task.params['url']).toBe(`${origin}/file-raw?path=%2Fdocs%2Fa%20b.pdf`);
    expect(task.params['cMapUrl']).toBe(`${origin}/pdfjs/cmaps/`);
    expect(task.params['cMapPacked']).toBe(true);
    expect(task.params['standardFontDataUrl']).toBe(`${origin}/pdfjs/standard_fonts/`);
    expect(task.params['wasmUrl']).toBe(`${origin}/pdfjs/wasm/`);
    // Without both, pdf.js reads the whole file in the background (78 MB measured).
    expect(task.params['disableAutoFetch']).toBe(true);
    expect(task.params['disableStream']).toBe(true);
    expect(pdf.worker.workerSrc).toBe('/assets/pdf.worker.test.mjs');
    expect(screen.getByTestId('pdf-count').textContent).toBe('3 pages');
    expect(screen.getAllByTestId(/^pdf-page-\d+$/)).toHaveLength(3);
  });

  it('shows a loading state until the document arrives', () => {
    render(<PdfView path="/docs/a.pdf" onError={() => {}} />);
    expect(screen.getByTestId('pdf-count').textContent).toBe('Loading…');
  });

  it('destroys the loading task on unmount and when the path changes', async () => {
    const { unmount, rerender, task } = await open(2);
    rerender(<PdfView path="/docs/other.pdf" onError={() => {}} />);
    expect(task.destroy).toHaveBeenCalledTimes(1);
    const second = pdf.tasks[1] as FakeTask;
    unmount();
    expect(second.destroy).toHaveBeenCalledTimes(1);
  });

  it('reopens the document from the reload button, closing the old one', async () => {
    const { task } = await open(2);
    fireEvent.click(screen.getByTestId('pdf-reload'));
    expect(task.destroy).toHaveBeenCalledTimes(1);
    expect(pdf.tasks).toHaveLength(2);
  });

  it('opens the document again when the file changed on disk, and not for the same version', async () => {
    const { rerender, task } = await open(2);
    rerender(<PdfView path="/docs/a b.pdf" onError={() => {}} version={null} />);
    expect(pdf.tasks).toHaveLength(1);
    rerender(<PdfView path="/docs/a b.pdf" onError={() => {}} version={'"v2"'} />);
    expect(task.destroy).toHaveBeenCalledTimes(1);
    expect(pdf.tasks).toHaveLength(2);
    // The version is in the url the new task reads from.
    expect((pdf.tasks[1] as FakeTask).params['url']).toBe(`${task.params['url']}&v=%22v2%22`);
    rerender(<PdfView path="/docs/a b.pdf" onError={() => {}} version={'"v2"'} />);
    expect(pdf.tasks).toHaveLength(2);
  });
});

describe('a document that cannot be shown', () => {
  it('maps a 404 to not-found and anything else to failed', async () => {
    const onError = vi.fn();
    render(<PdfView path="/docs/gone.pdf" onError={onError} />);
    await act(async () =>
      (pdf.tasks[0] as FakeTask).reject(Object.assign(new Error('x'), { status: 404 })),
    );
    expect(onError).toHaveBeenLastCalledWith('not-found');
    render(<PdfView path="/docs/bad.pdf" onError={onError} />);
    await act(async () =>
      (pdf.tasks[1] as FakeTask).reject(Object.assign(new Error('x'), { status: 500 })),
    );
    expect(onError).toHaveBeenLastCalledWith('failed');
    render(<PdfView path="/docs/junk.pdf" onError={onError} />);
    await act(async () => (pdf.tasks[2] as FakeTask).reject(new Error('Invalid PDF structure')));
    expect(onError).toHaveBeenLastCalledWith('failed');
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it('reports nothing for a task that was destroyed first', async () => {
    const onError = vi.fn();
    const { unmount } = render(<PdfView path="/docs/a.pdf" onError={onError} />);
    const task = pdf.tasks[0] as FakeTask;
    unmount();
    await act(async () => task.reject(new Error('Worker was destroyed')));
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('a password-protected document', () => {
  const ask = async (reason: number) => {
    const onError = vi.fn();
    const view = render(<PdfView path="/docs/locked.pdf" onError={onError} />);
    const task = pdf.tasks[0] as FakeTask;
    const submit = vi.fn();
    act(() => task.onPassword?.(submit, reason));
    return { ...view, task, submit, onError };
  };

  it('asks, sends the password to pdf.js, and opens once it is accepted', async () => {
    const { task, submit } = await ask(1);
    expect(screen.getByTestId('pdf-password')).toBeTruthy();
    expect(screen.getByText('This PDF is password protected')).toBeTruthy();
    fireEvent.change(screen.getByTestId('pdf-password-input'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByTestId('pdf-password-submit'));
    expect(submit).toHaveBeenCalledWith('secret');
    await act(async () => task.resolve(fakeDoc(1)));
    expect(screen.queryByTestId('pdf-password')).toBeNull();
    expect(await screen.findByTestId('pdf-page-1')).toBeTruthy();
  });

  it('says so and allows another try after a wrong password', async () => {
    const { task } = await ask(1);
    const retry = vi.fn();
    fireEvent.change(screen.getByTestId('pdf-password-input'), { target: { value: 'nope' } });
    act(() => task.onPassword?.(retry, 2));
    expect(screen.getByText('Incorrect password')).toBeTruthy();
    expect((screen.getByTestId('pdf-password-input') as HTMLInputElement).value).toBe('');
    fireEvent.change(screen.getByTestId('pdf-password-input'), { target: { value: 'again' } });
    fireEvent.submit(screen.getByTestId('pdf-password'));
    expect(retry).toHaveBeenCalledWith('again');
  });

  it('sends nothing for an empty password', async () => {
    const { submit } = await ask(1);
    fireEvent.submit(screen.getByTestId('pdf-password'));
    expect(submit).not.toHaveBeenCalled();
  });

  // Two PDF tabs can both ask at once (two panes, or a hidden tab behind the shown one): a fixed id
  // would label one field with the other's prompt. And neither takes the keyboard on its own: the
  // file may have been opened from the Explorer or the CLI, where focus stays where it was.
  it("labels each prompt's own field and takes no focus", async () => {
    const one = vi.fn();
    render(<PdfView path="/docs/one.pdf" onError={one} />);
    render(<PdfView path="/docs/two.pdf" onError={one} />);
    act(() => {
      (pdf.tasks[0] as FakeTask).onPassword?.(vi.fn(), 1);
      (pdf.tasks[1] as FakeTask).onPassword?.(vi.fn(), 1);
    });
    const inputs = screen.getAllByTestId('pdf-password-input');
    expect(inputs).toHaveLength(2);
    const ids = inputs.map((input) => input.id);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
    for (const input of inputs) {
      const label = input.closest('form')?.querySelector('label');
      expect(label?.getAttribute('for')).toBe(input.id);
      expect(document.activeElement).not.toBe(input);
    }
  });

  it('cancels the task and reports it when the prompt is dismissed', async () => {
    const { task, onError } = await ask(1);
    fireEvent.click(screen.getByTestId('pdf-password-cancel'));
    expect(task.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('password');
    expect(screen.queryByTestId('pdf-password')).toBeNull();
    // The rejection that follows the destroy is not a second report.
    await act(async () => task.reject(new Error('destroyed')));
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('drawing pages', () => {
  it('draws only the pages near the viewport, fitted to the column at a capped pixel ratio', async () => {
    vi.stubGlobal('devicePixelRatio', 3);
    columnWidth = 600;
    await open(5);
    expect(pdf.renders).toHaveLength(0);
    setNear(2, true);
    await waitFor(() => expect(pdf.renders).toHaveLength(1));
    const canvas = (pdf.renders[0] as { canvas: HTMLCanvasElement }).canvas;
    // 600 css px wide at a page 600 wide is scale 1, and the pixel ratio is capped at 2.
    expect(canvas.width).toBe(1200);
    expect(canvas.height).toBe(1600);
  });

  it('releases a page that scrolls away: its render is cancelled and its canvas emptied', async () => {
    await open(3);
    setNear(1, true);
    await waitFor(() => expect(pdf.renders).toHaveLength(1));
    const { canvas, cancel } = pdf.renders[0] as {
      canvas: HTMLCanvasElement;
      cancel: ReturnType<typeof vi.fn>;
    };
    expect(canvas.width).toBeGreaterThan(0);
    setNear(1, false);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(pdf.cleanups).toBeGreaterThan(0);
  });

  // A tall page fitted to a wide pane at 2x asked for a 1200 x 40000 canvas, past what a browser
  // will back (it blanks or refuses it). The backing store is held to pdf.js's own viewer limits,
  // and the page keeps its proportions, so the CSS box still fits the column.
  it("holds a tall page's canvas to the backing-store limits, keeping its proportions", async () => {
    vi.stubGlobal('devicePixelRatio', 2);
    columnWidth = 600;
    await open(1, vi.fn(), { size: [600, 20000] });
    setNear(1, true);
    await waitFor(() => expect(pdf.renders).toHaveLength(1));
    const canvas = (pdf.renders[0] as { canvas: HTMLCanvasElement }).canvas;
    expect(canvas.height).toBeLessThanOrEqual(32767);
    expect(canvas.width).toBeLessThanOrEqual(32767);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(2 ** 25);
    expect(canvas.height).toBeGreaterThan(30000);
    expect(canvas.width / canvas.height).toBeCloseTo(600 / 20000, 3);
    expect(screen.getByTestId('pdf-page-1').style.aspectRatio).toBe(`1 / ${20000 / 600}`);
  });

  // A phone's browser backs far less canvas than a desktop's: pdf.js's own viewer drops its limit to
  // 5 MP on Android and iOS for this reason. Fitted to a 390px column at 2x, this page wanted about
  // 20 MP, under the desktop limit, and a phone drew it blank or killed the tab.
  it("holds a tall page to a phone's smaller canvas limit, keeping its proportions", async () => {
    const ua = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (Linux; Android 15; SM-S931B) AppleWebKit/537.36 Chrome/142.0 Mobile',
      );
    try {
      vi.stubGlobal('devicePixelRatio', 2);
      columnWidth = 390;
      await open(1, vi.fn(), { size: [600, 20000] });
      setNear(1, true);
      await waitFor(() => expect(pdf.renders).toHaveLength(1));
      const canvas = (pdf.renders[0] as { canvas: HTMLCanvasElement }).canvas;
      expect(canvas.width * canvas.height).toBeLessThanOrEqual(5_242_880);
      expect(canvas.width * canvas.height).toBeGreaterThan(5_000_000);
      expect(canvas.width / canvas.height).toBeCloseTo(600 / 20000, 2);
    } finally {
      ua.mockRestore();
    }
  });

  it('keeps the desktop limit for the same page and column on a desktop browser', async () => {
    vi.stubGlobal('devicePixelRatio', 2);
    columnWidth = 390;
    await open(1, vi.fn(), { size: [600, 20000] });
    setNear(1, true);
    await waitFor(() => expect(pdf.renders).toHaveLength(1));
    const canvas = (pdf.renders[0] as { canvas: HTMLCanvasElement }).canvas;
    // 390 css px at 2x is 780 x 26000: under 2^25, so nothing is cut.
    expect(canvas.width).toBe(780);
    expect(canvas.height).toBe(26000);
  });

  it('offers a Download beside a page it could not draw', async () => {
    const onDownload = vi.fn();
    const { onError } = await open(3, vi.fn(), { failPages: [2], onDownload });
    setNear(2, true);
    const page = screen.getByTestId('pdf-page-2');
    await waitFor(() => expect(page.textContent).toContain('Could not draw this page'));
    fireEvent.click(screen.getByTestId('pdf-page-download-2'));
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a document none of whose pages can be drawn, once', async () => {
    const { onError } = await open(2, vi.fn(), { failPages: [1, 2] });
    setNear(1, true);
    await waitFor(() =>
      expect(screen.getByTestId('pdf-page-1').textContent).toContain('Could not draw this page'),
    );
    // One page of two is not the document: the other may still draw.
    expect(onError).not.toHaveBeenCalled();
    setNear(2, true);
    await waitFor(() => expect(onError).toHaveBeenCalledWith('failed'));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('draws nothing while the pane is hidden and has no width', async () => {
    columnWidth = 0;
    await open(2);
    setNear(1, true);
    await act(async () => {});
    expect(pdf.renders).toHaveLength(0);
  });
});
