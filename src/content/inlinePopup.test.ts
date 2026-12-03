type InlinePopupModule = typeof import('./inlinePopup');

let popup: InlinePopupModule | undefined;
let shadow: ShadowRoot;

async function freshModule(): Promise<InlinePopupModule> {
  vi.resetModules();
  vi.stubGlobal('chrome', { storage: { local: { get: vi.fn().mockResolvedValue({}) } } });
  popup = await import('./inlinePopup');
  return popup;
}

function getHost(): HTMLElement {
  return document.querySelector('[data-quickkee-popup]') as HTMLElement;
}

function field(): HTMLElement {
  return document.getElementById('f')!;
}

const entries = [
  { id: '1', title: 'First', username: 'user1' },
  { id: '2', title: 'Second', username: 'user2' },
];

beforeEach(() => {
  // Leave setImmediate real: jsdom queues a task through it whenever a <style> is
  // inserted into the shadow root, which would inflate vi.getTimerCount().
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  document.body.innerHTML = '<input id="f">';
  const attachShadow = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    shadow = attachShadow.call(this, init);
    return shadow;
  });
});

afterEach(() => {
  popup?.hidePopup();
  popup = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('entry data is rendered as text inside a private closed shadow root', async () => {
  const { showPopup } = await freshModule();
  showPopup(field(), [{ id: '1', title: '<img src=x onerror=x>', username: '"><script>' }], vi.fn());

  expect(getHost()).not.toBeNull();
  expect(shadow.querySelector('.t')!.textContent).toBe('<img src=x onerror=x>');
  expect(shadow.querySelector('.u')!.textContent).toBe('"><script>');
  expect(shadow.querySelector('img')).toBeNull();
  expect(shadow.querySelector('script')).toBeNull();
  expect(getHost().shadowRoot).toBeNull();
  expect(Element.prototype.attachShadow).toHaveBeenCalledWith({ mode: 'closed' });
});

test('synthetic mousedown on a row cannot select an entry', async () => {
  const { showPopup } = await freshModule();
  const onSelect = vi.fn();
  showPopup(field(), entries, onSelect);
  const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
  shadow.querySelectorAll('.e')[1].dispatchEvent(event);

  expect(onSelect).not.toHaveBeenCalled();
  expect(event.defaultPrevented).toBe(false);
  expect(getHost().style.display).not.toBe('none');
});

test.each(['ArrowDown', 'ArrowUp', 'Enter', 'Escape'])('synthetic %s cannot change or select the picker', async key => {
  const { showPopup } = await freshModule();
  const onSelect = vi.fn();
  showPopup(field(), entries, onSelect);
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  field().dispatchEvent(event);

  expect(onSelect).not.toHaveBeenCalled();
  expect(shadow.querySelector('.e.active .t')!.textContent).toBe('First');
  expect(getHost().style.display).not.toBe('none');
  expect(event.defaultPrevented).toBe(false);
});

test('hidden and stale rows cannot call either the previous or current callback', async () => {
  const { showPopup, hidePopup } = await freshModule();
  const previous = vi.fn();
  const current = vi.fn();
  showPopup(field(), entries, previous);
  const staleRow = shadow.querySelector('.e')!;
  hidePopup();
  staleRow.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(previous).not.toHaveBeenCalled();
  expect(shadow.childElementCount).toBe(0);

  showPopup(field(), [entries[1]], current);
  staleRow.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  expect(previous).not.toHaveBeenCalled();
  expect(current).not.toHaveBeenCalled();
  expect(shadow.querySelector('.t')!.textContent).toBe('Second');
});

test('repeated show/hide binds one listener and releases it on each dismissal', async () => {
  const { showPopup, hidePopup } = await freshModule();
  const add = vi.spyOn(document, 'addEventListener');
  const remove = vi.spyOn(document, 'removeEventListener');

  for (let cycle = 0; cycle < 3; cycle++) {
    showPopup(field(), entries, vi.fn());
    showPopup(field(), entries, vi.fn());
    const bound = add.mock.calls.filter(([name]) => name === 'keydown');
    expect(bound).toHaveLength(cycle + 1);
    hidePopup();
    hidePopup();
    expect(remove.mock.calls.filter(([name]) => name === 'keydown')).toHaveLength(cycle + 1);
    expect(remove).toHaveBeenLastCalledWith('keydown', bound[cycle][1], true);
    expect(getHost().style.display).toBe('none');
    expect(shadow.childElementCount).toBe(0);
  }
  expect(Element.prototype.attachShadow).toHaveBeenCalledTimes(1);
});

test('TOTP progress updates privately and stops on dismissal', async () => {
  const { showPopup, hidePopup } = await freshModule();
  vi.setSystemTime(10_000);
  showPopup(field(), [{ ...entries[0], hasTotp: true, totpPeriod: 30 }], vi.fn());
  const bar = shadow.querySelector('[role="progressbar"]')!;
  expect(bar.getAttribute('aria-label')).toBe('TOTP time remaining');
  expect(bar.getAttribute('aria-valuenow')).toBe('20');
  const width = (bar.firstElementChild as HTMLElement).style.width;
  vi.advanceTimersByTime(1_000);
  expect(bar.getAttribute('aria-valuenow')).toBe('19');
  expect((bar.firstElementChild as HTMLElement).style.width).not.toBe(width);
  expect(vi.getTimerCount()).toBe(1);

  hidePopup();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(1_000);
  expect(bar.getAttribute('aria-valuenow')).toBe('19');
  expect(shadow.childElementCount).toBe(0);
});

test('replacing TOTP entries stops the previous progress timer', async () => {
  const { showPopup, hidePopup } = await freshModule();
  const totpEntries = [{ ...entries[0], hasTotp: true, totpPeriod: 30 }];
  showPopup(field(), totpEntries, vi.fn());
  showPopup(field(), totpEntries, vi.fn());
  expect(vi.getTimerCount()).toBe(1);
  showPopup(field(), entries, vi.fn());
  expect(vi.getTimerCount()).toBe(0);
  expect(shadow.querySelector('[role="progressbar"]')).toBeNull();
  hidePopup();
  expect(vi.getTimerCount()).toBe(0);
});

describe('picker placement', () => {
  const originalInnerHeight = window.innerHeight;

  function layout(fieldTop: number, viewportHeight: number, pickerHeight: number): void {
    const rect = { left: 10, top: fieldTop, width: 100, height: 20, right: 110, bottom: fieldTop + 20, x: 10, y: fieldTop, toJSON() {} } as DOMRect;
    vi.spyOn(field(), 'getBoundingClientRect').mockReturnValue(rect);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(pickerHeight);
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: viewportHeight });
  }

  afterEach(() => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
  });

  // Root cause of the iframe regression: a field near the bottom of a small frame put the
  // whole picker below the viewport, so isPresentedToUser (correctly) refused every selection.
  test('opens above a field near the bottom of a small viewport so its rows stay visible', async () => {
    const { showPopup } = await freshModule();
    layout(120, 150, 74);
    showPopup(field(), entries, vi.fn());
    expect(getHost().style.top).toBe('44px');
  });

  test('stays below the field when the picker fits there', async () => {
    const { showPopup } = await freshModule();
    layout(20, 768, 74);
    showPopup(field(), entries, vi.fn());
    expect(getHost().style.top).toBe('42px');
  });
});

describe('isPresentedToUser', () => {
  type VisibilityHost = HTMLElement & { checkVisibility?: () => boolean };
  let host: HTMLElement;
  let row: HTMLElement;
  let topmost: Element;

  function stubRect(rect: Partial<DOMRect>): void {
    const full = { left: 10, top: 10, width: 100, height: 20, right: 110, bottom: 30, x: 10, y: 10, toJSON() {}, ...rect } as DOMRect;
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(full);
  }

  beforeEach(() => {
    host = document.createElement('div');
    row = document.createElement('div');
    host.appendChild(row);
    document.body.appendChild(host);
    topmost = host;
    stubRect({});
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => topmost) });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'elementFromPoint');
    document.body.style.opacity = '';
  });

  test('true when attached, opaque and topmost at the row center', async () => {
    const { isPresentedToUser } = await freshModule();
    expect(isPresentedToUser(host, row)).toBe(true);
    expect(document.elementFromPoint).toHaveBeenCalledWith(60, 20);
  });

  test('false when the host is detached', async () => {
    const { isPresentedToUser } = await freshModule();
    host.remove();
    expect(isPresentedToUser(host, row)).toBe(false);
  });

  test.each(['0', '0.5'])('false when an ancestor has opacity %s', async opacity => {
    const { isPresentedToUser } = await freshModule();
    document.body.style.opacity = opacity;
    expect(isPresentedToUser(host, row)).toBe(false);
  });

  test('false when the host is visibility:hidden', async () => {
    const { isPresentedToUser } = await freshModule();
    host.style.visibility = 'hidden';
    expect(isPresentedToUser(host, row)).toBe(false);
  });

  test('false when a decoy overlay is topmost at the row center', async () => {
    const { isPresentedToUser } = await freshModule();
    topmost = document.createElement('div');
    document.body.appendChild(topmost);
    expect(isPresentedToUser(host, row)).toBe(false);
  });

  test('false when the row has no size', async () => {
    const { isPresentedToUser } = await freshModule();
    stubRect({ width: 0, height: 0, right: 10, bottom: 10 });
    expect(isPresentedToUser(host, row)).toBe(false);
  });

  test('false when the row center is outside the viewport', async () => {
    const { isPresentedToUser } = await freshModule();
    stubRect({ top: -50, y: -50, bottom: -30 });
    expect(isPresentedToUser(host, row)).toBe(false);
  });

  test('true when a row is partly clipped but a visible slice is topmost (hit-tested at the slice center)', async () => {
    const { isPresentedToUser } = await freshModule();
    // innerHeight is 768: rows 760..780 leave an 8px visible slice (760..768).
    stubRect({ top: 760, y: 760, bottom: 780 });
    expect(isPresentedToUser(host, row)).toBe(true);
    expect(document.elementFromPoint).toHaveBeenCalledWith(60, 764);
  });

  test('false when the row is entirely outside the viewport', async () => {
    const { isPresentedToUser } = await freshModule();
    stubRect({ top: 800, y: 800, bottom: 820 });
    expect(isPresentedToUser(host, row)).toBe(false);
    expect(document.elementFromPoint).not.toHaveBeenCalled();
  });

  test('false when less than 4px of the row is visible', async () => {
    const { isPresentedToUser } = await freshModule();
    stubRect({ top: 765, y: 765, bottom: 785 });
    expect(isPresentedToUser(host, row)).toBe(false);
    expect(document.elementFromPoint).not.toHaveBeenCalled();
  });

  test('false when checkVisibility reports the host as not visible', async () => {
    const { isPresentedToUser } = await freshModule();
    (host as VisibilityHost).checkVisibility = vi.fn(() => false);
    expect(isPresentedToUser(host, row)).toBe(false);
  });
});

test('reads settings only when a picker is first shown, once per frame', async () => {
  const { showPopup, hidePopup } = await freshModule();
  const get = vi.mocked(chrome.storage.local.get);
  expect(get).not.toHaveBeenCalled();
  showPopup(field(), entries, vi.fn());
  hidePopup();
  showPopup(field(), entries, vi.fn());
  expect(get).toHaveBeenCalledOnce();
});
