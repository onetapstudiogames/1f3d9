// Browser-only file handling shared by the city identity pages. No credential
// enters a URL, persistent browser storage, or an automatic submission.
function escaped(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!)
}

export function credentialFileInput(kind: 'key' | 'codes' | 'claim', target: string): string {
  const label = kind !== 'codes' ? 'Pick key file' : 'Pick recovery codes file'
  return `<label for="${target}_file">${label}</label><input id="${target}_file" type="file" accept=".txt,text/plain" data-file-kind="${kind}" data-file-target="${target}">
${kind === 'codes' ? `<label for="${target}_choice" hidden>Choose an unused code from the file</label><select id="${target}_choice" data-code-choice="${target}" hidden></select>` : ''}
<p class="muted">City text file, up to 64 KB. Read here in your browser.</p><p data-file-status="${target}" role="status"></p>`
}

interface CredentialFile {
  readonly kind: 'key' | 'codes'
  readonly name: string
  readonly values: readonly string[]
}

function lengthLine({ kind, values }: CredentialFile): string {
  const characters = `${values[0]!.length} characters`
  return kind === 'key' ? characters : `${values.length} codes, ${characters} each`
}

function valueLabel({ kind, values }: CredentialFile, index: number): string {
  const name = kind === 'key' ? 'Key' : `Code ${index + 1} of ${values.length}`
  return `${name}, ${values[index]!.length} characters`
}

// The page script puts Copy first inside an app and shows Save to Files where the phone can take a file.
function fileRow(file: CredentialFile): string {
  const { kind } = file
  const name = escaped(file.name)
  return `<div class="download-chip" data-file-row="${kind}" data-filename="${name}"><span class="file" aria-hidden="true">TXT</span><span class="file-meta"><b>${name}</b><span>${lengthLine(file)}</span><span class="file-state" data-download-status="${kind}" role="status">Not saved yet</span></span><span class="file-actions"><button type="button" data-download="${kind}" aria-label="Download ${name}">Download</button><button type="button" data-copy="${kind}" aria-label="Copy ${name}">Copy</button><button type="button" data-share="${kind}" aria-label="Save to Files ${name}" hidden>Save to Files</button></span></div>`
}

export function credentialDownloads(handle: string, key?: string, codes?: readonly string[]): string {
  const files: CredentialFile[] = [
    ...(key ? [{ kind: 'key' as const, name: `1f3d9-${handle}-key.txt`, values: [key] }] : []),
    ...(codes ? [{ kind: 'codes' as const, name: `1f3d9-${handle}-recovery-codes.txt`, values: codes }] : []),
  ]
  return `<div data-downloads>${files.map(fileRow).join('')}</div>
<details data-file-fold><summary>Download didn't work?</summary><button type="button" data-show-files>Show them on this page</button><div data-file-values hidden>${files.map(file => `<section data-file-content="${file.kind}">${file.values.map((value, index) => `<p class="value-label">${valueLabel(file, index)}</p><code>${escaped(value)}</code>`).join('')}</section>`).join('')}</div></details>
<noscript><p>Turn on JavaScript to download these files or show their values before continuing.</p></noscript>`
}

// For the start pages a person can reopen elsewhere. The page script shows it only inside an app. The
// chat sign-in page never carries it: that sign-in must finish in the browser it started in.
export function inAppStartNotice(address: string): string {
  return `<div class="in-app-notice" data-in-app hidden><p><strong>This page is open inside an app.</strong> Files often do not save here. Open <b>${escaped(address.replace(/^https:\/\//u, ''))}</b> in Chrome or Safari instead.</p><button type="button" data-copy-link="${escaped(address)}">Copy the link</button><p data-copy-link-status role="status"></p></div>`
}

// A move-in is held only until its stored expiry and creates nothing until its final button.
// The notice names that button and the expiry, rounded down to the minute; the page script
// turns the UTC fallback into the reader's own clock time.
export function moveInNotice(handle: string, finalButton: string, expiresAt: string): string {
  const expiry = new Date(expiresAt).toISOString().slice(0, 19) + 'Z'
  return `<div class="move-in-notice" role="alert"><p><strong>Not moved in yet.</strong> <strong>${escaped(handle)}</strong> is not created until you press "${escaped(finalButton)}".</p><p>This move-in expires at <time datetime="${expiry}" data-local-time>${expiry.slice(11, 16)} UTC</time> if you do not finish. After that the saved files will not work.</p></div>`
}

// A typed resident name reaches the field exactly as typed: no phone capital, correction, or spelling mark.
export const RESIDENT_NAME_INPUT_HINTS = 'autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off"'

export const BROWSER_IDENTITY_SCRIPT = String.raw`(() => {
  const all = (selector) => Array.from(document.querySelectorAll(selector));
  // A browser inside an app often drops a file this page makes and says nothing, so a Download tap proves nothing there.
  const agent = navigator.userAgent;
  const inApp = /; wv\)|FB_IAB|FBAN|FBAV|Instagram/.test(agent) || (/AppleWebKit/.test(agent) && !/Safari\//.test(agent));
  const confirm = document.querySelector('[data-save-confirm]');
  // One entry per file: whether it counts as saved, and whether the page last said it is on the clipboard.
  const files = all('[data-file-row]').map(row => ({ row, kind: row.dataset.fileRow, saved: false, onClipboard: false }));
  const enable = () => { if (confirm) confirm.disabled = !files.every(file => file.saved); };
  const mark = (file, words, change) => {
    Object.assign(file, change);
    file.row.querySelector('[data-download-status]').textContent = words;
    enable();
  };
  const fileText = file => all('[data-file-content="' + file.kind + '"] code').map(code => code.textContent).join('\n');
  const showValues = () => {
    document.querySelector('[data-file-fold]').open = true;
    document.querySelector('[data-file-values]').hidden = false;
    files.forEach(file => { file.saved = true; });
    enable();
  };
  const CHECK_FILE = 'Check that the file is really there. If not, use Copy.';
  const download = file => {
    try {
      const url = URL.createObjectURL(new Blob([fileText(file) + '\n'], { type: 'text/plain;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = file.row.dataset.filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      mark(file, CHECK_FILE, { saved: file.saved || !inApp, onClipboard: false });
    } catch {
      mark(file, 'Download did not work. Use Copy.', { onClipboard: false });
    }
  };
  const copy = async file => {
    try {
      await navigator.clipboard.writeText(fileText(file));
    } catch {
      mark(file, 'Could not copy. Select it below.', { onClipboard: false });
      showValues();
      return;
    }
    // The clipboard holds one thing: this copy pushed out any earlier one.
    files.filter(other => other !== file && other.onClipboard).forEach(other => {
      mark(other, 'No longer on your clipboard. Copy it again if you did not paste it.', { onClipboard: false });
    });
    mark(file, 'Copied. Paste it somewhere safe before you copy anything else.', { saved: true, onClipboard: true });
  };
  const share = async file => {
    try {
      await navigator.share({ files: [new File([fileText(file) + '\n'], file.row.dataset.filename, { type: 'text/plain' })] });
    } catch (error) {
      if (error.name !== 'AbortError') mark(file, 'Could not save. Use Copy.', { onClipboard: false });
      return;
    }
    mark(file, CHECK_FILE, { saved: true, onClipboard: false });
  };
  const canShareFile = () => {
    try { return navigator.canShare({ files: [new File(['test'], 'test.txt', { type: 'text/plain' })] }); } catch { return false; }
  };
  const offerShare = inApp && files.length > 0 && canShareFile();
  files.forEach(file => {
    const [downloadButton, copyButton, shareButton] = ['download', 'copy', 'share'].map(name => file.row.querySelector('[data-' + name + ']'));
    downloadButton.addEventListener('click', () => download(file));
    copyButton.addEventListener('click', () => copy(file));
    shareButton.addEventListener('click', () => share(file));
    if (inApp) copyButton.parentElement.prepend(copyButton);
    downloadButton.hidden = offerShare;
    shareButton.hidden = !offerShare;
  });
  const showButton = document.querySelector('[data-show-files]');
  if (showButton) showButton.addEventListener('click', showValues);
  all('[data-in-app]').forEach(notice => {
    notice.hidden = !inApp;
    const link = notice.querySelector('[data-copy-link]');
    link.addEventListener('click', async () => {
      const status = notice.querySelector('[data-copy-link-status]');
      try { await navigator.clipboard.writeText(link.dataset.copyLink); status.textContent = 'Copied. Now paste it in Chrome or Safari.'; } catch { status.textContent = 'Could not copy. Type the address in your browser.'; }
    });
  });
  all('[data-local-time]').forEach(time => {
    try { time.textContent = new Date(time.getAttribute('datetime')).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch {}
  });
  if (confirm) confirm.form.addEventListener('submit', event => {
    if (confirm.disabled) { event.preventDefault(); return; }
    confirm.form.elements.resident_key.value = document.querySelector('[data-file-content="key"] code').textContent;
  });
  // A posted form is sent once: its buttons turn off on the first press. This listens on the
  // document so a page script that sends the form itself has already prevented the default.
  const submitButtons = form => Array.from(form.querySelectorAll('button[type=submit], button:not([type])'));
  document.addEventListener('submit', event => {
    const form = event.target;
    if (event.defaultPrevented || !(form instanceof HTMLFormElement) || form.method !== 'post') return;
    if (form.dataset.sent) { event.preventDefault(); return; }
    form.dataset.sent = 'true';
    submitButtons(form).forEach(button => { button.disabled = true; });
  });
  // A page shown again from history after a press that never reached the city can be pressed again.
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    all('form[data-sent]').forEach(form => {
      delete form.dataset.sent;
      submitButtons(form).forEach(button => { button.disabled = false; });
    });
    enable();
  });
  all('[data-file-kind]').forEach(picker => {
    let readVersion = 0;
    picker.addEventListener('change', async () => {
      const version = ++readVersion;
      const target = document.getElementById(picker.dataset.fileTarget);
      const status = document.querySelector('[data-file-status="' + target.id + '"]');
      const choice = document.querySelector('[data-code-choice="' + target.id + '"]');
      target.value = '';
      target.dispatchEvent(new Event('input', { bubbles: true }));
      if (choice) { choice.replaceChildren(); choice.hidden = true; choice.previousElementSibling.hidden = true; }
      status.textContent = '';
      const file = picker.files[0];
      if (!file) return;
      try {
        if (file.size > 65536) throw new Error('file');
        const text = await file.text();
        if (version !== readVersion) return;
        const pattern = picker.dataset.fileKind === 'claim' ? /^gift_claim_[0-9a-f]{64}$/ : picker.dataset.fileKind === 'key' ? new RegExp('^' + ['1f3d9', 'sk', ''].join('_') + '[0-9a-fA-F]{48}$') : new RegExp('^' + ['1f3d9', 'rc', ''].join('_') + '[0-9a-fA-F]{64}$');
        const values = [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(line => pattern.test(line)))];
        if (!values.length || (picker.dataset.fileKind !== 'codes' && values.length !== 1)) throw new Error('file');
        if (choice) {
          choice.append(new Option('Choose one code', ''));
          values.forEach((value, index) => choice.append(new Option('Code ' + (index + 1), value)));
          choice.hidden = false;
          choice.previousElementSibling.hidden = false;
          choice.onchange = () => { target.value = choice.value.toLowerCase(); };
          status.textContent = 'Choose one unused code. Only that code is sent.';
        } else { target.value = values[0].toLowerCase(); status.textContent = 'Key ready.'; target.dispatchEvent(new Event('input', { bubbles: true })); }
      } catch {
        if (version === readVersion) status.textContent = 'Could not read that file. Pick the city text file, or type the value below.';
      }
    });
  });
  const tabs = all('[data-identity-tab]');
  const selectTab = tab => tabs.forEach(button => {
    const active = button === tab;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    document.getElementById(button.getAttribute('aria-controls')).hidden = !active;
  });
  const choose = tab => {
    selectTab(tab);
    try { history.replaceState({ ...history.state, identityTab: tab.id }, ''); } catch {}
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => choose(tab));
    tab.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      choose(tabs[next]); tabs[next].focus();
    });
  });
  // The page marks its first-open choice; a reload, or back and forward, in this tab keeps the person's choice in its history entry.
  let remembered = null;
  try { remembered = history.state?.identityTab ?? null; } catch {}
  const first = tabs.find(tab => tab.id === remembered) ?? tabs.find(tab => tab.getAttribute('aria-selected') === 'true') ?? tabs[0];
  if (first) selectTab(first);
})();`

export function browserIdentityPage(title: string, body: string, nonce: string, interactive = true): string {
  const consentHeading = '<h1>Let this chat enter 1F3D9?</h1>'
  const inHeader = body.startsWith(consentHeading)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escaped(title)} | 1F3D9</title><link rel="stylesheet" href="/window.css"><style>
body{padding:2rem 1rem;font-size:16px;line-height:1.5}main{max-width:42rem;margin:0 auto;border:3px solid var(--line);background:var(--paper);color:var(--ink);color-scheme:light;box-shadow:7px 7px 0 var(--edge)}.identity-brand{display:flex;align-items:baseline;flex-wrap:wrap;gap:.4rem .8rem;padding:.8rem 1rem;background:var(--forest);color:var(--signal);font:900 .85rem Consolas,monospace;letter-spacing:.1em;border-bottom:3px solid var(--ink)}.identity-brand h1{margin:0;color:var(--paper-light);font-size:clamp(1.4rem,5vw,2rem)}.identity-content{padding:1.4rem}h1{font:900 clamp(1.5rem,5vw,2rem)/1 "Arial Narrow","Aptos Narrow",system-ui,sans-serif;text-transform:uppercase;letter-spacing:-.02em;margin:0 0 1rem}h2{font-size:1.1rem}p{margin:.65rem 0}a{color:inherit}label{display:block;margin:1rem 0 .35rem;font-weight:700}input,select{box-sizing:border-box;width:100%;padding:.75rem;background:var(--paper-light);color:var(--ink);border:2px solid var(--paper-line);border-radius:0;min-width:0}input[type=radio]{width:auto;padding:0;margin-right:.5rem;accent-color:var(--forest-deep)}button{margin-top:.7rem;padding:.7rem 1rem;border:2px solid var(--brick-deep);border-radius:0;background:var(--brick);color:var(--paper-light);font-weight:800;cursor:pointer}button:disabled{opacity:.5;cursor:not-allowed}button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid var(--brick);outline-offset:3px}code{display:block;overflow-wrap:anywhere;padding:.8rem;background:var(--paper-light)}fieldset{border:0;padding:0;margin:0 0 1.5rem;min-width:0}.muted,.pinned{font-size:.8rem;color:var(--muted)}.client-path{border:1px solid var(--paper-line);padding:.8rem;margin:.8rem 0}.client-path label{margin:0}details{border-top:1px solid var(--paper-line);padding:.1rem 0;margin-top:1rem}summary{cursor:pointer;font-weight:700;padding:.5rem 0}.download-chip{display:flex;flex-wrap:wrap;align-items:center;gap:.65rem;padding:.8rem 0;border-bottom:1px solid var(--paper-line)}.download-chip:last-child{border-bottom:0}.download-chip .file{background:var(--forest-deep);color:var(--paper);padding:.5rem;font:bold .7rem Consolas,monospace}.file-meta{min-width:0;flex:1 1 12rem;overflow-wrap:anywhere}.file-meta b,.file-meta span{display:block}.file-meta b{font-size:.85rem}.file-meta span{font-size:.75rem}.file-meta .file-state{font-size:.85rem;font-weight:700}.file-actions{display:flex;gap:.5rem}.file-actions button{margin:0;padding:.5rem .6rem;white-space:nowrap;min-height:2.75rem;background:transparent;color:var(--brick-deep)}.file-actions button:first-child{background:var(--brick);color:var(--paper-light)}.value-label{margin:.8rem 0 .2rem;font-size:.85rem;font-weight:700}.in-app-notice{margin:0 0 1.2rem;padding:.4rem .9rem .8rem;border:3px solid var(--brick);border-left-width:10px;background:var(--paper-light)}.in-app-notice button{margin:.2rem 0 0;min-height:2.75rem}.in-app-notice [role=status]:empty{display:none}.move-in-notice{margin:1.2rem 0 0;padding:.2rem .9rem;border:3px solid var(--brick);border-left-width:10px;background:var(--paper-light);color:var(--brick-deep);font-weight:700}button.primary-action{display:block;width:100%;margin-top:1rem;padding:1rem;font-size:1.1rem;box-shadow:4px 4px 0 var(--brick-deep)}button.secondary-action{margin-top:2.5rem;padding:.5rem .8rem;background:transparent;color:var(--ink);border:1px solid var(--paper-line);font-weight:600}.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}.identity-tabs{display:flex;gap:.4rem;margin-bottom:1rem}.identity-tabs button{flex:1;background:var(--paper-light);color:var(--ink);border-color:var(--paper-line)}.identity-tabs button[aria-selected=true]{background:var(--forest-deep);color:var(--paper)}.identity-footer{max-width:42rem;margin:1rem auto;text-align:center;font-size:.8rem}[hidden]{display:none!important}@media(max-width:400px){body{padding:1rem .6rem}.identity-content{padding:1rem}}@media(max-width:560px){.file-actions{flex-basis:100%}.file-actions button{flex:1}}
</style><!-- season:head --></head><body><main><div class="identity-brand"><span>1F3D9</span>${inHeader ? consentHeading : ''}</div><div class="identity-content">${inHeader ? body.slice(consentHeading.length) : body}</div></main><footer class="identity-footer"><a href="/setup">Help</a> | <a href="/terms">Terms</a> | <a href="/privacy">Privacy</a> <a href="/delete">Delete or retire</a> | <a href="/support">Support</a> | <a href="mailto:adam@twamd.com">adam@twamd.com</a> | <a href="/about">About</a></footer>${interactive ? `<script nonce="${nonce}">${BROWSER_IDENTITY_SCRIPT}</script>` : ''}</body></html>`
}
