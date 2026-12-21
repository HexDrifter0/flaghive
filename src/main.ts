import '@fontsource/chakra-petch/500.css';
import '@fontsource/chakra-petch/700.css';
import '@fontsource/martian-mono/400.css';
import '@fontsource/martian-mono/600.css';
import './style.css';
import { ApiError, Board, exportBackup, importBackup } from './client';
import { newWorkspace, parseFragment, parseInvite, toFragment } from './crypto';
import { parse, type Block, type Inline } from './markdown';
import { blankNote, CATEGORIES, STATUSES, type Category, type Note, type Status } from './model';

// ------------------------------------------------------------------ dom helpers

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | number | EventListener | undefined>;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = String(v);
    else if (k === 'value' && 'value' in node) (node as HTMLInputElement).value = String(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

const app = document.getElementById('app')!;
const fetcher = (input: string, init?: RequestInit) => fetch(input, init);
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function toast(text: string, kind: 'ok' | 'err' = 'ok') {
  const t = el('div', { class: `toast ${kind}`, role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 3200);
}

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const map: Record<string, string> = {
      not_found: 'That board does not exist, or the key in the link is wrong.',
      closed: 'This board was closed. Ask your team for the new link.',
      rate_limited: 'Too many requests. Wait a minute and try again.',
      busy: 'Flaghive is at its daily limit for new boards. Try again tomorrow.',
      full: 'Flaghive is full right now. Try again later.',
      too_many_notes: 'This board hit its 300 challenge limit.',
      wrong_key: 'This key does not open this board.',
      conflict: 'A teammate kept editing this at the same time. Try again.',
    };
    return map[e.code] ?? `Server said: ${e.code}`;
  }
  if (e instanceof Error && e.message === 'too_large') return 'That note is too long (about 32 KB max).';
  return 'Network problem. Check your connection.';
}

const handleKey = 'flaghive.handle';
const getHandle = () => localStorage.getItem(handleKey) ?? '';

// ------------------------------------------------------------------ markdown

function renderInline(parts: Inline[]): Node[] {
  return parts.map((p) => {
    switch (p.t) {
      case 'code':
        return el('code', {}, p.v);
      case 'strong':
        return el('strong', {}, p.v);
      case 'em':
        return el('em', {}, p.v);
      case 'link':
        return el('a', { href: p.href, target: '_blank', rel: 'noopener noreferrer nofollow' }, p.v);
      default:
        return document.createTextNode(p.v);
    }
  });
}

function renderMarkdown(src: string): HTMLElement {
  const root = el('div', { class: 'md' });
  const blocks: Block[] = parse(src);
  if (!blocks.length) root.append(el('p', { class: 'muted' }, 'Nothing written yet.'));
  for (const b of blocks) {
    if (b.t === 'h') root.append(el(`h${b.level + 2}` as 'h3', {}, ...renderInline(b.v)));
    else if (b.t === 'p') root.append(el('p', {}, ...renderInline(b.v)));
    else if (b.t === 'quote') root.append(el('blockquote', {}, ...renderInline(b.v)));
    else if (b.t === 'hr') root.append(el('hr'));
    else if (b.t === 'code') {
      const copy = el('button', { class: 'copy-code', type: 'button' }, 'copy');
      copy.addEventListener('click', () => void navigator.clipboard.writeText(b.v).then(() => toast('Code copied')));
      root.append(el('div', { class: 'codeblock' }, el('div', { class: 'codebar' }, el('span', {}, b.lang || 'text'), copy), el('pre', {}, el('code', {}, b.v))));
    } else {
      const list = el(b.t);
      for (const item of b.items) list.append(el('li', {}, ...renderInline(item)));
      root.append(list);
    }
  }
  return root;
}

// ------------------------------------------------------------------ landing

function landing() {
  document.title = 'Flaghive · encrypted CTF team notebook';
  const team = el('input', { id: 'team', maxlength: 60, placeholder: 'e.g. null_pointers', autocomplete: 'off', required: true });
  const ctf = el('input', { id: 'ctf', maxlength: 80, placeholder: 'e.g. Some CTF 2027', autocomplete: 'off' });
  const handle = el('input', { id: 'handle', maxlength: 40, placeholder: 'how teammates see you', value: getHandle(), autocomplete: 'nickname', required: true });
  const go = el('button', { class: 'btn primary', type: 'submit' }, 'Create encrypted board');
  const form = el(
    'form',
    { class: 'panel create' },
    el('h2', {}, 'New board'),
    el('label', { for: 'team' }, 'Team name'),
    team,
    el('label', { for: 'ctf' }, 'CTF ', el('span', { class: 'muted' }, '(optional)')),
    ctf,
    el('label', { for: 'handle' }, 'Your handle'),
    handle,
    go,
    el('p', { class: 'fine' }, 'The key is made in your browser and lives only in the link. Lose the link and nobody, us included, can open the board.'),
  );
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!team.value.trim() || !handle.value.trim()) return;
    go.disabled = true;
    go.textContent = 'Encrypting…';
    try {
      localStorage.setItem(handleKey, handle.value.trim());
      const ws = newWorkspace();
      const board = await Board.create(ws, { team: team.value.trim(), ctf: ctf.value.trim() }, fetcher);
      history.replaceState(null, '', '/' + toFragment(ws));
      boardView(board, true);
    } catch (e) {
      toast(errorText(e), 'err');
      go.disabled = false;
      go.textContent = 'Create encrypted board';
    }
  });

  const invite = el('input', { id: 'invite', placeholder: 'paste the invite link', autocomplete: 'off', spellcheck: 'false' });
  const join = el('form', { class: 'panel join' }, el('h2', {}, 'Got an invite?'), el('label', { for: 'invite' }, 'Invite link'), invite, el('button', { class: 'btn', type: 'submit' }, 'Open board'));
  join.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const ws = parseInvite(invite.value);
    if (!ws) return toast('That does not look like a Flaghive invite link.', 'err');
    location.hash = toFragment(ws).slice(1);
  });

  app.replaceChildren(
    el(
      'main',
      { class: 'landing' },
      el(
        'header',
        { class: 'hero' },
        el('div', { class: 'brand' }, logo(), el('span', {}, 'flaghive')),
        el('h1', {}, 'Your CTF board.', el('br'), el('span', { class: 'hl' }, 'The server can’t read it.')),
        el(
          'p',
          { class: 'lede' },
          'Challenges, notes, payloads and flags for your team, synced live. Everything is encrypted in the browser with AES-256-GCM before it leaves. The server stores ciphertext and a few counters. That’s it.',
        ),
      ),
      el('section', { class: 'forms' }, form, join),
      el(
        'section',
        { class: 'how' },
        el('h2', {}, 'How it works'),
        el(
          'ol',
          {},
          el('li', {}, el('b', {}, 'Key in the link. '), 'A random 256-bit key goes in the part of the URL after #. Browsers never send that part to a server.'),
          el('li', {}, el('b', {}, 'Server is blind. '), 'Titles, categories, points, notes and flags are sealed before upload, padded so sizes leak less, and bound to their slot so the server can’t swap or replay them.'),
          el('li', {}, el('b', {}, 'Kick someone? Rotate. '), 'One click moves the team to a fresh key and wipes the old board. Old links stop working.'),
        ),
        el(
          'p',
          { class: 'fine' },
          'Limits, said plainly: anyone with the link is in the team. The server still sees when you sync, how many notes you have and rough sizes. You trust the JavaScript this site serves, so the code is open: ',
          el('a', { href: 'https://github.com/HexDrifter0/flaghive', rel: 'noopener noreferrer' }, 'github.com/HexDrifter0/flaghive'),
          '.',
        ),
      ),
      el('footer', { class: 'foot' }, 'flaghive · MIT · by HexDrifter'),
    ),
  );
}

function logo(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('class', 'logo');
  svg.setAttribute('aria-hidden', 'true');
  const hex = document.createElementNS(ns, 'path');
  hex.setAttribute('d', 'M16 2.5 28 9.5v13L16 29.5 4 22.5v-13Z');
  hex.setAttribute('fill', 'none');
  hex.setAttribute('stroke', 'currentColor');
  hex.setAttribute('stroke-width', '2');
  const flag = document.createElementNS(ns, 'path');
  flag.setAttribute('d', 'M12 23V9h9l-2 3.5 2 3.5h-7');
  flag.setAttribute('fill', 'none');
  flag.setAttribute('stroke', 'currentColor');
  flag.setAttribute('stroke-width', '2');
  flag.setAttribute('stroke-linejoin', 'round');
  svg.append(hex, flag);
  return svg;
}

// ------------------------------------------------------------------ board

let stopPolling: (() => void) | null = null;

function boardView(board: Board, fresh = false) {
  stopPolling?.();
  let filter: Category | 'all' = 'all';
  let query = '';
  let openId: string | null = null;
  let syncState: 'ok' | 'busy' | 'err' = 'ok';
  let handle = getHandle();

  const syncDot = el('span', { class: 'sync ok', title: 'synced' });
  const stats = el('div', { class: 'stats' });
  const grid = el('div', { class: 'grid' });
  const chips = el('div', { class: 'chips', role: 'toolbar', 'aria-label': 'Filter by category' });
  const titleEl = el('h1', { class: 'team' });
  const ctfEl = el('div', { class: 'ctf muted' });
  const drawer = el('aside', { class: 'drawer', 'aria-hidden': 'true' });
  const search = el('input', { class: 'search', type: 'search', placeholder: 'search challenges', 'aria-label': 'Search challenges' });
  search.addEventListener('input', () => {
    query = search.value.toLowerCase();
    renderGrid();
  });

  const setSync = (s: typeof syncState) => {
    syncState = s;
    syncDot.className = `sync ${s}`;
    syncDot.title = s === 'ok' ? 'synced' : s === 'busy' ? 'syncing' : 'offline, will retry';
  };

  function renderHeader() {
    titleEl.textContent = board.meta.team || 'untitled team';
    ctfEl.textContent = board.meta.ctf || 'no CTF set';
    document.title = `${board.meta.team || 'board'} · Flaghive`;
  }

  function renderChips() {
    const counts = new Map<string, number>();
    for (const [, n] of board.live()) counts.set(n.category, (counts.get(n.category) ?? 0) + 1);
    chips.replaceChildren(
      ...(['all', ...CATEGORIES] as const)
        .filter((c) => c === 'all' || counts.get(c))
        .map((c) =>
          el(
            'button',
            {
              type: 'button',
              class: `chip ${filter === c ? 'on' : ''}`,
              'aria-pressed': String(filter === c),
              onclick: () => {
                filter = c;
                renderChips();
                renderGrid();
              },
            },
            c,
            c !== 'all' ? el('span', { class: 'n' }, String(counts.get(c))) : null,
          ),
        ),
    );
  }

  function renderGrid() {
    const live = board.live();
    const solved = live.filter(([, n]) => n.status === 'solved');
    const pts = solved.reduce((s, [, n]) => s + n.points, 0);
    const broken = [...board.notes.values()].filter((e) => e.broken).length;
    stats.replaceChildren(
      el('span', {}, el('b', {}, `${solved.length}/${live.length}`), ' solved'),
      el('span', {}, el('b', {}, String(pts)), ' pts'),
      ...(broken ? [el('span', { class: 'warn', title: 'These could not be decrypted: tampered, or written with another key.' }, `${broken} unreadable`)] : []),
    );
    const shown = live
      .filter(([, n]) => filter === 'all' || n.category === filter)
      .filter(([, n]) => !query || `${n.title} ${n.assignee} ${n.category}`.toLowerCase().includes(query))
      .sort((a, b) => STATUSES.indexOf(a[1].status) - STATUSES.indexOf(b[1].status) || a[1].category.localeCompare(b[1].category) || a[1].points - b[1].points || a[1].title.localeCompare(b[1].title));
    if (!live.length) {
      grid.replaceChildren(
        el('div', { class: 'empty' }, el('p', {}, 'No challenges yet.'), el('p', { class: 'muted' }, 'Add the first one, then send the invite link to your team.')),
      );
      return;
    }
    grid.replaceChildren(
      ...shown.map(([id, n]) =>
        el(
          'button',
          { type: 'button', class: `card s-${n.status} ${openId === id ? 'open' : ''}`, onclick: () => openNote(id) },
          el('div', { class: 'card-top' }, el('span', { class: `cat c-${n.category}` }, n.category), el('span', { class: 'pts' }, n.points ? `${n.points}` : '–')),
          el('div', { class: 'card-title' }, n.title || 'untitled'),
          el('div', { class: 'card-foot' }, el('span', { class: `status st-${n.status}` }, n.status), n.assignee ? el('span', { class: 'who' }, '@' + n.assignee) : null),
        ),
      ),
    );
  }

  function renderAll() {
    renderHeader();
    renderChips();
    renderGrid();
  }

  // ---------------------------------------------------------------- note editor

  let editor: { id: string; refresh(): void; flush(): Promise<void> } | null = null;

  function closeDrawer() {
    void editor?.flush();
    editor = null;
    openId = null;
    drawer.classList.remove('on');
    drawer.setAttribute('aria-hidden', 'true');
    drawer.replaceChildren();
    renderGrid();
  }

  function openNote(id: string, startNote?: Note) {
    void editor?.flush();
    openId = id;
    const entry = board.notes.get(id);
    let synced: Note | null = entry?.note ?? null; // last copy we know the server has
    let syncedVersion = entry?.version ?? 0; // and its version: saves start from here
    let draft: Note = { ...(startNote ?? synced ?? blankNote(handle)) };
    let dirty = !!startNote;
    let saving: Promise<void> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let mode: 'write' | 'read' = startNote || !draft.body ? 'write' : 'read';

    const title = el('input', { class: 'f-title', maxlength: 120, placeholder: 'challenge name', value: draft.title, 'aria-label': 'Challenge name' });
    const cat = el('select', { 'aria-label': 'Category' }, ...CATEGORIES.map((c) => el('option', { value: c }, c)));
    cat.value = draft.category;
    const pts = el('input', { type: 'number', min: 0, max: 100000, step: 1, inputmode: 'numeric', value: draft.points || '', placeholder: '0', 'aria-label': 'Points' });
    const status = el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Status' });
    const who = el('input', { maxlength: 40, placeholder: 'who is on it', value: draft.assignee, 'aria-label': 'Assignee' });
    const mine = el('button', { type: 'button', class: 'btn tiny' }, 'me');
    const flag = el('input', { class: 'f-flag', maxlength: 300, placeholder: 'flag{…}', value: draft.flag, type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Flag' });
    const reveal = el('button', { type: 'button', class: 'btn tiny' }, 'show');
    const copyFlag = el('button', { type: 'button', class: 'btn tiny' }, 'copy');
    const body = el('textarea', { class: 'f-body', placeholder: 'Notes. Markdown works: # headings, - lists, `code`, ``` blocks ```', spellcheck: 'false', 'aria-label': 'Notes' });
    body.value = draft.body;
    const preview = el('div', { class: 'preview' });
    const tabWrite = el('button', { type: 'button', class: 'tab', role: 'tab' }, 'write');
    const tabRead = el('button', { type: 'button', class: 'tab', role: 'tab' }, 'read');
    const info = el('div', { class: 'edited muted' });
    const del = el('button', { type: 'button', class: 'btn danger' }, 'delete');
    const close = el('button', { type: 'button', class: 'btn icon', 'aria-label': 'Close' }, '✕');

    function renderStatus() {
      status.replaceChildren(
        ...STATUSES.map((s) =>
          el(
            'button',
            {
              type: 'button',
              role: 'radio',
              'aria-checked': String(draft.status === s),
              class: `st-${s} ${draft.status === s ? 'on' : ''}`,
              onclick: () => {
                draft.status = s as Status;
                if (s === 'working' && !draft.assignee) {
                  draft.assignee = handle;
                  who.value = handle;
                }
                renderStatus();
                changed(true);
              },
            },
            s,
          ),
        ),
      );
    }

    function renderMode() {
      tabWrite.setAttribute('aria-selected', String(mode === 'write'));
      tabRead.setAttribute('aria-selected', String(mode === 'read'));
      body.hidden = mode !== 'write';
      preview.hidden = mode !== 'read';
      if (mode === 'read') preview.replaceChildren(renderMarkdown(draft.body));
    }

    function renderInfo(text?: string) {
      if (text) info.textContent = text;
      else if (draft.editedBy && draft.editedAt) info.textContent = `last edit by ${draft.editedBy} · ${new Date(draft.editedAt).toLocaleString()}`;
      else info.textContent = 'not saved yet';
    }

    function read() {
      draft = {
        ...draft,
        title: title.value,
        category: cat.value as Category,
        points: Math.max(0, Math.min(100000, Math.round(Number(pts.value) || 0))),
        assignee: who.value.trim(),
        flag: flag.value.trim(),
        body: body.value,
      };
    }

    function changed(now = false) {
      read();
      dirty = true;
      renderInfo('editing…');
      clearTimeout(timer);
      timer = setTimeout(() => void save(), now ? 50 : 700);
    }

    async function save(): Promise<void> {
      if (saving) {
        await saving;
        if (!dirty) return;
      }
      if (!dirty) return;
      clearTimeout(timer);
      read();
      dirty = false;
      const out = { ...draft, editedBy: handle, editedAt: Date.now() };
      setSync('busy');
      saving = board
        .save(id, out, { version: syncedVersion, note: synced })
        .then((r) => {
          synced = r.note;
          syncedVersion = board.notes.get(id)?.version ?? syncedVersion;
          if (r.clashed) {
            toast('A teammate edited this at the same time. Both versions are kept in the notes.');
            draft = { ...r.note };
            if (editor?.id === id) fill();
          }
          renderInfo();
          setSync('ok');
          renderAll();
        })
        .catch((e) => {
          dirty = true;
          setSync('err');
          renderInfo('not saved');
          toast(errorText(e), 'err');
        })
        .finally(() => {
          saving = null;
        });
      await saving;
    }

    function fill() {
      title.value = draft.title;
      cat.value = draft.category;
      pts.value = draft.points ? String(draft.points) : '';
      who.value = draft.assignee;
      flag.value = draft.flag;
      if (document.activeElement !== body) body.value = draft.body;
      renderStatus();
      renderMode();
      renderInfo();
    }

    for (const input of [title, pts, who, flag, body]) input.addEventListener('input', () => changed());
    cat.addEventListener('change', () => changed(true));
    mine.addEventListener('click', () => {
      who.value = handle;
      changed(true);
    });
    reveal.addEventListener('click', () => {
      const hidden = flag.type === 'password';
      flag.type = hidden ? 'text' : 'password';
      reveal.textContent = hidden ? 'hide' : 'show';
    });
    copyFlag.addEventListener('click', () => {
      if (!flag.value) return;
      void navigator.clipboard.writeText(flag.value).then(() => toast('Flag copied'));
    });
    tabWrite.addEventListener('click', () => {
      mode = 'write';
      renderMode();
      body.focus();
    });
    tabRead.addEventListener('click', () => {
      read();
      mode = 'read';
      renderMode();
    });
    del.addEventListener('click', async () => {
      if (!confirm(`Delete “${draft.title || 'untitled'}” for the whole team?`)) return;
      clearTimeout(timer);
      dirty = false;
      try {
        if (board.notes.get(id)) await board.remove(id);
        closeDrawer();
        renderAll();
      } catch (e) {
        toast(errorText(e), 'err');
      }
    });
    close.addEventListener('click', closeDrawer);

    drawer.replaceChildren(
      el(
        'div',
        { class: 'drawer-inner' },
        el('div', { class: 'drawer-head' }, title, close),
        el(
          'div',
          { class: 'fields' },
          el('label', {}, el('span', {}, 'category'), cat),
          el('label', {}, el('span', {}, 'points'), pts),
          el('label', { class: 'wide' }, el('span', {}, 'on it'), el('div', { class: 'row' }, who, mine)),
        ),
        status,
        el('div', { class: 'flagrow' }, el('span', { class: 'flag-label' }, 'flag'), flag, reveal, copyFlag),
        el('div', { class: 'tabs', role: 'tablist' }, tabWrite, tabRead),
        body,
        preview,
        el('div', { class: 'drawer-foot' }, info, del),
      ),
    );
    drawer.classList.add('on');
    drawer.setAttribute('aria-hidden', 'false');
    fill();
    if (!draft.title) title.focus();
    if (startNote) void save();

    editor = {
      id,
      flush: save,
      refresh() {
        // A teammate's change arrived. Take it if we have no unsaved edits.
        const e = board.notes.get(id);
        if (!e?.note) {
          if (e) {
            toast('A teammate deleted this challenge.');
            closeDrawer();
          }
          return;
        }
        if (dirty || saving) return;
        if (e.version <= syncedVersion) return;
        synced = e.note;
        syncedVersion = e.version;
        draft = { ...e.note };
        fill();
      },
    };
    renderGrid();
  }

  // ---------------------------------------------------------------- menu + actions

  const inviteBtn = el('button', { type: 'button', class: 'btn primary' }, 'invite');
  inviteBtn.addEventListener('click', () => {
    const link = location.origin + '/' + toFragment(board.ws);
    void navigator.clipboard.writeText(link).then(
      () => toast('Invite link copied. Anyone with it can read and edit.'),
      () => prompt('Copy the invite link:', link),
    );
  });
  const addBtn = el('button', { type: 'button', class: 'btn add' }, '+ challenge');
  addBtn.addEventListener('click', () => openNote(board.newId(), { ...blankNote(handle), category: filter === 'all' ? 'web' : filter }));

  const menu = el('details', { class: 'menu' });
  const item = (label: string, fn: () => void, cls = '') => el('button', { type: 'button', class: `menu-item ${cls}`, onclick: () => ((menu.open = false), fn()) }, label);
  menu.append(
    el('summary', { class: 'btn', 'aria-label': 'Board menu' }, '⋯'),
    el(
      'div',
      { class: 'menu-list' },
      item('Rename board', renameBoard),
      item('Change my handle', changeHandle),
      item('Download encrypted backup', backup),
      item('Restore from backup', restore),
      item('Rotate key (remove someone)', rotate, 'warn'),
      item('Close board for everyone', closeBoard, 'danger'),
      item('Leave this board', () => ((location.hash = ''), landing())),
    ),
  );

  function renameBoard() {
    const team = prompt('Team name', board.meta.team);
    if (team === null) return;
    const ctf = prompt('CTF name', board.meta.ctf);
    if (ctf === null) return;
    board.saveMeta({ team: team.trim().slice(0, 60), ctf: ctf.trim().slice(0, 80) }).then(renderHeader, (e) => toast(errorText(e), 'err'));
  }

  function changeHandle() {
    const h = prompt('Your handle', handle);
    if (!h?.trim()) return;
    handle = h.trim().slice(0, 40);
    localStorage.setItem(handleKey, handle);
    toast(`You are @${handle}`);
  }

  async function backup() {
    const pass = prompt('Pick a passphrase for the backup (10+ characters). You need it to restore.');
    if (!pass) return;
    if (pass.length < 10) return toast('Use at least 10 characters.', 'err');
    try {
      const file = await exportBackup(board.meta, board.live().map(([, n]) => n), pass);
      const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
      const a = el('a', { href: url, download: `flaghive-${(board.meta.team || 'board').replace(/[^\w-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Encrypted backup downloaded');
    } catch (e) {
      toast(errorText(e), 'err');
    }
  }

  function restore() {
    const input = el('input', { type: 'file', accept: 'application/json,.json' });
    input.addEventListener('change', async () => {
      const f = input.files?.[0];
      if (!f || f.size > 2_000_000) return;
      const pass = prompt('Backup passphrase');
      if (!pass) return;
      try {
        const data = await importBackup(JSON.parse(await f.text()), pass);
        if (!confirm(`Add ${data.notes.length} challenges from the backup to this board?`)) return;
        for (const n of data.notes) await board.save(board.newId(), n);
        renderAll();
        toast(`Restored ${data.notes.length} challenges`);
      } catch (e) {
        toast(e instanceof Error && e.message === 'wrong_passphrase' ? 'Wrong passphrase.' : errorText(e), 'err');
      }
    });
    input.click();
  }

  async function rotate() {
    if (!confirm('Move the team to a new key? Every challenge is re-encrypted into a new board, the old one is wiped, and the old link stops working. Then share the new link only with the people who should stay.')) return;
    try {
      await board.pull();
      const ws = newWorkspace();
      const next = await Board.create(ws, board.meta, fetcher);
      for (const [, n] of board.live()) await next.save(next.newId(), n);
      await board.close();
      history.replaceState(null, '', '/' + toFragment(ws));
      boardView(next, true);
      toast('Done. Copy the new invite link and share it.');
    } catch (e) {
      toast(errorText(e), 'err');
    }
  }

  async function closeBoard() {
    if (!confirm('Close this board for everyone? All challenges are deleted from the server. This can’t be undone.')) return;
    try {
      await board.close();
      closedView();
    } catch (e) {
      toast(errorText(e), 'err');
    }
  }

  // ---------------------------------------------------------------- polling

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failures = 0;
  async function poll() {
    if (stopped) return;
    try {
      const changed = await board.pull();
      failures = 0;
      if (syncState !== 'busy') setSync('ok');
      if (changed.length) {
        renderAll();
        if (editor && changed.includes(editor.id)) editor.refresh();
      }
    } catch (e) {
      failures++;
      if (board.closed) return closedView();
      if (e instanceof ApiError && e.status === 404) return badLink();
      setSync('err');
    }
    const base = document.hidden ? 20000 : 3000;
    pollTimer = setTimeout(() => void poll(), Math.min(60000, base * 2 ** Math.min(failures, 4)));
  }
  const onVisible = () => {
    if (!document.hidden) {
      clearTimeout(pollTimer);
      void poll();
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && openId) closeDrawer();
  };
  document.addEventListener('keydown', onKey);
  stopPolling = () => {
    stopped = true;
    clearTimeout(pollTimer);
    document.removeEventListener('visibilitychange', onVisible);
    document.removeEventListener('keydown', onKey);
  };

  app.replaceChildren(
    el(
      'div',
      { class: 'board' },
      el(
        'header',
        { class: 'top' },
        el('a', { class: 'brand small', href: '/', 'aria-label': 'Flaghive home' }, logo()),
        el('div', { class: 'titles' }, el('div', { class: 'tline' }, titleEl, syncDot), ctfEl),
        el('div', { class: 'actions' }, inviteBtn, menu),
      ),
      el('div', { class: 'bar' }, stats, el('div', { class: 'bar-right' }, search, addBtn)),
      chips,
      grid,
      el('div', { class: 'e2e muted' }, '🔒 end-to-end encrypted · the server only sees ciphertext'),
    ),
    drawer,
  );
  renderAll();
  void poll();
  if (fresh) {
    toast('Board created. Hit “invite” to copy the link for your team.');
    if (!reducedMotion.matches) app.querySelector('.board')?.classList.add('enter');
  }
}

function closedView() {
  stopPolling?.();
  app.replaceChildren(
    el(
      'main',
      { class: 'landing center' },
      el('div', { class: 'panel' }, el('h2', {}, 'This board is closed'), el('p', {}, 'Your team moved to a new key or closed the board. Ask a teammate for the current invite link.'), el('a', { class: 'btn', href: '/' }, 'Back to start')),
    ),
  );
}

function badLink() {
  stopPolling?.();
  app.replaceChildren(
    el(
      'main',
      { class: 'landing center' },
      el('div', { class: 'panel' }, el('h2', {}, 'Can’t open this board'), el('p', {}, 'The board doesn’t exist, it expired after 90 days without use, or the key in the link is wrong. Check you copied the whole link.'), el('a', { class: 'btn', href: '/' }, 'Back to start')),
    ),
  );
}

// ------------------------------------------------------------------ boot

async function route() {
  const ws = parseFragment(location.hash);
  if (!ws) {
    stopPolling?.();
    return landing();
  }
  if (!getHandle()) {
    const h = prompt('Pick a handle so teammates know who edited what:')?.trim();
    localStorage.setItem(handleKey, (h || 'anon').slice(0, 40));
  }
  app.replaceChildren(el('main', { class: 'landing center' }, el('p', { class: 'muted' }, 'Decrypting…')));
  try {
    const board = await Board.open(ws, fetcher);
    await board.pull();
    boardView(board);
  } catch (e) {
    if (e instanceof ApiError && e.status === 410) return closedView();
    if (e instanceof ApiError && (e.status === 404 || e.code === 'wrong_key')) return badLink();
    app.replaceChildren(el('main', { class: 'landing center' }, el('div', { class: 'panel' }, el('p', {}, errorText(e)), el('button', { class: 'btn', onclick: () => void route() }, 'Retry'))));
  }
}

window.addEventListener('hashchange', () => void route());
void route();
