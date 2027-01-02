// Comic shelf: upload HTML comics, keep them in this browser (IndexedDB) and read them offline. No dependencies.
// With a Google client ID configured, comics-sync.js adds sign-in and keeps every device in step through Drive.
// Uploaded HTML is untrusted. It is either parsed inertly with DOMParser or run in a sandboxed iframe without
// allow-same-origin, so its scripts can never reach the library, the novel settings or the rest of the site.
(() => {
  'use strict';

  const app = document.getElementById('app');
  const collator = new Intl.Collator('th', { numeric: true, sensitivity: 'base' });
  const COVER_COLORS = ['#5b3a29', '#2f4a3a', '#2c3e57', '#6b2e2e', '#7a5b2b', '#3d3b4f', '#4a5a3b', '#35505a'];
  const PREFS = { layout: 'strip', dir: 'ltr', width: 'normal', gap: 'none' };
  const DONE_AT = 0.97;

  // ---------- helpers ----------

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

  // Every user-supplied string goes through h() as text or an attribute, never as markup.
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    }
    el.append(...kids.flat().filter(kid => kid != null && kid !== false));
    return el;
  }

  function icon(paths) {
    const t = document.createElement('template');
    t.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
    return t.content.firstChild;
  }
  const ICONS = {
    back: '<path d="M15 18l-6-6 6-6"/>',
    prev: '<path d="M18 18l-7-6 7-6M6 6v12"/>',
    next: '<path d="M6 18l7-6-7-6M18 6v12"/>',
    settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    shrink: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  };

  const fmtSize = bytes => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);
  const clamp01 = n => Math.min(1, Math.max(0, n));
  const go = hash => { location.hash = hash; };

  let toastTimer;
  function toast(message, action) {
    $('.toast')?.remove();
    const el = h('div', { class: `toast${action ? '' : ' is-plain'}`, role: 'status' }, message, action && h('button', { type: 'button', onclick: () => { el.remove(); action.run(); } }, action.label));
    ($('dialog[open]') || document.body).append(el);
    void el.offsetWidth; // commit the hidden state so the transition runs
    el.classList.add('is-shown');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), action ? 8000 : 5000);
  }

  function explain(err) {
    console.error(err);
    if (err?.name === 'QuotaExceededError') return 'พื้นที่ในเบราว์เซอร์เต็ม ลองลบเรื่องที่ไม่อ่านแล้ว หรือเพิ่มทีละน้อยลง';
    if (typeof err?.code === 'string') return err.message; // written for the person already
    return `ทำรายการไม่สำเร็จ: ${err?.message || err}`;
  }

  // Object URLs live as long as the current screen.
  let urls = [];
  const objectUrl = blob => {
    const url = URL.createObjectURL(blob);
    urls.push(url);
    return url;
  };

  // ---------- storage ----------
  // series:   { id, title, cover: Blob?, prefs, addedAt, updatedAt, coverAt, coverHas (which coverAt the blob is) }
  // episodes: { id, seriesId, title, fileName, view, pages, size, warn, addedAt, updatedAt, contentAt, progress, store (what the comic itself saved) }
  // files:    { id (= episode id), dir, html: Blob, assets: { path: Blob } }. Missing while an episode is only in Drive.
  // deleted:  { id, at }, so a sync removes the item everywhere instead of bringing it back

  let dbPromise;
  const openDb = () => (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('comic-shelf', 2);
    req.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion < 1) {
        req.result.createObjectStore('series', { keyPath: 'id' });
        req.result.createObjectStore('episodes', { keyPath: 'id' }).createIndex('series', 'seriesId');
        req.result.createObjectStore('files', { keyPath: 'id' });
      }
      req.result.createObjectStore('deleted', { keyPath: 'id' });
      for (const name of ['series', 'episodes']) {
        req.transaction.objectStore(name).openCursor().onsuccess = ({ target: { result: cursor } }) => {
          if (!cursor) return;
          cursor.update(stamped(name, cursor.value));
          cursor.continue();
        };
      }
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close(); // lets a newer version in another tab upgrade
      resolve(req.result);
    };
    // Stays on screen until the old tab lets go. The page then carries on and draws over it.
    req.onblocked = () => app.replaceChildren(h('p', { class: 'empty', role: 'status' }, 'มีชั้นการ์ตูนเวอร์ชันเก่าเปิดค้างอยู่ในอีกแท็บ ปิดหรือรีเฟรชแท็บนั้น แล้วหน้านี้จะไปต่อเอง'));
    req.onerror = () => reject(req.error);
  }));

  // Fills in the change times that records from the first version, or from its backups, do not have.
  function stamped(name, item) {
    const out = { updatedAt: item.addedAt, ...item };
    if (name === 'episodes') out.contentAt ??= item.addedAt;
    else if (item.cover) {
      out.coverAt ??= item.addedAt;
      out.coverHas ??= out.coverAt;
    }
    return out;
  }

  async function run(stores, mode, work) {
    const conn = await openDb();
    return new Promise((resolve, reject) => {
      const t = conn.transaction(stores, mode);
      const req = work(name => t.objectStore(name));
      t.oncomplete = () => resolve(req?.result);
      t.onabort = () => reject(t.error || new Error('บันทึกไม่สำเร็จ'));
    });
  }

  const byTitle = (a, b) => collator.compare(a.title, b.title);
  const db = {
    all: store => run(store, 'readonly', s => s(store).getAll()),
    get: (store, id) => run(store, 'readonly', s => s(store).get(id)),
    keys: store => run(store, 'readonly', s => s(store).getAllKeys()),
    // Changes only the given fields of the stored record, which a sync may have updated since it was read.
    update: (store, id, fields) => run(store, 'readwrite', s => {
      s(store).get(id).onsuccess = event => { if (event.target.result) s(store).put({ ...event.target.result, ...fields }); };
    }),
    episodesOf: async id => (await run('episodes', 'readonly', s => s('episodes').index('series').getAll(id))).sort(byTitle),
    // Writes everything for one episode together so a full disk never leaves half an episode behind.
    putEpisode: (series, episode, file) => run(['series', 'episodes', 'files', 'deleted'], 'readwrite', s => {
      s('series').put(series);
      s('episodes').put(episode);
      s('files').put(file);
      for (const id of [series.id, episode.id]) s('deleted').delete(id);
    }),
    remove: (episodeIds, seriesId) => run(['series', 'episodes', 'files', 'deleted'], 'readwrite', s => {
      const at = Date.now();
      for (const id of episodeIds) {
        s('episodes').delete(id);
        s('files').delete(id);
        s('deleted').put({ id, at });
      }
      if (seriesId) {
        s('series').delete(seriesId);
        s('deleted').put({ id: seriesId, at });
      }
    }),
  };

  // ---------- reading HTML files ----------

  const dirname = p => p.slice(0, Math.max(0, p.lastIndexOf('/')));
  const basename = p => p.slice(p.lastIndexOf('/') + 1);
  const stem = p => basename(p).replace(/\.[^.]+$/, '');
  const decodePath = value => {
    try { return decodeURIComponent(value).normalize('NFC'); } catch { return value.normalize('NFC'); }
  };

  // Honours <meta charset>, so old Thai pages saved as TIS-620 / windows-874 stay readable.
  async function parseHtml(blob) {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    let label = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1] || 'utf-8';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) label = 'utf-16le';
    else if (/^utf-?16/i.test(label)) label = 'utf-8';
    let text;
    try { text = new TextDecoder(label).decode(buf); } catch { text = new TextDecoder().decode(buf); }
    return new DOMParser().parseFromString(text, 'text/html');
  }

  // Looks up a reference written in the HTML or CSS among the files uploaded with it.
  // Falls back to a unique file name, for images picked without their folder.
  function finder(files) {
    const byName = new Map();
    for (const path of files.keys()) {
      const name = basename(path).toLowerCase();
      byName.set(name, byName.has(name) ? null : path);
    }
    return (dir, ref) => {
      if (!ref || !files.size) return null;
      const full = ref.replace(/^\/\//, 'https://');
      if (files.has(full)) return full;
      if (/^(?:[a-z][a-z\d+.-]*:|#)/i.test(full)) return null;
      const out = dir && !ref.startsWith('/') ? dir.split('/') : [];
      for (const part of decodePath(ref.split(/[?#]/)[0]).split('/')) {
        if (part === '..') out.pop();
        else if (part && part !== '.') out.push(part);
      }
      const path = out.join('/');
      return files.has(path) ? path : byName.get(basename(path).toLowerCase()) ?? null;
    };
  }

  const LAZY_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url', 'data-cdn'];
  const largestInSet = srcset => (srcset || '')
    .split(/,\s+/)
    .map(part => part.trim().split(/\s+/))
    .sort((a, b) => (parseFloat(b[1]) || 0) - (parseFloat(a[1]) || 0))[0]?.[0];

  // Where the real picture of an <img> is: embedded, uploaded alongside, still on the web, or missing.
  // Lazy-loading attributes win over src, because src is then usually a placeholder.
  function sourceOf(img, find, dir) {
    const refs = [...LAZY_ATTRS.map(a => img.getAttribute(a)), largestInSet(img.getAttribute('srcset') || img.getAttribute('data-srcset')), img.getAttribute('src')]
      .map(ref => ref?.trim())
      .filter(Boolean);
    const inline = refs.filter(ref => /^data:image\//i.test(ref)).sort((a, b) => b.length - a.length)[0];
    if (inline?.length > 2000) return { data: inline };
    for (const ref of refs) {
      const path = find(dir, ref);
      if (path) return { path };
    }
    const base = $('base[href]', img.ownerDocument)?.getAttribute('href');
    for (const ref of refs) {
      if (/^data:/i.test(ref)) continue;
      if (/^(?:https?:)?\/\//i.test(ref)) return { url: ref.replace(/^\/\//, 'https://') };
      if (/^https?:/i.test(base || '')) return { url: new URL(ref, base).href };
    }
    if (inline) return { data: inline };
    return refs.length ? { missing: true } : null;
  }

  const measure = src => new Promise(resolve => {
    const img = new Image();
    const timer = setTimeout(() => resolve({ w: 0, h: 0 }), 15000);
    const done = () => {
      clearTimeout(timer);
      resolve({ img, w: img.naturalWidth, h: img.naturalHeight });
    };
    img.referrerPolicy = 'no-referrer';
    img.onload = img.onerror = done;
    img.src = src;
  });

  const dataToBlob = async uri => (await fetch(uri)).blob();
  const blobToData = blob => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  // Images still hosted elsewhere are saved for offline use when that site allows it (CORS).
  async function download(url) {
    try {
      const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000) });
      const blob = res.ok ? await res.blob() : null;
      return blob?.type.startsWith('image/') ? blob : null;
    } catch {
      return null;
    }
  }

  const CSS_URL = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^'")\s]+))\s*\)/gi;

  // Replaces references to uploaded files with data: URIs. The sandboxed frame has an opaque origin and
  // cannot load blob: URLs made by this page. Pass a no-op toUri to only record which files are used.
  async function inlineAssets(doc, dir, files, toUri, used = new Set()) {
    if (!files.size) return used;
    const find = finder(files);
    const cache = new Map();
    const uriFor = (base, ref, depth = 0) => {
      const path = find(base, ref);
      if (!path) return null;
      used.add(path);
      if (!cache.has(path)) {
        cache.set(path, (async () => {
          let blob = files.get(path);
          if (/\.css$/i.test(path)) blob = new Blob([await css(await blob.text(), dirname(path), depth + 1)], { type: 'text/css' });
          return toUri(blob);
        })());
      }
      return cache.get(path);
    };
    async function css(text, base, depth = 0) {
      if (depth > 3) return text;
      const uris = new Map();
      for (const [, a, b, c] of text.matchAll(CSS_URL)) {
        const ref = a ?? b ?? c;
        if (!uris.has(ref) && !/^data:/i.test(ref)) uris.set(ref, await uriFor(base, ref, depth));
      }
      return text.replace(CSS_URL, (whole, a, b, c) => {
        const uri = uris.get(a ?? b ?? c);
        return uri ? `url("${uri}")` : whole;
      });
    }
    for (const img of $$('img', doc)) {
      const { path } = sourceOf(img, find, dir) || {};
      if (path && !find(dir, img.getAttribute('src'))) img.setAttribute('src', await uriFor(dir, path));
    }
    for (const attr of ['src', 'poster', ...LAZY_ATTRS]) {
      for (const el of $$(`[${attr}]`, doc)) {
        const uri = await uriFor(dir, el.getAttribute(attr));
        if (uri) el.setAttribute(attr, uri);
      }
    }
    for (const el of $$('link[href], image[href], use[href]', doc)) {
      const uri = await uriFor(dir, el.getAttribute('href'));
      if (uri) el.setAttribute('href', uri);
    }
    for (const el of $$('[srcset]', doc)) {
      const uri = await uriFor(dir, largestInSet(el.getAttribute('srcset')));
      if (uri) el.setAttribute('srcset', uri);
    }
    for (const el of $$('[style*="url("]', doc)) el.setAttribute('style', await css(el.getAttribute('style'), dir));
    for (const el of $$('style', doc)) el.textContent = await css(el.textContent, dir);
    return used;
  }

  function textIn(root) {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let out = '';
    while (walker.nextNode()) {
      if (!walker.currentNode.parentElement?.closest('script, style, noscript, template')) out += walker.currentNode.data;
    }
    return out;
  }

  // Finds the comic pages in a file and decides how to open it. Extracting pictures drops any text laid over them,
  // so that is the default only when the area holding the pictures has practically no text of its own.
  async function analyse(file, path, uploads) {
    const doc = await parseHtml(file);
    const dir = dirname(path);
    const find = finder(uploads);
    const assets = {};
    const images = $$('img', doc)
      .map((el, i) => ({ el, i, source: el.closest('noscript') ? null : sourceOf(el, find, dir) }))
      .filter(item => item.source);
    let missing = images.filter(item => item.source.missing).length;
    let coverBlob = null;

    const queue = images.filter(item => !item.source.missing);
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const { data, path: local, url } = item.source;
        item.blob = data ? await dataToBlob(data).catch(() => null) : local ? uploads.get(local) : await download(url);
        if (url && item.blob) assets[url] = item.blob;
        const src = item.blob ? URL.createObjectURL(item.blob) : url;
        const size = src ? await measure(src) : { w: 0, h: 0 };
        if (item.blob) URL.revokeObjectURL(src);
        Object.assign(item, { w: size.w, h: size.h });
        if (!item.w) missing++;
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));

    // Drop icons, banners and thumbnails: anything much narrower than the typical picture, weighted by area.
    const big = images.filter(item => item.w >= 200 && item.h >= 60).sort((a, b) => a.w - b.w);
    const total = big.reduce((sum, item) => sum + item.w * item.h, 0);
    let seen = 0;
    const typical = big.find(item => (seen += item.w * item.h) >= total / 2)?.w ?? 0;
    const kept = big.filter(item => item.w >= typical * 0.6).sort((a, b) => a.i - b.i);

    let view = 'original';
    if (kept.length) {
      let area = kept[0].el.parentElement;
      while (!kept.every(item => area.contains(item.el))) area = area.parentElement;
      const own = textIn(area).replace(/(?:หน้าที่|หน้า|page|p\.)?\s*\d+(?:\s*\/\s*\d+)?/gi, '').replace(/[\s\p{P}]/gu, '');
      if (own.length <= kept.length * 3 && !$('svg, canvas, video, iframe', area)) view = 'pages';
      coverBlob = kept.find(item => item.blob)?.blob ?? null;
    }

    const pages = kept.map(({ i, w, h: height, source, blob }) => {
      if (source.data) return { w, h: height, i };
      if (source.path) return { w, h: height, path: source.path };
      return blob ? { w, h: height, path: source.url } : { w, h: height, url: source.url };
    });

    for (const used of await inlineAssets(doc, dir, uploads, async () => 'data:,')) assets[used] = uploads.get(used);
    for (const page of pages) if (page.path && uploads.has(page.path)) assets[page.path] = uploads.get(page.path);

    const name = stem(path).replace(/_+/g, ' ').trim();
    const title = /^(?:index|default)$/i.test(name) ? basename(dir) || doc.title.trim() || name : name;
    const size = Object.values(assets).reduce((sum, blob) => sum + blob.size, file.size);
    return {
      title, docTitle: doc.title.trim(), fileName: basename(path), dir, html: file, assets, pages, view, size, coverBlob,
      warn: { missing, remote: pages.filter(page => page.url).length },
    };
  }

  async function makeCover(blob) {
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    try {
      const { img, w, h: height } = await measure(url);
      if (!w) return null;
      const canvas = h('canvas', { width: 480, height: 720 });
      const ctx = canvas.getContext('2d');
      const scale = Math.max(480 / w, 720 / height);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 480, 720);
      ctx.drawImage(img, (480 - w * scale) / 2, 0, w * scale, height * scale);
      return await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    } catch {
      return null; // some browsers refuse to export canvases that hold an SVG
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Whether a story has no cover of its own yet, only the first picture of the episode it was added with.
  // That picture carries the time the episode was added. A cover chosen later, by hand or from Image Grabber, has a time of its own.
  const isStandIn = (series, episodes) => !series.coverAt || series.coverAt === series.addedAt || episodes.some(ep => ep.addedAt === series.coverAt);
  const sameBytes = async (a, b) => {
    if (a.size !== b.size) return false;
    const [x, y] = (await Promise.all([a.arrayBuffer(), b.arrayBuffer()])).map(buf => new Uint8Array(buf));
    return x.every((byte, i) => byte === y[i]);
  };
  const setCover = (id, cover, at = Date.now()) => db.update('series', id, { cover, coverAt: at, coverHas: at });

  // ---------- adding comics ----------

  const fromInput = input => Array.from(input.files, file => ({ path: (file.webkitRelativePath || file.name).normalize('NFC'), file }));

  async function fromDrop(transfer) {
    const entries = Array.from(transfer.items, item => item.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) return Array.from(transfer.files, file => ({ path: file.name.normalize('NFC'), file }));
    const out = [];
    const walk = async (entry, prefix) => {
      const path = (prefix + entry.name).normalize('NFC');
      if (entry.isFile) {
        out.push({ path, file: await new Promise((resolve, reject) => entry.file(resolve, reject)) });
        return;
      }
      const reader = entry.createReader();
      for (;;) { // readEntries returns at most 100 entries per call
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) return;
        for (const child of batch) await walk(child, `${path}/`);
      }
    };
    for (const entry of entries) await walk(entry, '');
    return out;
  }

  const EPISODE_TAIL = /[\s._#-]*(?:ตอนที่|ตอน|บทที่|บท|เล่มที่|เล่ม|chapter|chap|ch|episode|ep|volume|vol)?[\s._#-]*[\d๐-๙]*[\s._#-]*$/i;

  function guessSeries(drafts, paths) {
    const tops = new Set(paths.map(p => (p.includes('/') ? p.split('/')[0] : '')));
    if (tops.size === 1 && !tops.has('')) return [...tops][0];
    let prefix = drafts[0].title;
    for (const { title } of drafts) while (!title.startsWith(prefix)) prefix = prefix.slice(0, -1);
    return prefix.replace(EPISODE_TAIL, '').trim() || drafts[0].docTitle.replace(EPISODE_TAIL, '').trim() || drafts[0].title;
  }

  // What is left of a title without the story's name, brackets and doubled spaces: "Story  (ตอน 3-4)" and "ตอน 3-4" name the same episode.
  const episodeKey = (title, story) => {
    const flat = text => text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
    const text = flat(title), name = flat(story);
    return (text.startsWith(name) ? text.slice(name.length) : text).replace(/^[\s\-–:|(\[]+|[\s)\]]+$/g, '');
  };

  // The titles to save the files under. A file whose episode is already in the story takes that episode's exact title, so it replaces the episode.
  // When two files or two episodes could be meant, the file keeps its own title.
  function matchTitles(titles, story, episodes) {
    const keys = titles.map(title => episodeKey(title, story));
    return titles.map((title, i) => {
      if (!keys[i] || episodes.some(ep => ep.title === title) || keys.indexOf(keys[i]) !== keys.lastIndexOf(keys[i])) return title;
      const same = episodes.filter(ep => episodeKey(ep.title, story) === keys[i]);
      return same.length === 1 ? same[0].title : title;
    });
  }

  const describe = draft => {
    const parts = [draft.view === 'pages' ? `รูป ${draft.pages.length} หน้า` : 'แสดงตามไฟล์ต้นฉบับ', fmtSize(draft.size)];
    const warns = [];
    if (draft.warn.missing) warns.push(`หารูปไม่เจอ ${draft.warn.missing} รูป ถ้าไฟล์นี้มีโฟลเดอร์รูปคู่กัน ให้เลือกทั้งโฟลเดอร์`);
    if (draft.warn.remote) warns.push(`รูป ${draft.warn.remote} หน้ายังอยู่บนเว็บต้นทาง ต้องต่อเน็ตตอนอ่าน`);
    return [h('span', { class: 'meta' }, parts.join(' · ')), ...warns.map(text => h('span', { class: 'warn' }, text))];
  };

  let importing = false;
  // offer: { series, onsaved } when another program suggests the names. An item may carry its own title.
  async function addComics(items, series = null, offer = {}) {
    if (importing) return;
    const visible = items.filter(({ path }) => !path.split('/').some(part => part.startsWith('.') || part === '__MACOSX'));
    // Skip HTML inside "xxx_files" folders: those are frames and ads saved together with a page.
    const sources = visible
      .filter(({ path }) => /\.x?html?$/i.test(path) && !/(?:_files|\.files)$/i.test(dirname(path)))
      .sort((a, b) => collator.compare(a.path, b.path));
    if (!sources.length) return toast('ไม่เจอไฟล์ .html ในที่เลือกมา');
    importing = true;

    const uploads = new Map(visible.filter(item => !sources.includes(item)).map(item => [item.path, item.file]));
    const status = h('p', { class: 'meta', 'aria-live': 'polite' }, 'กำลังอ่านไฟล์');
    const dialog = h('dialog', { class: 'cdialog', 'aria-label': 'เพิ่มการ์ตูน' }, h('h2', {}, 'เพิ่มการ์ตูน'), status);
    dialog.addEventListener('close', () => {
      dialog.remove();
      importing = false;
    });
    document.body.append(dialog);
    dialog.showModal();

    try {
      const drafts = [];
      for (const [i, { path, file, title }] of sources.entries()) {
        status.textContent = `กำลังอ่านไฟล์ ${i + 1} จาก ${sources.length}`;
        const draft = await analyse(file, path, uploads);
        drafts.push(title ? { ...draft, title } : draft);
        if (!dialog.open) return;
      }
      const all = (await db.all('series')).sort(byTitle);
      const nameInput = h('input', { type: 'text', required: true, list: 'series-names', value: series?.title ?? (offer.series || guessSeries(drafts, sources.map(s => s.path))), autocomplete: 'off' });
      const rows = drafts.map(draft => {
        const input = h('input', { type: 'text', required: true, value: draft.title, 'aria-label': 'ชื่อตอน', autocomplete: 'off' });
        const note = h('span', { class: 'meta' });
        const row = { draft, input, note, typed: false, el: h('li', {}, input, ...describe(draft), note) };
        input.addEventListener('input', () => { row.typed = true; matchRows(); });
        return row;
      });
      const episodesOf = new Map(await Promise.all(all.map(async s => [s, await db.episodesOf(s.id)])));
      // Titles the person typed stay as typed.
      const matchRows = () => {
        const story = all.find(s => collator.compare(s.title, nameInput.value.trim()) === 0);
        const episodes = story ? episodesOf.get(story) : [];
        const titles = matchTitles(rows.map(row => row.draft.title), story?.title ?? '', episodes);
        for (const [i, row] of rows.entries()) {
          if (!row.typed) row.input.value = titles[i];
          row.note.textContent = !story ? '' : episodes.some(ep => ep.title === row.input.value.trim()) ? 'แทนที่ตอนเดิม' : 'ตอนใหม่';
        }
      };
      nameInput.addEventListener('input', matchRows);
      matchRows();
      const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, `เพิ่ม ${drafts.length} ตอน`);
      const form = h('form', {
        onsubmit: async event => {
          event.preventDefault();
          submit.disabled = true;
          try {
            const saved = await saveDrafts(rows.map(row => ({ ...row.draft, title: row.input.value.trim() || row.draft.title })), nameInput.value.trim(), (n, count) => { submit.textContent = `กำลังบันทึก ${n}/${count}`; });
            offer.onsaved?.(saved);
            dialog.close();
            if (location.hash === `#/s/${saved}`) route();
            else go(`#/s/${saved}`);
          } catch (err) {
            submit.disabled = false;
            submit.textContent = 'ลองอีกครั้ง';
            toast(explain(err));
          }
        },
      },
        h('label', { class: 'field' }, 'ชื่อเรื่อง', nameInput),
        h('datalist', { id: 'series-names' }, all.map(s => h('option', { value: s.title }))),
        h('p', { class: 'meta' }, 'ถ้าชื่อเรื่องตรงกับที่มีอยู่ ตอนใหม่จะต่อเข้าเรื่องเดิม และตอนที่มีอยู่แล้วจะแทนที่ไฟล์เดิม'),
        h('ol', { class: 'draft-list' }, rows.map(row => row.el)),
        h('div', { class: 'actions' }, submit, h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => dialog.close() }, 'ยกเลิก')),
      );
      status.replaceWith(form);
      nameInput.focus();
    } catch (err) {
      dialog.close();
      toast(explain(err));
    }
  }

  async function saveDrafts(drafts, seriesTitle, onStep) {
    const name = seriesTitle || drafts[0].title;
    let series = (await db.all('series')).find(s => collator.compare(s.title, name) === 0);
    const now = Date.now();
    series ??= { id: crypto.randomUUID(), title: name, cover: null, prefs: { ...PREFS }, addedAt: now, updatedAt: now };
    const existing = new Map((await db.episodesOf(series.id)).map(ep => [ep.title, ep]));
    for (const [i, draft] of drafts.entries()) {
      onStep(i + 1, drafts.length);
      if (!series.cover && !series.coverAt) {
        series.cover = await makeCover(draft.coverBlob);
        if (series.cover) series.coverAt = series.coverHas = now;
      }
      const old = existing.get(draft.title);
      const episode = {
        id: old?.id ?? crypto.randomUUID(), seriesId: series.id, title: draft.title, fileName: draft.fileName,
        view: draft.view, pages: draft.pages, size: draft.size, warn: draft.warn,
        addedAt: old?.addedAt ?? now, updatedAt: now, contentAt: now, progress: old?.progress ?? null, store: old?.store,
      };
      await db.putEpisode(series, episode, { id: episode.id, dir: draft.dir, html: draft.html, assets: draft.assets });
      existing.set(draft.title, episode);
    }
    navigator.storage?.persist?.(); // asks the browser not to clear the library when disk space runs low
    changed();
    return series.id;
  }

  // ---------- from Image Grabber ----------
  // The Mac app opens #/from/<port>/<key> and offers its finished files on this computer's own address (127.0.0.1).
  // Only that address is ever contacted, and nothing is added before the person confirms it in the usual dialog.

  const blockedByBrowser = async () => {
    for (const name of ['loopback-network', 'local-network-access']) {
      try { return (await navigator.permissions.query({ name })).state === 'denied'; } catch { /* this browser does not know the name */ }
    }
    return false;
  };

  let receiving = false;
  async function receive(port, key, showNote) {
    if (receiving || importing) return;
    receiving = true;
    const leaveRoute = () => { history.replaceState(null, '', '#/'); route(); };
    try {
      if (!/^\d{2,5}$/.test(port) || !/^[\w-]{20,100}$/.test(key)) throw Object.assign(new Error('ลิงก์จากแอปไม่ถูกต้อง กดส่งจากแอปใหม่อีกครั้ง'), { code: 'link' });
      const base = `http://127.0.0.1:${Number(port)}/${key}/`;
      const get = async (path, options) => {
        const res = await fetch(base + path, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', ...options }).catch(async () => {
          throw Object.assign(new Error(await blockedByBrowser()
            ? 'เบราว์เซอร์ไม่ให้เว็บนี้รับไฟล์จากเครื่องนี้ กดไอคอนหน้า URL แล้วอนุญาตเรื่องเครือข่ายหรือแอปในเครื่อง จากนั้นกดส่งจากแอปใหม่'
            : 'รับไฟล์จากแอปไม่ได้ ใช้ Chrome บน Mac เครื่องเดียวกับแอป เปิดแอปทิ้งไว้ แล้วกดส่งใหม่'), { code: 'app' });
        });
        if (!res.ok) throw Object.assign(new Error('แอปหยุดส่งแล้ว กดส่งจากแอปใหม่อีกครั้ง'), { code: 'app', status: res.status });
        return res;
      };
      // The app looks the cover up on the sites it knows when it is asked for one. null: there is none to be found.
      const coverFor = async title => {
        try {
          return await makeCover(await (await get(`cover/${encodeURIComponent(title)}`)).blob());
        } catch (err) {
          if (err.status === 404) return null;
          throw err;
        }
      };
      const done = () => get('done', { method: 'POST' }).catch(() => {});
      showNote('กำลังติดต่อแอป Image Grabber ถ้าเบราว์เซอร์ถาม ให้กดอนุญาต');
      const list = await (await get('list')).json();
      if (list.credit) {
        sync?.keepCredit(list.credit);
        changed();
      }
      if (list.covers === 'all') {
        leaveRoute();
        return await chooseCovers(coverFor, done);
      }
      if (!list.files.length) { // nothing but the credit was sent
        await get('done', { method: 'POST' });
        leaveRoute();
        return toast('อัปเดตยอดเครดิต Claude แล้ว');
      }
      const items = [];
      for (const [i, { name, title }] of list.files.entries()) {
        showNote(`กำลังรับจากแอป ${i + 1}/${list.files.length}`);
        const blob = await (await get(`file/${i}`)).blob();
        items.push({ path: String(name).replace(/[\\/]/g, ' '), title: String(title || ''), file: new File([blob], String(name), { type: 'text/html' }) });
      }
      leaveRoute();
      const onsaved = async id => {
        if (list.covers) await realCover(id, coverFor).catch(err => console.warn('no cover from the app', err)); // the episodes are in already, the cover may follow
        done();
      };
      await addComics(items, null, { series: String(list.series || ''), onsaved });
    } catch (err) {
      leaveRoute();
      toast(explain(err));
    } finally {
      receiving = false;
    }
  }

  // Puts the real cover in place of the first picture. A cover that was chosen before stays.
  async function realCover(id, coverFor) {
    const [series, episodes] = await Promise.all([db.get('series', id), db.episodesOf(id)]);
    if (!series || !isStandIn(series, episodes)) return;
    const cover = await coverFor(series.title);
    const still = cover && await db.get('series', id);
    if (!still || still.coverAt !== series.coverAt) return; // changed by hand in the meantime
    await setCover(id, cover);
    changed();
    if (['#/', `#/s/${id}`].includes(location.hash || '#/') && !$('dialog[open]')) route();
  }

  // Shows the cover each story has next to the one the app found. Only what is ticked is replaced.
  async function chooseCovers(coverFor, done) {
    const all = (await db.all('series')).sort(byTitle);
    if (!all.length) return toast('ยังไม่มีการ์ตูนบนชั้น');
    importing = true;
    const own = [];
    const picture = blob => {
      const url = URL.createObjectURL(blob);
      own.push(url);
      return h('img', { class: 'cover', src: url, alt: '', width: 480, height: 720 });
    };
    const status = h('p', { class: 'meta', 'aria-live': 'polite' }, `กำลังหาปกจริง 0 จาก ${all.length} เรื่อง`);
    const grid = h('ul', { class: 'cover-list' });
    const submit = h('button', { class: 'btn btn-primary', type: 'submit', disabled: true }, 'ใช้ปกที่เลือก');
    const ticked = () => rows.filter(row => row.cover && row.box.checked);
    const rows = [];
    let looking = true;
    const count = () => {
      const n = ticked().length;
      submit.textContent = n ? `ใช้ปกที่เลือก ${n} เรื่อง` : 'ใช้ปกที่เลือก';
      submit.disabled = looking || !n;
    };
    const dialog = h('dialog', { class: 'cdialog', 'aria-label': 'อัปเดตปก' },
      h('h2', {}, 'อัปเดตปก'), status,
      h('form', {
        onsubmit: async event => {
          event.preventDefault();
          submit.disabled = true;
          try {
            const chosen = ticked();
            for (const row of chosen) await setCover(row.series.id, row.cover);
            changed();
            done();
            dialog.close();
            toast(`เปลี่ยนปกแล้ว ${chosen.length} เรื่อง`);
            route();
          } catch (err) {
            count();
            toast(explain(err));
          }
        },
      }, grid, h('div', { class: 'actions' }, submit, h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => dialog.close() }, 'ยกเลิก'))));
    dialog.addEventListener('close', () => {
      dialog.remove();
      own.forEach(url => URL.revokeObjectURL(url));
      importing = false;
    });
    document.body.append(dialog);
    dialog.showModal();

    try {
      const queue = [...all];
      const missed = [];
      let seen = 0;
      let already = 0;
      const worker = async () => {
        for (let series = queue.shift(); series && dialog.open; series = queue.shift()) {
          const cover = await coverFor(series.title);
          if (!dialog.open) return;
          status.textContent = `กำลังหาปกจริง ${++seen} จาก ${all.length} เรื่อง`;
          if (!cover) {
            missed.push(series);
            continue;
          }
          if (series.cover && await sameBytes(series.cover, cover)) {
            already++;
            continue;
          }
          const standIn = isStandIn(series, await db.episodesOf(series.id));
          const box = h('input', { type: 'checkbox', checked: standIn, onchange: count });
          const row = { series, cover, box, el: h('li', {}, h('label', {},
            h('span', { class: 'cover-pair' },
              h('span', { class: 'book' }, series.cover ? picture(series.cover) : coverOf(series)),
              h('span', { class: 'cover-arrow', 'aria-hidden': 'true' }),
              h('span', { class: 'book' }, picture(cover))),
            h('span', { class: 'cover-pick' }, box, h('span', {}, series.title, !standIn && h('span', { class: 'meta' }, 'เคยเปลี่ยนปกแล้ว'))))) };
          rows.push(row);
          rows.sort((a, b) => byTitle(a.series, b.series));
          grid.insertBefore(row.el, rows[rows.indexOf(row) + 1]?.el ?? null);
          count();
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!dialog.open) return;
      looking = false;
      count();
      status.textContent = [
        rows.length > 0 && 'ซ้ายคือปกตอนนี้ ขวาคือปกจริงที่หาเจอ ติ๊กเรื่องที่จะเปลี่ยน',
        already > 0 && `ใช้ปกจริงอยู่แล้ว ${already} เรื่อง`,
        !rows.length && !already && 'หาปกจริงไม่เจอเลย',
      ].filter(Boolean).join(' · ');
      if (missed.length && rows.length + already) status.after(h('p', { class: 'warn' }, `หาปกไม่เจอ ${missed.length} เรื่อง: ${missed.sort(byTitle).map(s => s.title).join(', ')}`));
    } catch (err) {
      dialog.close();
      throw err;
    }
  }

  // ---------- backup ----------
  // Layout: 12-byte magic, uint32 manifest length, manifest JSON, then every blob back to back.
  // Blobs are only referenced, never read into memory, so a large library does not exhaust the tab.

  const MAGIC = 'COMICSHELF1\n';

  function pack({ series, episodes, files }) {
    const chunks = [];
    let offset = 0;
    const ref = blob => {
      if (!blob) return null;
      chunks.push(blob);
      const out = { at: offset, size: blob.size, type: blob.type };
      offset += blob.size;
      return out;
    };
    const manifest = new TextEncoder().encode(JSON.stringify({
      series: series.map(s => ({ ...s, cover: ref(s.cover) })),
      episodes,
      files: files.map(f => ({ ...f, html: ref(f.html), assets: Object.entries(f.assets).map(([path, blob]) => [path, ref(blob)]) })),
    }));
    return new Blob([MAGIC, new Uint32Array([manifest.length]), manifest, ...chunks]);
  }

  async function exportLibrary() {
    const [series, episodes, files] = await Promise.all([db.all('series'), db.all('episodes'), db.all('files')]);
    const here = new Set(files.map(f => f.id));
    const url = URL.createObjectURL(pack({ series, episodes: episodes.filter(ep => here.has(ep.id)), files }));
    h('a', { href: url, download: `comics-${new Date().toISOString().slice(0, 10)}.comicshelf` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function unpack(file) {
    const start = MAGIC.length + 4;
    if (await file.slice(0, MAGIC.length).text() !== MAGIC) throw new Error('ไฟล์นี้ไม่ใช่ไฟล์สำรองของชั้นการ์ตูน');
    const [length] = new Uint32Array(await file.slice(MAGIC.length, start).arrayBuffer());
    const manifest = JSON.parse(await file.slice(start, start + length).text());
    const base = start + length;
    const last = [...manifest.series.map(s => s.cover), ...manifest.files.flatMap(f => [f.html, ...f.assets.map(a => a[1])])]
      .reduce((max, r) => Math.max(max, r ? r.at + r.size : 0), 0);
    if (base + last > file.size) throw new Error('ไฟล์สำรองไม่ครบ อาจดาวน์โหลดมาไม่สมบูรณ์');
    const blob = r => (r ? file.slice(base + r.at, base + r.at + r.size, r.type) : null);
    return {
      series: manifest.series.map(s => ({ ...s, cover: blob(s.cover) })),
      episodes: manifest.episodes,
      files: manifest.files.map(f => ({ ...f, html: blob(f.html), assets: Object.fromEntries(f.assets.map(([path, r]) => [path, blob(r)])) })),
    };
  }

  async function importLibrary(file) {
    const { series, episodes, files } = await unpack(file);
    const updatedAt = Date.now(); // newer than any deletion, so restoring wins over it
    const seriesById = new Map(series.map(s => [s.id, { ...stamped('series', s), updatedAt }]));
    const fileById = new Map(files.map(f => [f.id, f]));
    for (const ep of episodes) await db.putEpisode(seriesById.get(ep.seriesId), { ...stamped('episodes', ep), updatedAt }, fileById.get(ep.id));
    navigator.storage?.persist?.();
    changed();
    return episodes.length;
  }

  // ---------- shared pieces ----------

  function picker({ folder = false, accept, onpick }) {
    const input = h('input', { type: 'file', hidden: true, multiple: !accept, accept: folder ? null : accept || '.html,.htm,.xhtml,text/html', webkitdirectory: folder, onchange: () => { onpick(fromInput(input)); input.value = ''; } });
    return input;
  }

  function uploadButtons(series = null) {
    const files = picker({ onpick: items => addComics(items, series) });
    const folder = picker({ folder: true, onpick: items => addComics(items, series) });
    return h('div', { class: 'actions' },
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => files.click() }, series ? 'เพิ่มตอน' : 'เลือกไฟล์ HTML'),
      'webkitdirectory' in folder && h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => folder.click() }, 'เลือกทั้งโฟลเดอร์'),
      files, folder);
  }

  function coverOf(series) {
    if (series.cover) return h('img', { class: 'cover', src: objectUrl(series.cover), alt: '', width: 480, height: 720 });
    const seed = Array.from(series.title).reduce((sum, c) => (sum * 31 + c.codePointAt(0)) >>> 0, 7);
    return h('span', { class: 'cover cover-generated', style: `--cover-bg: ${COVER_COLORS[seed % COVER_COLORS.length]}` },
      h('span', { class: 'cover-title' }, series.title), h('span', { class: 'cover-rule' }));
  }

  const latestOf = episodes => episodes.filter(ep => ep.progress).sort((a, b) => b.progress.at - a.progress.at)[0];
  // The episode to open next: the one in progress, or the one after the last finished episode.
  function resumeOf(episodes) {
    const last = latestOf(episodes);
    if (!last) return episodes[0];
    return last.progress.done ? episodes[episodes.indexOf(last) + 1] ?? last : last;
  }

  // ---------- library ----------

  async function libraryView() {
    const [allSeries, allEpisodes] = await Promise.all([db.all('series'), db.all('episodes')]);
    const groups = allSeries.map(series => {
      const episodes = allEpisodes.filter(ep => ep.seriesId === series.id).sort(byTitle);
      const latest = Math.max(series.addedAt, ...episodes.map(ep => Math.max(ep.addedAt, ep.progress?.at ?? 0)));
      return { series, episodes, latest };
    }).filter(g => g.episodes.length).sort((a, b) => b.latest - a.latest);

    const recent = latestOf(allEpisodes);
    const group = recent && groups.find(g => g.series.id === recent.seriesId);
    const resume = group && resumeOf(group.episodes);
    const showResume = resume && !resume.progress?.done;

    return h('div', { class: 'wrap' },
      h('section', { class: 'chero' },
        h('h1', { class: 'hero-title' }, 'ชั้นการ์ตูน'),
        h('p', { class: 'hero-tagline' }, 'ลากไฟล์ HTML มาวางตรงไหนก็ได้ แล้วเปิดอ่านได้เลย'),
        uploadButtons(),
        sync ? [syncLine(), creditLine()] : h('p', { class: 'meta' }, 'ไฟล์เก็บอยู่ในเบราว์เซอร์นี้เท่านั้น ไม่ได้ส่งขึ้นเซิร์ฟเวอร์')),
      showResume && h('a', { class: 'continue-card', href: `#/r/${resume.id}` },
        h('span', { class: 'continue-kicker' }, 'อ่านต่อจากที่ค้างไว้'),
        h('span', { class: 'continue-title' }, group.series.title),
        h('span', { class: 'continue-sub' }, resume.title),
        h('span', { class: 'meter' }, h('i', { style: `transform: scaleX(${resume.progress?.ratio ?? 0})` }))),
      groups.length > 0 && h('section', {},
        h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, 'เรื่องทั้งหมด'), h('span', { class: 'section-count' }, `${groups.length} เรื่อง`)),
        h('div', { class: 'comic-grid' }, groups.map(({ series, episodes }) => {
          const done = episodes.filter(ep => ep.progress?.done).length;
          return h('a', { class: 'comic-card', href: `#/s/${series.id}` },
            h('span', { class: 'book' }, coverOf(series)),
            h('span', { class: 'comic-card-title' }, series.title),
            h('span', { class: 'meta' }, `${episodes.length} ตอน${done ? ` · อ่านแล้ว ${done}` : ''}`));
        }))),
      libraryTools(allEpisodes));
  }

  function libraryTools(episodes) {
    const restore = picker({
      accept: '.comicshelf',
      onpick: async ([item]) => {
        if (!item) return;
        toast('กำลังกู้คืน');
        try {
          const count = await importLibrary(item.file);
          await route();
          toast(`กู้คืนแล้ว ${count} ตอน`);
        } catch (err) { toast(explain(err)); }
      },
    });
    const used = episodes.reduce((sum, ep) => sum + ep.size, 0);
    if (sync) {
      return h('section', { class: 'library-tools' },
        h('p', {}, `เข้าสู่ระบบด้วย ${sync.account.email} การ์ตูนทั้งหมด ${fmtSize(used)} เก็บอยู่ในโฟลเดอร์ "${DRIVE_FOLDER}" ใน Google Drive ของบัญชีนี้`),
        h('div', { class: 'tool-row' },
          episodes.length > 0 && h('button', { class: 'text-btn', type: 'button', onclick: () => exportLibrary().catch(err => toast(explain(err))) }, 'สำรองตอนที่อยู่ในเครื่อง'),
          h('button', { class: 'text-btn', type: 'button', onclick: () => restore.click() }, 'กู้คืนจากไฟล์สำรอง'),
          h('button', { class: 'text-btn is-danger', type: 'button', onclick: leave }, 'ออกจากระบบ'), restore));
    }
    return h('section', { class: 'library-tools' },
      episodes.length > 0 && h('p', {}, `ใช้พื้นที่ ${fmtSize(used)} ถ้าล้างข้อมูลเบราว์เซอร์ การ์ตูนจะหายไปด้วย ควรสำรองไว้เป็นระยะ และใช้ไฟล์สำรองย้ายไปเครื่องอื่นได้`),
      h('div', { class: 'tool-row' },
        episodes.length > 0 && h('button', { class: 'text-btn', type: 'button', onclick: () => exportLibrary().catch(err => toast(explain(err))) }, 'สำรองข้อมูล'),
        h('button', { class: 'text-btn', type: 'button', onclick: () => restore.click() }, 'กู้คืนจากไฟล์สำรอง'), restore));
  }

  // ---------- series ----------

  let managing = false;

  async function seriesView(id) {
    const [series, episodes, here] = await Promise.all([db.get('series', id), db.episodesOf(id), db.keys('files').then(keys => new Set(keys))]);
    if (!series) return go('#/');
    const resume = resumeOf(episodes);
    const started = Boolean(latestOf(episodes));
    const coverInput = picker({
      accept: 'image/*',
      onpick: async ([item]) => {
        const cover = item && await makeCover(item.file);
        if (!cover) return toast('เปิดรูปนี้ไม่ได้');
        await setCover(id, cover);
        changed();
        route();
      },
    });

    const everywhere = sync ? 'ออกจากทุกเครื่องและจาก Google Drive' : 'ออกจากเครื่องนี้';

    const renameSeries = async () => {
      const title = prompt('ชื่อเรื่อง', series.title)?.trim();
      if (!title || title === series.title) return;
      await db.update('series', id, { title, updatedAt: Date.now() });
      changed();
      route();
    };
    const removeSeries = async () => {
      if (!confirm(`ลบ "${series.title}" ทั้งเรื่อง (${episodes.length} ตอน) ${everywhere}?`)) return;
      await db.remove(episodes.map(ep => ep.id), series.id);
      changed();
      managing = false;
      go('#/');
    };
    const renameEpisode = async ep => {
      const title = prompt('ชื่อตอน (ระบบเรียงตอนตามชื่อ)', ep.title)?.trim();
      if (!title || title === ep.title) return;
      await db.update('episodes', ep.id, { title, updatedAt: Date.now() });
      changed();
      route();
    };
    const removeEpisode = async ep => {
      if (!confirm(`ลบ "${ep.title}" ${everywhere}?`)) return;
      const lastOne = episodes.length === 1;
      await db.remove([ep.id], lastOne && series.id);
      changed();
      if (lastOne) go('#/');
      else route();
    };

    const missing = episodes.filter(ep => !here.has(ep.id));
    const fetchAll = async event => {
      const btn = event.currentTarget;
      btn.disabled = true;
      try {
        for (const [i, ep] of missing.entries()) {
          btn.textContent = `กำลังโหลด ${i + 1}/${missing.length}`;
          const { saveError } = await sync.download(ep.id);
          if (saveError) throw saveError;
        }
      } catch (err) { toast(explain(err)); }
      if (location.hash === `#/s/${id}`) route();
    };

    const status = ep => {
      if (ep.progress?.done) return h('span', { class: 'ep-state is-done' }, 'อ่านแล้ว');
      if (ep.progress?.ratio > 0) return h('span', { class: 'ep-state' }, `${Math.round(ep.progress.ratio * 100)}%`);
      return ep.progress ? h('span', { class: 'ep-state' }, 'กำลังอ่าน') : null;
    };

    return h('div', { class: 'wrap is-narrow' },
      h('section', { class: 'series-head' },
        h('span', { class: 'book' }, coverOf(series)),
        h('div', {},
          h('h1', {}, series.title),
          h('p', { class: 'meta' }, `${episodes.length} ตอน · ${fmtSize(episodes.reduce((sum, ep) => sum + ep.size, 0))}`),
          resume && h('div', { class: 'actions' },
            h('a', { class: 'btn btn-primary', href: `#/r/${resume.id}` }, started ? 'อ่านต่อ' : 'เริ่มอ่าน'),
            sync && missing.length > 0 && h('button', { class: 'btn btn-quiet', type: 'button', onclick: fetchAll }, `โหลดไว้อ่านออฟไลน์ (${missing.length} ตอน)`)),
          sync && syncLine())),
      h('div', { class: 'section-head' },
        h('h2', { class: 'section-title' }, 'ตอนทั้งหมด'),
        h('button', { class: 'text-btn', type: 'button', 'aria-pressed': String(managing), onclick: () => { managing = !managing; route(); } }, managing ? 'เสร็จแล้ว' : 'จัดการ')),
      managing && h('div', { class: 'tool-row' },
        h('button', { class: 'text-btn', type: 'button', onclick: renameSeries }, 'เปลี่ยนชื่อเรื่อง'),
        h('button', { class: 'text-btn', type: 'button', onclick: () => coverInput.click() }, 'เปลี่ยนปก'),
        h('button', { class: 'text-btn is-danger', type: 'button', onclick: removeSeries }, 'ลบทั้งเรื่อง'), coverInput),
      h('ol', { class: 'ep-list' }, episodes.map(ep => h('li', {},
        h('a', { href: `#/r/${ep.id}` }, h('span', { class: 'ep-title' }, ep.title), !here.has(ep.id) && h('span', { class: 'ep-cloud' }, 'อยู่บน Drive'), status(ep)),
        managing && h('span', { class: 'ep-tools' },
          h('button', { class: 'text-btn', type: 'button', 'aria-label': `เปลี่ยนชื่อ ${ep.title}`, onclick: () => renameEpisode(ep) }, 'เปลี่ยนชื่อ'),
          h('button', { class: 'text-btn is-danger', type: 'button', 'aria-label': `ลบ ${ep.title}`, onclick: () => removeEpisode(ep) }, 'ลบ'))))),
      uploadButtons(series));
  }

  // ---------- reader ----------

  // Runs inside the sandboxed frame, before the comic's own scripts. It is serialised with toString(),
  // so it must not use anything from the surrounding scope.
  function frameShim(init) {
    const send = message => parent.postMessage({ comic: init.token, ...message }, '*');

    // An opaque origin has no storage and throws on access, which would crash comics that save their own page.
    const define = (target, key, descriptor) => {
      try { Object.defineProperty(target, key, { configurable: true, ...descriptor }); } catch { /* not redefinable */ }
    };
    const memory = (data, sync) => ({
      getItem: key => (String(key) in data ? data[key] : null),
      setItem: (key, value) => { data[key] = String(value); sync(); },
      removeItem: key => { delete data[key]; sync(); },
      clear: () => { for (const key of Object.keys(data)) delete data[key]; sync(); },
      key: index => Object.keys(data)[index] ?? null,
      get length() { return Object.keys(data).length; },
    });
    const kept = Object.assign(Object.create(null), init.store);
    define(window, 'localStorage', { value: memory(kept, () => send({ store: { ...kept } })) });
    define(window, 'sessionStorage', { value: memory(Object.create(null), () => {}) });
    define(document, 'cookie', { get: () => '', set: () => {} });

    // The page itself normally scrolls, but some comics scroll inside a full-height element.
    const scroller = () => {
      const root = document.scrollingElement || document.documentElement;
      if (root.scrollHeight - root.clientHeight > 40) return root;
      return Array.from(document.querySelectorAll('body *')).find(el => el.clientHeight > innerHeight * 0.6
        && el.scrollHeight - el.clientHeight > 40 && /auto|scroll/.test(getComputedStyle(el).overflowY)) || null;
    };
    let ready = false;
    let timer;
    const report = moved => {
      const el = scroller();
      send({ moved, ratio: el ? el.scrollTop / (el.scrollHeight - el.clientHeight) : null });
    };
    addEventListener('scroll', () => {
      if (!ready) return;
      clearTimeout(timer);
      timer = setTimeout(report, 120, true);
    }, true);
    addEventListener('load', () => {
      // Same rule as mobile browsers: pages without a viewport tag were made for desktop, so shrink them to fit.
      const root = document.documentElement;
      if (!document.querySelector('meta[name="viewport" i]') && root.scrollWidth > innerWidth) root.style.zoom = innerWidth / root.scrollWidth;
      const el = scroller();
      if (el && init.ratio > 0) el.scrollTo({ top: init.ratio * (el.scrollHeight - el.clientHeight), behavior: 'instant' });
      setTimeout(() => { ready = true; report(false); }, 200);
    });

    // Relative links would navigate the frame to a page that does not exist. Let the reader handle them.
    addEventListener('click', event => {
      const link = event.target.closest?.('a[href]');
      if (!link || event.defaultPrevented) return;
      const href = link.getAttribute('href').trim();
      if (/^javascript:/i.test(href)) return;
      event.preventDefault();
      if (!href.startsWith('#')) return send({ link: href });
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
      const target = id ? document.getElementById(id) : document.documentElement;
      if (target) target.scrollIntoView();
      else location.hash = href;
    });
  }

  async function frameHtml(record, init) {
    const doc = await parseHtml(record.html);
    await inlineAssets(doc, record.dir, new Map(Object.entries(record.assets)), blobToData);
    for (const meta of $$('meta[http-equiv="refresh" i]', doc)) meta.remove();
    const script = doc.createElement('script');
    script.textContent = `(${frameShim})(${JSON.stringify(init).replace(/</g, '\\u003c')})`;
    doc.head.prepend(script); // first, so a Content-Security-Policy meta tag in the file does not block it
    return `<!doctype html>${doc.documentElement.outerHTML}`;
  }

  async function pageSources(ep, record) {
    const doc = ep.pages.some(page => page.i != null) ? await parseHtml(record.html) : null;
    const images = doc ? $$('img', doc) : [];
    const find = finder(new Map());
    return Promise.all(ep.pages.map(async page => {
      if (page.url) return page.url;
      const blob = page.path ? record.assets[page.path] : await dataToBlob(sourceOf(images[page.i], find, '').data);
      return objectUrl(blob);
    }));
  }

  let reader = null; // the open reader, or null on other screens

  async function readerView(id, showNote) {
    await sync?.freshen();
    let ep = await db.get('episodes', id);
    if (!ep) return go('#/');
    let record = await db.get('files', id);
    if (!record) {
      if (!sync) throw new Error('ไม่เจอไฟล์ของตอนนี้ในเครื่อง');
      const note = more => showNote(`กำลังโหลด ${ep.title} จาก Google Drive (${more})`);
      note(fmtSize(ep.size));
      let shown = 0;
      const { file, saveError } = await sync.download(id, ({ got, size, waiting }) => {
        if (!waiting && Date.now() - shown < 250) return;
        shown = Date.now();
        note(waiting ? `${got ? `ได้แล้ว ${Math.floor((got / size) * 100)}% ` : ''}เน็ตสะดุด กำลังต่อใหม่` : `${fmtSize(got)} จาก ${fmtSize(size)}`);
      });
      record = file;
      if (saveError) {
        console.error(saveError);
        toast('อ่านได้ แต่เก็บลงเครื่องนี้ไม่ได้ พื้นที่อาจเต็ม ครั้งหน้าต้องโหลดใหม่');
      }
      ep = await db.get('episodes', id); // a sync may have changed it meanwhile
      if (!ep) return go('#/');
    }
    const [series, siblings] = await Promise.all([db.get('series', ep.seriesId), db.episodesOf(ep.seriesId)]);
    const index = siblings.findIndex(s => s.id === id);
    const [prev, next] = [siblings[index - 1], siblings[index + 1]];
    const prefs = { ...PREFS, ...series.prefs };
    const paged = ep.view === 'pages' && ep.pages.length > 0;

    // Saving is debounced while scrolling and flushed when the reader closes or the tab is hidden.
    // Only real reading counts: opening an episode must not look newer than progress made on another device.
    let saveTimer;
    let dirty = false;
    let touched = false;
    const flush = async () => {
      clearTimeout(saveTimer);
      if (!dirty) return;
      dirty = false;
      await db.update('episodes', ep.id, { progress: ep.progress, store: ep.store }).catch(err => toast(explain(err)));
      sync?.schedule(10000);
    };
    const remember = patch => {
      ep.progress = { ratio: 0, done: false, ...ep.progress, ...patch, at: Date.now() };
      if (ep.progress.ratio >= DONE_AT) ep.progress.done = true;
      dirty = touched = true;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flush, 600);
      meter.style.transform = `scaleX(${ep.progress.ratio})`;
    };
    const openEpisode = async target => {
      if (!target) return;
      if (target === next) remember({ done: true });
      await flush();
      location.replace(`#/r/${target.id}`); // Back returns to the episode list, not through every episode
    };

    const counter = h('span', { class: 'cbar-count' });
    const meter = h('i', { style: `transform: scaleX(${ep.progress?.ratio ?? 0})` });
    const barButton = (name, label, props) => h('button', { class: 'icon-btn', type: 'button', 'aria-label': label, title: label, ...props }, icon(ICONS[name]));
    const bar = h('header', { class: 'cbar' },
      h('a', { class: 'icon-btn', href: `#/s/${series.id}`, 'aria-label': 'กลับไปหน้ารวมตอน' }, icon(ICONS.back)),
      h('div', { class: 'cbar-title' }, h('strong', {}, ep.title), h('span', {}, series.title)),
      counter,
      barButton('prev', 'ตอนก่อนหน้า', { disabled: !prev, onclick: () => openEpisode(prev) }),
      barButton('next', 'ตอนถัดไป', { disabled: !next, onclick: () => openEpisode(next) }),
      !paged && barButton('expand', 'ซ่อนแถบเครื่องมือ', { onclick: () => immerse(true) }),
      barButton('settings', 'ตั้งค่าการอ่าน', { 'data-open': 'comic' }),
      h('span', { class: 'cbar-meter' }, meter));
    const stage = h('div', { class: 'stage', tabindex: '-1' });
    const root = h('div', { class: `creader ${paged ? 'is-paged' : 'is-original'}` }, bar, stage);

    function immerse(on) {
      root.classList.toggle('is-immersive', on);
      if (on) document.documentElement.requestFullscreen?.().catch(() => {});
      else if (document.fullscreenElement) document.exitFullscreen();
    }
    if (!paged) root.append(barButton('shrink', 'แสดงแถบเครื่องมือ', { class: 'icon-btn exit-immersive', onclick: () => immerse(false) }));

    const cleanups = [];
    const listen = (target, type, fn) => {
      target.addEventListener(type, fn);
      cleanups.push(() => target.removeEventListener(type, fn));
    };
    listen(document, 'visibilitychange', () => { if (document.hidden) flush().then(() => sync?.sync()); });
    listen(window, 'pagehide', flush);
    listen(document, 'fullscreenchange', () => { if (!document.fullscreenElement) root.classList.remove('is-immersive'); });

    const api = {
      ep, series, prefs, paged, root,
      close: async () => {
        cleanups.forEach(fn => fn());
        await flush();
        if (touched) sync?.schedule(500); // the next thing may be picking up another device
        if (document.fullscreenElement) document.exitFullscreen();
      },
      start: () => {},
    };

    if (paged) await buildPages();
    else await buildFrame();
    return api;

    async function buildFrame() {
      const token = crypto.randomUUID();
      const frame = h('iframe', { class: 'origin-frame', title: ep.title, sandbox: 'allow-scripts', allow: 'fullscreen; autoplay', referrerpolicy: 'no-referrer' });
      frame.srcdoc = await frameHtml(record, { token, ratio: ep.progress?.done ? 0 : ep.progress?.ratio ?? 0, store: ep.store ?? {} });
      listen(window, 'message', ({ source, data }) => {
        if (source !== frame.contentWindow || data?.comic !== token) return;
        if (Number.isFinite(data.ratio)) { // null means nothing to scroll: a slide-style comic that keeps its own place
          if (data.moved) remember({ ratio: clamp01(data.ratio) });
          counter.textContent = `${Math.round(clamp01(data.ratio) * 100)}%`;
        }
        if (data.store && typeof data.store === 'object' && JSON.stringify(data.store).length < 200000) {
          ep.store = data.store;
          remember({});
        }
        if (typeof data.link === 'string') followLink(data.link);
      });
      stage.append(frame);
    }

    function followLink(href) {
      const name = basename(decodePath(href.split(/[?#]/)[0]));
      const target = siblings.find(s => s.fileName === name);
      if (target) openEpisode(target);
      else if (/^https?:\/\//i.test(href)) toast(`ลิงก์ไปที่ ${new URL(href).host}`, { label: 'เปิดลิงก์', run: () => window.open(href, '_blank', 'noopener,noreferrer') });
      else toast('ไม่มีหน้านี้ในเรื่องที่อัปโหลดไว้');
    }

    async function buildPages() {
      const sources = await pageSources(ep, record);
      const figures = ep.pages.map((page, i) => h('img', {
        src: sources[i], width: page.w, height: page.h, alt: `หน้า ${i + 1}`, decoding: 'async', draggable: 'false',
        loading: page.url ? 'lazy' : null, referrerpolicy: 'no-referrer',
      }));
      const end = h('div', { class: 'stage-end' },
        h('p', {}, `จบ ${ep.title}`),
        next ? h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openEpisode(next) }, `ต่อไป: ${next.title}`)
          : h('a', { class: 'btn btn-quiet', href: `#/s/${series.id}` }, 'กลับไปหน้ารวมตอน'));
      stage.append(...figures.map(img => h('div', { class: 'page' }, img)), end);

      const isStrip = () => prefs.layout === 'strip';
      const position = () => {
        if (isStrip()) return clamp01(stage.scrollTop / Math.max(1, end.offsetTop - stage.clientHeight));
        return clamp01(Math.round(Math.abs(stage.scrollLeft) / stage.clientWidth) / Math.max(1, figures.length - 1));
      };
      const moveTo = ratio => {
        if (isStrip()) stage.scrollTo({ top: ratio * (end.offsetTop - stage.clientHeight), behavior: 'instant' });
        else stage.scrollTo({ left: (prefs.dir === 'rtl' ? -1 : 1) * Math.round(ratio * (figures.length - 1)) * stage.clientWidth, behavior: 'instant' });
      };
      const currentPage = () => {
        if (!isStrip()) return Math.round(Math.abs(stage.scrollLeft) / stage.clientWidth);
        const middle = stage.scrollTop + stage.clientHeight / 2;
        return figures.findIndex(img => img.parentElement.offsetTop + img.parentElement.offsetHeight > middle);
      };
      const updateCount = () => {
        const page = currentPage();
        counter.textContent = `${page < 0 || page >= figures.length ? figures.length : page + 1} / ${figures.length}`;
      };
      const step = by => stage.scrollBy({ left: by * (prefs.dir === 'rtl' ? -1 : 1) * stage.clientWidth, behavior: 'smooth' });

      // Layout changes fire scroll events of their own; ignore them until the saved spot is restored.
      let settling = true;
      let lastTop = 0;
      let ratio = ep.progress?.done ? 0 : ep.progress?.ratio ?? 0;
      const settle = () => {
        settling = true;
        moveTo(ratio);
        updateCount();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          lastTop = stage.scrollTop;
          settling = false;
        }));
      };
      api.start = () => {
        settle();
        const observer = new ResizeObserver(settle);
        observer.observe(stage);
        cleanups.push(() => observer.disconnect());
      };
      api.relayout = settle;

      stage.addEventListener('scroll', () => {
        if (settling) return;
        ratio = position();
        remember({ ratio });
        updateCount();
        if (!isStrip()) return;
        const delta = stage.scrollTop - lastTop;
        if (Math.abs(delta) < 12) return;
        lastTop = stage.scrollTop;
        bar.classList.toggle('is-hidden', delta > 0 && stage.scrollTop > 80);
      }, { passive: true });
      stage.addEventListener('click', event => {
        if (event.target.closest('.stage-end')) return;
        const x = event.clientX / stage.clientWidth;
        if (isStrip() || (x > 0.3 && x < 0.7)) bar.classList.toggle('is-hidden');
        else step((x >= 0.7) === (prefs.dir === 'ltr') ? 1 : -1);
      });
      listen(document, 'keydown', event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || $('.sheet.is-open')) return;
        if (isStrip()) {
          if (event.key === 'ArrowLeft') openEpisode(prev);
          if (event.key === 'ArrowRight') openEpisode(next);
          return;
        }
        const forward = prefs.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
        const by = event.key === forward || event.key === 'PageDown' || (event.key === ' ' && event.target === stage) ? 1 : /^Arrow(?:Left|Right)$|^PageUp$/.test(event.key) ? -1 : 0;
        if (!by) return;
        event.preventDefault();
        step(by);
      });
    }
  }

  function applyPrefs() {
    if (!reader) return;
    const { root, prefs, ep, paged } = reader;
    for (const [key, value] of Object.entries(prefs)) root.dataset[key] = value;
    $('.stage', root).dir = paged && prefs.layout === 'page' ? prefs.dir : 'ltr';
    const values = { ...prefs, view: paged ? 'pages' : 'original' };
    for (const btn of $$('[data-opt]')) btn.setAttribute('aria-pressed', String(values[btn.dataset.opt] === btn.dataset.value));
    const show = { view: ep.pages.length > 0, layout: paged, dir: paged && prefs.layout === 'page', width: paged && prefs.layout === 'strip', gap: paged && prefs.layout === 'strip' };
    for (const row of $$('[data-row]')) row.hidden = !show[row.dataset.row];
    const note = $('[data-note]');
    if (note) note.hidden = ep.pages.length > 0;
  }

  // Reader settings: the view belongs to the episode, everything else to the series.
  document.addEventListener('click', async event => {
    const btn = event.target.closest('[data-opt]');
    if (!btn || !reader) return;
    const { opt, value } = btn.dataset;
    const { ep, series, prefs, relayout } = reader;
    if (opt === 'view') {
      if (value === ep.view) return;
      await db.update('episodes', ep.id, { view: value, updatedAt: Date.now() });
      changed();
      await route();
      return;
    }
    prefs[opt] = value;
    applyPrefs();
    relayout?.();
    await db.update('series', series.id, { prefs: { ...prefs }, updatedAt: Date.now() }).catch(err => toast(explain(err)));
    changed();
  });

  // ---------- account ----------

  const DRIVE_FOLDER = 'ชั้นการ์ตูน';
  const clientId = document.querySelector('main').dataset.clientId;
  const sync = clientId ? window.createComicSync({
    clientId, folderName: DRIVE_FOLDER, run, pack, unpack,
    canLeave: () => !importing && !receiving && !$('dialog[open]'),
    onStatus: (status, before) => {
      for (const el of $$('[data-sync]')) el.replaceWith(syncLine());
      if (status.state === 'auth' && before !== 'auth' && reader) toast('ยังไม่ได้ซิงก์หน้าที่อ่าน', { label: 'เชื่อมต่อ Google', run: () => sync.signIn() });
    },
    onChange: async () => {
      // Drawing again now would start opening the episode a second time. It reads the newest records itself.
      if (opening) return;
      if (!reader) {
        if (!$('dialog[open]')) route();
        return;
      }
      const { ep } = reader;
      const now = await db.get('episodes', ep.id);
      if (!(now?.progress?.at > (ep.progress?.at ?? 0)) || reader?.ep !== ep) return;
      toast(now.progress.ratio > 0 ? `อีกเครื่องอ่านถึง ${Math.round(now.progress.ratio * 100)}%` : 'อีกเครื่องอ่านตอนนี้ไปแล้ว', { label: 'ไปตรงนั้น', run: () => route() });
    },
  }) : null;
  const changed = () => sync?.schedule(1500);

  // One line that always says whether this device is in step. onStatus swaps it in place.
  function syncLine() {
    const { state, text } = sync.status;
    const button = (label, run) => h('button', { class: 'text-btn', type: 'button', onclick: run }, label);
    const line = {
      idle: [text || 'ไฟล์เก็บใน Google Drive ของคุณ', button('ซิงก์ตอนนี้', () => sync.sync())],
      working: [text],
      uploading: [`${text} อย่าเพิ่งปิดหน้านี้`],
      offline: ['ออฟไลน์อยู่ จะซิงก์ให้เมื่อต่อเน็ต'],
      auth: ['หยุดซิงก์ชั่วคราว', button('เชื่อมต่อ Google อีกครั้ง', () => sync.signIn())],
      error: [text, button('ลองอีกครั้ง', () => sync.sync())],
    }[state];
    return h('p', { class: `meta sync-line is-${state}`, 'data-sync': true, role: 'status' }, line);
  }

  // What Image Grabber last counted. Once the day of the next monthly credit has passed, that amount is the better guess.
  function creditLine() {
    const { left, at, next, monthly } = sync.credit ?? {};
    if (left == null) return null;
    const renewed = next && monthly && Date.now() >= next;
    const day = new Date(renewed ? next : at).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return h('p', { class: 'meta sync-line' },
      h('span', {}, `เครดิต Claude เหลือราว $${(renewed ? monthly : left).toFixed(2)}`),
      h('span', {}, `${renewed ? 'รอบใหม่' : 'ณ'} ${day}`),
      h('a', { class: 'text-btn', href: 'https://platform.claude.com/spending/billing', target: '_blank', rel: 'noopener' }, 'ดูยอดจริง'));
  }

  async function loginView() {
    const waiting = (await db.keys('files')).length;
    return h('div', { class: 'wrap login' },
      h('h1', { class: 'hero-title' }, 'ชั้นการ์ตูน'),
      h('p', { class: 'hero-tagline' }, 'ชั้นหนังสือส่วนตัว เข้าสู่ระบบเพื่ออ่าน'),
      h('div', { class: 'actions' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: () => sync.signIn() }, 'เข้าสู่ระบบด้วย Google')),
      h('p', { class: 'meta' }, 'การ์ตูนเก็บใน Google Drive ของบัญชีที่เข้าสู่ระบบ เว็บนี้เห็นเฉพาะไฟล์ที่ตัวเองสร้าง ไม่เห็นไฟล์อื่นใน Drive'),
      waiting > 0 && h('p', { class: 'meta' }, `มีการ์ตูนอยู่ในเครื่องนี้แล้ว ${waiting} ตอน เข้าสู่ระบบแล้วจะอัปโหลดขึ้น Drive ให้ `,
        h('button', { class: 'text-btn', type: 'button', onclick: () => exportLibrary().catch(err => toast(explain(err))) }, 'สำรองเป็นไฟล์ก่อน')));
  }

  async function leave() {
    const count = await sync.unsaved();
    const risk = count === null ? '\n\nยังเช็คไม่ได้ว่าทุกตอนอยู่ใน Drive แล้วหรือยัง ตอนที่ยังไม่ได้ซิงก์จะหายไป' : count ? `\n\nมี ${count} ตอนที่ยังไม่ได้อัปโหลดขึ้น Drive ตอนเหล่านี้จะหายไป` : '';
    if (!confirm(`ออกจากระบบ? การ์ตูนจะถูกลบออกจากเครื่องนี้ แต่ยังอยู่ใน Google Drive${risk}`)) return;
    await sync.signOut();
    if (location.hash === '#/' || !location.hash) route();
    else go('#/');
  }

  // ---------- routing ----------

  let turn = 0;
  let opening = false; // an episode is being fetched or laid out
  async function route() {
    const mine = ++turn;
    const [, kind, id, key] = location.hash.split('/');
    opening = kind === 'r';
    const oldUrls = urls;
    urls = [];
    await reader?.close();
    reader = null;
    try {
      const locked = sync && !sync.account;
      const showNote = text => { if (mine === turn) app.replaceChildren(h('p', { class: 'empty', role: 'status' }, text)); };
      if (kind === 'from' && !locked) {
        showNote('กำลังเตรียมรับไฟล์จากแอป');
        await sync?.settled; // a silent sign-in leaves this page and comes back to the same address
        if (mine === turn) receive(id, key, text => { if (location.hash.startsWith('#/from/')) app.replaceChildren(h('p', { class: 'empty', role: 'status' }, text)); });
        return;
      }
      const opened = kind === 'r' && !locked ? await readerView(id, showNote) : null;
      if (mine !== turn) return opened?.close(); // another screen was requested while this one was loading
      reader = opened ?? null;
      const view = locked ? await loginView() : kind === 'r' ? opened?.root : kind === 's' ? await seriesView(id) : await libraryView();
      if (mine !== turn || !view) return;
      const sameScreen = app.dataset.route === location.hash;
      app.replaceChildren(view);
      app.dataset.route = location.hash;
      document.body.classList.toggle('is-reading', Boolean(reader));
      document.title = reader ? `${reader.ep.title} · ${reader.series.title}` : 'ชั้นการ์ตูน';
      if (reader) {
        applyPrefs();
        reader.start();
        $('.stage', view).focus({ preventScroll: true });
      } else if (!sameScreen) window.scrollTo(0, 0);
    } catch (err) {
      if (mine !== turn) return;
      document.body.classList.remove('is-reading');
      app.replaceChildren(h('div', { class: 'empty' }, h('p', {}, explain(err)), h('div', { class: 'actions is-centered' },
        err.code === 'auth' ? h('button', { class: 'btn btn-primary', type: 'button', onclick: () => sync.signIn() }, 'เชื่อมต่อ Google')
          : kind === 'r' && h('button', { class: 'btn btn-primary', type: 'button', onclick: () => route() }, 'ลองอีกครั้ง'),
        h('a', { class: 'btn btn-quiet', href: kind === 'r' ? '#/' : location.hash, onclick: () => { if (kind !== 'r') route(); } }, kind === 'r' ? 'กลับหน้าแรก' : 'ลองอีกครั้ง'))));
    } finally {
      if (mine === turn) opening = false;
      oldUrls.forEach(url => URL.revokeObjectURL(url));
    }
  }

  // Dropping works anywhere on the page. On a series page the files join that series.
  let dragDepth = 0;
  const hasFiles = event => !reader && !(sync && !sync.account) && Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const dragging = on => document.body.classList.toggle('is-dragging', on);
  addEventListener('dragenter', event => { if (hasFiles(event)) { dragDepth++; dragging(true); } });
  addEventListener('dragleave', event => { if (hasFiles(event) && --dragDepth <= 0) { dragDepth = 0; dragging(false); } });
  addEventListener('dragover', event => event.preventDefault());
  addEventListener('drop', async event => {
    event.preventDefault();
    dragDepth = 0;
    dragging(false);
    if (!hasFiles(event)) return;
    const [, kind, id] = location.hash.split('/');
    const items = fromDrop(event.dataTransfer); // must read the transfer before the first await
    const series = kind === 's' ? await db.get('series', id) : null;
    try { addComics(await items, series); } catch (err) { toast(explain(err)); }
  });

  addEventListener('hashchange', () => { managing = false; route(); });
  (async () => {
    const message = await sync?.boot();
    await route();
    if (message) toast(message);
  })();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(err => console.warn('offline mode unavailable', err));
})();
