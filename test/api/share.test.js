// A statement shared to bayt from another app is a form post to
// /share-statement. On a phone the service worker answers it and the file
// never reaches the server; the server only sees it when the worker was not
// yet in control. It must not read the file, and must not fail: it sends bayt
// back to the page with a note to share again.
const { BASE, results } = require('../support/client');

const { check, report } = results();

(async () => {
  const form = new FormData();
  form.append('statement', new Blob(['%PDF-1.4 not really'], { type: 'application/pdf' }), 'statement.pdf');
  const res = await fetch(`${BASE}/share-statement`, { method: 'POST', body: form, redirect: 'manual' });
  check('a share that reaches the server is sent back to bayt rather than failing',
    res.status === 303, String(res.status));
  check('with a note that it did not come through',
    res.headers.get('location') === '/?shared=none', String(res.headers.get('location')));

  const { failed } = report('Sharing a statement');
  process.exit(failed ? 1 : 0);
})();
