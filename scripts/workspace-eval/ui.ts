export const loginPage = (owner: boolean, verification: boolean) => `<!doctype html>
<html lang="en"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Workspace evals — ${owner ? 'owner' : 'operator'}</title>
<main data-role="${owner ? 'owner' : 'operator'}">
<h1>Workspace evals — ${owner ? 'owner' : 'operator'}</h1>
${verification ? '<p><strong>Verification mode. Fake key and scripted provider only. Do not enter a real key.</strong></p>' : ''}
<p>The private app link does not grant a role. Use your separately issued app capability.</p>
<label>App capability <input id="capability" type="password" autocomplete="off" maxlength="43" spellcheck="false"></label>
<button id="unlock" type="button">Unlock</button>
<p id="notice" role="status" aria-live="polite"></p><section id="actions"></section>
</main><script src="../ui.js" defer></script></html>`

// No forms or named field values, navigation, cookies, storage, debug output or third-party resources.
export const ui = String.raw`
(() => {
  const owner = document.querySelector('main').dataset.role === 'owner';
  const login = document.getElementById('capability');
  const unlock = document.getElementById('unlock');
  const notice = document.getElementById('notice');
  const actions = document.getElementById('actions');
  let auth = '';
  let keyInput;
  async function call(path, method = 'GET', body) {
    return fetch(path, {
      method, headers: { 'X-App-Auth': auth, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, cache: 'no-store', redirect: 'error',
    });
  }
  const button = (title, handler) => {
    const el = document.createElement('button');
    el.type = 'button'; el.textContent = title;
    el.onclick = async () => {
      el.disabled = true;
      try { await handler(); } catch { notice.textContent = 'Request failed.'; }
      finally { el.disabled = false; }
    };
    actions.append(el);
    return el;
  };
  function renderReport(report) {
    const pane = document.getElementById('report');
    const summary = document.createElement('p');
    summary.textContent = [report.job, report.state, report.reason, report.verdict, 'Requests: ' + (report.requests ?? 0) + '/' + report.requestCeiling].filter(Boolean).join(' · ');
    const refs = document.createElement('p');
    refs.textContent = 'Baseline: ' + report.baseline + ' · Candidate: ' + report.candidate + ' · Harness: ' + report.harness + ' · Bundle SHA-256: ' + report.bundleDigest;
    pane.replaceChildren(summary, refs);
    if (report.diagnostic) {
      const table = document.createElement('table');
      table.createCaption().textContent = 'V10 diagnostic (not a full comparison or approval)';
      const head = table.createTHead().insertRow();
      for (const text of ['Case', 'Ref', 'Tier', 'Route', 'Outcome', 'Passed']) {
        const col = document.createElement('th'); col.scope = 'col'; col.textContent = text; head.append(col);
      }
      const tbody = table.createTBody();
      for (const row of report.diagnostic.runs) {
        const line = tbody.insertRow();
        for (const text of [row.scenario, row.variant, row.tier, row.route, row.outcome, row.passed ? 'Yes' : 'No']) line.insertCell().textContent = text;
      }
      pane.append(table);
      return;
    }
    if (!report.rows) return;
    const table = document.createElement('table');
    const caption = table.createCaption();
    caption.textContent = 'Comparison (candidate must-case failures: ' + report.candidateMustFailures + ')';
    const head = table.createTHead().insertRow();
    for (const text of ['Case', 'Tier and model', 'Required', 'Baseline passes', 'Candidate passes']) {
      const col = document.createElement('th'); col.scope = 'col'; col.textContent = text; head.append(col);
    }
    const tbody = table.createTBody();
    for (const row of report.rows) {
      const line = tbody.insertRow();
      for (const text of [row.case, row.tier + ' · ' + row.model + ' · ' + row.effort, row.must ? 'Yes' : 'No', row.baseline.pass + '/' + report.repeats, row.candidate.pass + '/' + report.repeats]) line.insertCell().textContent = text;
    }
    pane.append(table);
  }
  async function refresh() {
    const response = await call(owner ? './session' : './status');
    if (!response.ok) throw new Error();
    const body = await response.json();
    if (owner) notice.textContent = body.loaded ? 'Development key loaded.' : 'No development key loaded.';
    else renderReport(body);
    return body;
  }
  unlock.onclick = async () => {
    unlock.disabled = true;
    auth = login.value; login.value = '';
    try {
      const response = await call(owner ? './session' : './status');
      if (!response.ok) throw new Error();
      const body = await response.json();
      login.disabled = true;
      if (owner) {
        const label = document.createElement('label'); label.textContent = 'Anthropic development key ';
        keyInput = document.createElement('input'); keyInput.type = 'password'; keyInput.autocomplete = 'off'; keyInput.spellcheck = false; keyInput.maxLength = 207;
        label.append(keyInput); actions.append(label);
        notice.textContent = body.loaded ? 'Development key loaded.' : 'No development key loaded.';
        button('Set key', async () => {
          const payload = { key: keyInput.value }; keyInput.value = '';
          const pending = call('./key', 'POST', payload); payload.key = '';
          const result = await pending;
          if (!result.ok) { notice.textContent = 'Key not accepted. Check its format or whether a job is active.'; return; }
          await refresh();
        });
        button('Clear key and stop any run', async () => {
          keyInput.value = '';
          if (!(await call('./key', 'DELETE')).ok) throw new Error();
          await refresh();
        });
      } else {
        button('Run reviewed job', async () => {
          const result = await call('./run', 'POST', { job: body.job });
          notice.textContent = result.ok ? 'Job accepted.' : 'Job not admitted.';
          await refresh();
        });
        button('Refresh status', refresh);
        button('Cancel active job', async () => {
          const result = await call('./cancel', 'POST');
          notice.textContent = result.ok ? 'Cancellation requested.' : 'No active job.';
          await refresh();
        });
        const pane = document.createElement('section'); pane.id = 'report'; actions.append(pane);
        renderReport(body);
      }
    } catch {
      auth = ''; unlock.disabled = false; notice.textContent = 'Role access denied.';
    }
  };
  window.addEventListener('pagehide', () => {
    auth = ''; login.value = ''; login.disabled = false; unlock.disabled = false;
    if (keyInput) keyInput.value = '';
    notice.textContent = ''; actions.replaceChildren();
  });
})();
`
