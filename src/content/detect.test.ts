import {
  findLoginFields, fillFields, isLoginField, findCardFields, isCardField, hasCardFields, fillCardFields,
  findOtpFields, fillOtpFields, isOtpField, isCardCandidate, isVisiblyRendered,
} from './detect';
test('finds email-only field when no password present (single-step flow)', () => {
  document.body.innerHTML = `<form><input type="email" id="u" autocomplete="email"></form>`;
  const f = findLoginFields(document);
  expect(f.username?.id).toBe('u');
  expect(f.password).toBeNull();
});
test('finds password input and preceding text/email field', () => {
  document.body.innerHTML = `<form>
    <input type="email" id="u"><input type="password" id="p"></form>`;
  const f = findLoginFields(document);
  expect(f.password?.id).toBe('p'); expect(f.username?.id).toBe('u');
});
test('fillFields sets values and fires input events', () => {
  document.body.innerHTML = `<input type="text" id="u"><input type="password" id="p">`;
  const f = { username: document.getElementById('u') as HTMLInputElement,
              password: document.getElementById('p') as HTMLInputElement };
  let inputFired = false; f.username.addEventListener('input', () => { inputFired = true; });
  let changeFired = false; f.password.addEventListener('change', () => { changeFired = true; });
  let bubbleInput = false; document.body.addEventListener('input', () => { bubbleInput = true; });
  fillFields(f, 'octocat', 's3cr3t');
  expect(f.username.value).toBe('octocat'); expect(f.password.value).toBe('s3cr3t');
  expect(inputFired).toBe(true);
  expect(changeFired).toBe(true);
  expect(bubbleInput).toBe(true);
});
test('isLoginField true for username or password field, false otherwise', () => {
  document.body.innerHTML = `<input type="email" id="u"><input type="password" id="p"><input type="text" id="other">`;
  const fields = findLoginFields(document);
  const u = document.getElementById('u') as HTMLInputElement;
  const p = document.getElementById('p') as HTMLInputElement;
  const other = document.getElementById('other') as HTMLInputElement;
  expect(isLoginField(u, fields)).toBe(true);
  expect(isLoginField(p, fields)).toBe(true);
  expect(isLoginField(other, fields)).toBe(false);
});

test('findCardFields locates fields by autocomplete token, ignores unrelated inputs', () => {
  document.body.innerHTML = `<form>
    <input id="n" autocomplete="cc-number">
    <input id="nm" autocomplete="cc-name">
    <input id="cvv" autocomplete="cc-csc">
    <input id="other" name="promo">
  </form>`;
  const f = findCardFields(document);
  expect(f.number?.id).toBe('n');
  expect(f.name?.id).toBe('nm');
  expect(f.cvv?.id).toBe('cvv');
  expect(f.exp).toBeNull();
  expect(f.expMonth).toBeNull();
  expect(f.expYear).toBeNull();
});

test('findCardFields locates split expiry-month/year fields', () => {
  document.body.innerHTML = `<input id="m" autocomplete="cc-exp-month"><input id="y" autocomplete="cc-exp-year">`;
  const f = findCardFields(document);
  expect(f.expMonth?.id).toBe('m');
  expect(f.expYear?.id).toBe('y');
  expect(f.exp).toBeNull();
});

test('findCardFields locates <select>-based expiry-month/year fields (e.g. fill.dev)', () => {
  document.body.innerHTML = `
    <select id="m" autocomplete="cc-exp-month"><option value="1">01</option></select>
    <select id="y" autocomplete="cc-exp-year"><option value="2027">2027</option></select>`;
  const f = findCardFields(document);
  expect(f.expMonth?.id).toBe('m');
  expect(f.expYear?.id).toBe('y');
  expect(f.expMonth).toBeInstanceOf(HTMLSelectElement);
  expect(f.expYear).toBeInstanceOf(HTMLSelectElement);
});

test('findCardFields skips a hidden cc-number and picks the first visible one', () => {
  document.body.innerHTML = `
    <input id="hidden-n" autocomplete="cc-number" style="display:none">
    <input id="n" autocomplete="cc-number">`;
  expect(findCardFields(document).number?.id).toBe('n');
});

test('findCardFields ignores a cc-csc field inside a hidden ancestor', () => {
  document.body.innerHTML = `<input id="n" autocomplete="cc-number"><div hidden><input id="cvv" autocomplete="cc-csc"></div>`;
  const f = findCardFields(document);
  expect(f.number?.id).toBe('n');
  expect(f.cvv).toBeNull();
});

test('fillCardFields leaves a field hidden after detection untouched and fills the visible ones', () => {
  document.body.innerHTML = `<input id="n" autocomplete="cc-number"><input id="cvv" autocomplete="cc-csc">`;
  const f = findCardFields(document);
  const cvv = document.getElementById('cvv') as HTMLInputElement;
  cvv.style.visibility = 'hidden';
  fillCardFields(f, { number: '4111111111111111', name: '', cvv: '123', expires: null });
  expect((document.getElementById('n') as HTMLInputElement).value).toBe('4111111111111111');
  expect(cvv.value).toBe('');
});

test('hasCardFields false when no card autocomplete fields present', () => {
  document.body.innerHTML = `<input type="text" id="x">`;
  expect(hasCardFields(findCardFields(document))).toBe(false);
});

test('isCardField true only for detected card fields', () => {
  document.body.innerHTML = `<input id="n" autocomplete="cc-number"><input id="other">`;
  const fields = findCardFields(document);
  const n = document.getElementById('n') as HTMLInputElement;
  const other = document.getElementById('other') as HTMLInputElement;
  expect(isCardField(n, fields)).toBe(true);
  expect(isCardField(other, fields)).toBe(false);
});

test('fillCardFields sets number, name, cvv and combined MM/YY expiry', () => {
  document.body.innerHTML = `<input id="n" autocomplete="cc-number"><input id="nm" autocomplete="cc-name">
    <input id="cvv" autocomplete="cc-csc"><input id="exp" autocomplete="cc-exp">`;
  const f = findCardFields(document);
  const expires = new Date(2029, 4, 1).getTime(); // May 2029
  fillCardFields(f, { number: '4111111111111111', name: 'Jane Doe', cvv: '123', expires });
  expect(f.number?.value).toBe('4111111111111111');
  expect(f.name?.value).toBe('Jane Doe');
  expect(f.cvv?.value).toBe('123');
  expect(f.exp?.value).toBe('05/29');
});

test('fillCardFields uses the UTC month and year of a canonical card expiry', () => {
  document.body.innerHTML = `<input autocomplete="cc-exp"><input autocomplete="cc-exp-month"><input autocomplete="cc-exp-year">`;
  const f = findCardFields(document);
  fillCardFields(f, { number: '', name: '', cvv: '', expires: Date.parse('2027-12-31T23:59:59Z') });
  expect(f.exp?.value).toBe('12/27');
  expect(f.expMonth?.value).toBe('12');
  expect(f.expYear?.value).toBe('2027');
});

test('fillCardFields splits expiry into 2-digit year field when maxlength=2', () => {
  document.body.innerHTML = `<input id="m" autocomplete="cc-exp-month"><input id="y" autocomplete="cc-exp-year" maxlength="2">`;
  const f = findCardFields(document);
  const expires = new Date(2029, 4, 1).getTime();
  fillCardFields(f, { number: '', name: '', cvv: '', expires });
  expect(f.expMonth?.value).toBe('05');
  expect(f.expYear?.value).toBe('29');
});

test('fillCardFields splits expiry into 4-digit year field when no 2-digit maxlength', () => {
  document.body.innerHTML = `<input id="m" autocomplete="cc-exp-month"><input id="y" autocomplete="cc-exp-year">`;
  const f = findCardFields(document);
  const expires = new Date(2029, 4, 1).getTime();
  fillCardFields(f, { number: '', name: '', cvv: '', expires });
  expect(f.expYear?.value).toBe('2029');
});

test('fillCardFields no-ops on absent fields and null expires', () => {
  document.body.innerHTML = `<input id="n" autocomplete="cc-number">`;
  const f = findCardFields(document);
  expect(() => fillCardFields(f, { number: '4111', name: 'X', cvv: '1', expires: null })).not.toThrow();
  expect(f.number?.value).toBe('4111');
});

test('fillCardFields selects matching <option> in unpadded-value expiry <select>s (fill.dev shape)', () => {
  document.body.innerHTML = `
    <select id="m" autocomplete="cc-exp-month">
      <option value="1">01</option><option value="5">05</option><option value="12">12</option>
    </select>
    <select id="y" autocomplete="cc-exp-year">
      <option value="2026">2026</option><option value="2027">2027</option>
    </select>`;
  const f = findCardFields(document);
  const expires = new Date(2027, 4, 1).getTime(); // May 2027
  fillCardFields(f, { number: '', name: '', cvv: '', expires });
  expect((f.expMonth as HTMLSelectElement).value).toBe('5');
  expect((f.expYear as HTMLSelectElement).value).toBe('2027');
});

test('fillCardFields leaves expiry <select> at its original value when no option matches', () => {
  document.body.innerHTML = `
    <select id="y" autocomplete="cc-exp-year">
      <option value="2026">2026</option><option value="2027">2027</option>
    </select>`;
  const f = findCardFields(document);
  const before = (f.expYear as HTMLSelectElement).value;
  const expires = new Date(2030, 0, 1).getTime(); // out of the select's range
  fillCardFields(f, { number: '', name: '', cvv: '', expires });
  expect((f.expYear as HTMLSelectElement).value).toBe(before);
});

test('findOtpFields prefers the standard one-time-code autocomplete token', () => {
  document.body.innerHTML = `<input id="otp" autocomplete="one-time-code"><input id="other" name="product_code">`;
  const fields = findOtpFields(document);
  expect(fields.inputs.map(input => input.id)).toEqual(['otp']);
  expect(isOtpField(document.getElementById('otp')!, fields)).toBe(true);
});

test('findOtpFields accepts strong conservative TOTP signals', () => {
  document.body.innerHTML = `<label for="token">Authenticator verification code</label><input id="token" inputmode="numeric" maxlength="6">`;
  expect(findOtpFields(document).inputs.map(input => input.id)).toEqual(['token']);
});

test.each(['postal_code', 'coupon_code', 'product_code', 'language_code', 'referral_code'])(
  'findOtpFields excludes unrelated %s fields', name => {
    document.body.innerHTML = `<input id="candidate" name="${name}" maxlength="6">`;
    expect(findOtpFields(document).inputs).toEqual([]);
  },
);

test('findOtpFields and fillOtpFields support a labelled segmented code group', () => {
  document.body.innerHTML = `<fieldset><legend>Enter authenticator code</legend>${
    Array.from({ length: 6 }, (_, i) => `<input id="d${i}" maxlength="1" inputmode="numeric">`).join('')
  }</fieldset>`;
  const fields = findOtpFields(document, document.getElementById('d2') as HTMLInputElement);
  expect(fields.inputs).toHaveLength(6);
  expect(fillOtpFields(fields, '123456')).toBe(true);
  expect(fields.inputs.map(input => input.value).join('')).toBe('123456');
});

test('fillOtpFields sets a single field and dispatches input/change events', () => {
  document.body.innerHTML = `<input id="otp" autocomplete="one-time-code">`;
  const fields = findOtpFields(document);
  const input = fields.inputs[0];
  const onInput = vi.fn(); const onChange = vi.fn();
  input.addEventListener('input', onInput); input.addEventListener('change', onChange);
  expect(fillOtpFields(fields, '654321')).toBe(true);
  expect(input.value).toBe('654321');
  expect(onInput).toHaveBeenCalledOnce(); expect(onChange).toHaveBeenCalledOnce();
});

describe('login form scope', () => {
  const input = (id: string) => document.getElementById(id) as HTMLInputElement;
  const ids = (preferred?: HTMLInputElement | null) => {
    const fields = findLoginFields(document, preferred);
    return [fields.username?.id ?? null, fields.password?.id ?? null];
  };

  test('prefers the requested form over newsletter and earlier login', () => {
    document.body.innerHTML = `<form><input type="email" id="newsletter"></form>
      <form><input id="u1"><input type="password" id="p1"></form>
      <form><input id="u2"><input type="password" id="p2"></form>`;
    expect(ids(input('u2'))).toEqual(['u2', 'p2']);
    expect(ids(input('p2'))).toEqual(['u2', 'p2']);
    expect(ids()).toEqual([null, null]);
  });

  test('unique password context does not borrow newsletter username', () => {
    document.body.innerHTML = `<form><input type="email" id="newsletter"></form>
      <form><input type="password" id="p"></form>`;
    expect(ids()).toEqual([null, 'p']);
  });

  test('includes externally associated controls and excludes nested controls owned elsewhere', () => {
    document.body.innerHTML = `<form id="other"><input id="unrelated"></form>
      <form id="login"><input id="misleading" form="other"><input type="password" id="p"></form>
      <input id="u" form="login" autocomplete="section-login username">`;
    expect(ids(input('p'))).toEqual(['u', 'p']);
    expect(ids(input('u'))).toEqual(['u', 'p']);
  });

  test('explicit username after password outranks the preceding generic and email inputs', () => {
    document.body.innerHTML = `<form><input id="email" type="email"><input id="generic">
      <input id="p" type="password"><input id="u" autocomplete="SECTION-LOGIN USERNAME"></form>`;
    expect(ids()).toEqual(['u', 'p']);
  });

  test.each(['disabled', 'readonly', 'type="hidden"', 'hidden', 'style="display:none"', 'style="visibility:hidden"'])(
    'excludes ineligible %s inputs, including a preferred one', attribute => {
      document.body.innerHTML = `<form><input id="bad" autocomplete="username" ${attribute}>
        <input id="u"><input type="password" id="p"></form>`;
      expect(ids()).toEqual(['u', 'p']);
      expect(ids(input('bad'))).toEqual([null, null]);
    },
  );

  test.each(['hidden', 'style="display:none"', 'style="visibility:hidden"'])(
    'excludes a login hidden by ancestor %s', attribute => {
      document.body.innerHTML = `<div ${attribute}><form><input id="bad-u"><input id="bad-p" type="password"></form></div>
        <form><input id="u"><input id="p" type="password"></form>`;
      expect(ids()).toEqual(['u', 'p']);
      expect(ids(input('bad-p'))).toEqual([null, null]);
    },
  );

  test('excludes disabled fieldset controls but keeps fixed-position inputs', () => {
    document.body.innerHTML = `<fieldset disabled><input autocomplete="username" id="bad-u"><input type="password" id="bad-p"></fieldset>
      <form style="position:fixed"><input id="u"><input type="password" id="p"></form>`;
    expect(ids()).toEqual(['u', 'p']);
    expect(ids(input('bad-p'))).toEqual([null, null]);
  });

  test('declines detached and foreign-document preferred inputs', () => {
    document.body.innerHTML = `<input id="u" autocomplete="username"><input id="p" type="password">`;
    const detached = input('p'); detached.remove();
    expect(ids(detached)).toEqual([null, null]);
    const other = document.implementation.createHTMLDocument();
    other.body.innerHTML = '<input type="password">';
    expect(ids(other.querySelector('input'))).toEqual([null, null]);
  });

  test('prefers current-password over new-password fields', () => {
    document.body.innerHTML = `<form><input id="u" autocomplete="username">
      <input id="next" type="password" autocomplete="new-password">
      <input id="p" type="password" autocomplete="section-login current-password">
      <input id="confirm" type="password" autocomplete="new-password"></form>`;
    expect(ids()).toEqual(['u', 'p']);
    expect(ids(input('u'))).toEqual(['u', 'p']);
  });

  test('focused password disambiguates unqualified same-owner passwords', () => {
    document.body.innerHTML = `<form><input id="u" autocomplete="username">
      <input id="p1" type="password"><input id="p2" type="password"></form>`;
    expect(ids(input('p2'))).toEqual(['u', 'p2']);
    expect(ids(input('u'))).toEqual([null, null]);
    expect(ids()).toEqual([null, null]);
  });

  test('declines multiple unqualified form-less passwords', () => {
    document.body.innerHTML = '<input id="u"><input id="p1" type="password"><input id="p2" type="password">';
    expect(ids()).toEqual([null, null]);
  });

  test('form-less fallback never borrows a form-owned username', () => {
    document.body.innerHTML = '<form><input id="u" autocomplete="username"></form><input type="password" id="p">';
    expect(ids()).toEqual([null, 'p']);
    expect(ids(input('p'))).toEqual([null, 'p']);
  });

  test('keeps username-only and password-only steps', () => {
    document.body.innerHTML = '<form><input id="u" autocomplete="section-login username"></form>';
    expect(ids()).toEqual(['u', null]);
    document.body.innerHTML = '<form><input id="p" type="password"></form>';
    expect(ids()).toEqual([null, 'p']);
  });

  test('declines ambiguous username-only contexts unless focused', () => {
    document.body.innerHTML = '<form><input type="email" id="u1"></form><form><input type="email" id="u2"></form>';
    expect(ids()).toEqual([null, null]);
    expect(ids(input('u2'))).toEqual(['u2', null]);
    document.body.innerHTML = '<input autocomplete="username" id="u1"><input autocomplete="username" id="u2">';
    expect(ids()).toEqual([null, null]);
    expect(ids(input('u2'))).toEqual(['u2', null]);
  });

  test('does not use a card or OTP input as the fallback username', () => {
    document.body.innerHTML = '<form><input id="u"><input autocomplete="one-time-code"><input autocomplete="cc-name"><input id="p" type="password"></form>';
    expect(ids()).toEqual(['u', 'p']);
  });
});

describe('focus detection cost', () => {
  const input = (id: string) => document.getElementById(id) as HTMLInputElement;
  const wrap = (inner: string) => `${'<div>'.repeat(10)}${inner}${'</div>'.repeat(10)}`;

  afterEach(() => vi.restoreAllMocks());

  test('preferred path reads styles only along the focused form', () => {
    document.body.innerHTML = Array.from({ length: 100 },
      (_, i) => `<form>${wrap(`<input type="email" id="u${i}">`)}</form>`).join('');
    const styles = vi.spyOn(window, 'getComputedStyle');
    expect(findLoginFields(document, input('u0')).username?.id).toBe('u0');
    expect(styles.mock.calls.length).toBeLessThan(40);
  });

  test('document path reads each element at most once', () => {
    document.body.innerHTML = `<form>${wrap(Array.from({ length: 60 },
      (_, i) => i === 0 ? '<input type="password" id="p">' : `<input id="f${i}">`).join(''))}</form>`;
    const styles = vi.spyOn(window, 'getComputedStyle');
    expect(findLoginFields(document).password?.id).toBe('p');
    expect(styles.mock.calls.length).toBeLessThanOrEqual(document.querySelectorAll('*').length);
  });

  test('login visibility is not remembered between calls', () => {
    document.body.innerHTML = '<form><div><input type="password" id="p"></div></form>';
    expect(findLoginFields(document, input('p')).password?.id).toBe('p');
    input('p').parentElement!.style.display = 'none';
    expect(findLoginFields(document, input('p'))).toEqual({ username: null, password: null });
    expect(findLoginFields(document)).toEqual({ username: null, password: null });
  });

  test('card visibility is not remembered between calls', () => {
    document.body.innerHTML = '<div><input autocomplete="cc-number" id="n"></div>';
    expect(findCardFields(document).number?.id).toBe('n');
    input('n').parentElement!.style.display = 'none';
    expect(findCardFields(document).number).toBeNull();
  });

  test('a hidden ancestor hides a descendant that declares itself visible', () => {
    document.body.innerHTML = '<div style="visibility:hidden"><input type="password" style="visibility:visible"></div>';
    expect(findLoginFields(document)).toEqual({ username: null, password: null });
    expect(findLoginFields(document, document.querySelector('input'))).toEqual({ username: null, password: null });
  });

  test('a shared memo gives the same visibility as a live walk for every element', () => {
    document.body.innerHTML = `<div hidden><span><input></span></div>
      <div style="display:none"><span><input></span></div>
      <div style="visibility:collapse"><span><input></span></div>
      <div style="visibility:hidden"><span style="visibility:visible"><input></span></div>
      <div><span><input></span><input style="display:none"></div>`;
    const elements = Array.from(document.querySelectorAll('*'));
    // Both orders: ancestors cached before descendants, and descendants before ancestors.
    for (const order of [elements, [...elements].reverse()]) {
      const memo = new WeakMap<Element, boolean>();
      for (const element of order) {
        expect(isVisiblyRendered(element, memo)).toBe(isVisiblyRendered(element));
        expect(isVisiblyRendered(element, new WeakMap())).toBe(isVisiblyRendered(element));
      }
    }
  });

  test.each([
    '<input autocomplete="cc-number">', '<input autocomplete="cc-name">', '<input autocomplete="cc-exp">',
    '<input autocomplete="cc-exp-month">', '<input autocomplete="cc-exp-year">', '<input autocomplete="cc-csc">',
    '<select autocomplete="cc-exp-month"></select>', '<select autocomplete="cc-exp-year"></select>',
  ])('isCardCandidate accepts %s', html => {
    document.body.innerHTML = html;
    expect(isCardCandidate(document.body.firstElementChild!)).toBe(true);
  });

  test.each(['<input type="text">', '<input type="password" autocomplete="current-password">'])(
    'isCardCandidate rejects %s', html => {
      document.body.innerHTML = html;
      expect(isCardCandidate(document.body.firstElementChild!)).toBe(false);
    },
  );

  test.each([['20', []], ['6', ['code']]])(
    'a focused code field with maxlength %s is judged without scanning the document', (maxLength, expected) => {
      document.body.innerHTML = `<input id="code" name="otp" maxlength="${maxLength}"><input id="other">`;
      const scan = vi.spyOn(document, 'querySelectorAll');
      expect(findOtpFields(document, input('code')).inputs.map(field => field.id)).toEqual(expected);
      expect(scan).not.toHaveBeenCalled();
    },
  );

  test('a focused one-character box still returns its whole labelled group', () => {
    document.body.innerHTML = `<div role="group">Verification code ${
      Array.from({ length: 6 }, (_, i) => `<input id="d${i}" maxlength="1">`).join('')}</div>`;
    expect(findOtpFields(document, input('d3')).inputs.map(field => field.id))
      .toEqual(['d0', 'd1', 'd2', 'd3', 'd4', 'd5']);
  });
});
