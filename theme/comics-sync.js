// Google sign-in and Drive sync for the comic shelf. No dependencies, no server of our own.
//
// Sign-in is a full-page redirect that returns an access token in the URL fragment. Popups are avoided because
// they are unreliable in apps opened from a phone's home screen. The only scope is drive.file, so this page can
// see the files it created itself and nothing else in the person's Drive.
//
// What is in Drive, in one visible folder. appProperties { kind, id, at } identify each file:
//   library.json          kind=index    every series and episode, reading progress, what was deleted, and the Claude credit
//   <name>.comicshelf     kind=episode  one episode in the backup format, so it can also be restored by hand
//   <name>.jpg            kind=cover    one per series
//
// Every device keeps its own copy in IndexedDB. A sync merges the index into it record by record (the newest change
// wins), writes the result back, then uploads what Drive lacks. Episodes are downloaded when they are first opened.
'use strict';

window.createComicSync = ({ clientId, folderName, run, pack, unpack, onStatus, onChange, canLeave }) => {
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const API = 'https://www.googleapis.com/';
  const KEYS = { account: 'comics:account', token: 'comics:token', login: 'comics:login', noSilent: 'comics:no-silent', credit: 'comics:credit' };
  const redirectUri = location.origin + location.pathname.replace(/index\.html$/, '');
  const FRESH_FOR = 60000;

  const store = {
    get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage disabled */ } },
    drop(key) { try { localStorage.removeItem(key); } catch { /* storage disabled */ } },
  };

  class SyncError extends Error {
    constructor(code, message, status = 0) {
      super(message);
      this.code = code;
      this.status = status; // the HTTP answer, when there was one
    }
  }
  const authError = () => new SyncError('auth', 'ต้องเชื่อมต่อ Google อีกครั้งก่อน');

  let account = store.get(KEYS.account);
  let token = store.get(KEYS.token);
  let status = { state: 'idle', text: '' };
  const setStatus = (state, text = '') => {
    const before = status.state;
    status = { state, text };
    onStatus(status, before);
  };
  const hasToken = () => Boolean(token && token.expires > Date.now());
  const forgetToken = () => {
    token = null;
    store.drop(KEYS.token);
  };

  // ---------- sign-in ----------

  function signIn({ silent = false } = {}) {
    const state = crypto.randomUUID();
    store.set(KEYS.login, { state, silent, hash: location.hash });
    const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'token', scope: SCOPE, state });
    if (account) query.set('login_hint', account.email);
    if (silent) query.set('prompt', 'none');
    else if (!account) query.set('prompt', 'select_account');
    location.replace(`https://accounts.google.com/o/oauth2/v2/auth?${query}`);
  }

  // Handles coming back from Google. Returns null on a normal page load, otherwise { error? }.
  function readRedirect() {
    const params = new URLSearchParams(location.hash.replace(/^#/, ''));
    for (const [key, value] of new URLSearchParams(location.search)) if (!params.has(key)) params.set(key, value);
    if (!params.has('state') || !(params.has('access_token') || params.has('error'))) return null;
    const pending = store.get(KEYS.login);
    store.drop(KEYS.login);
    history.replaceState(null, '', location.pathname + (pending?.hash || '#/')); // the token must not stay in the address bar
    const fail = message => {
      if (pending?.silent) sessionStorage.setItem(KEYS.noSilent, '1');
      return { error: pending?.silent ? '' : message };
    };
    if (!pending || pending.state !== params.get('state')) return fail('การเข้าสู่ระบบไม่สมบูรณ์ ลองใหม่อีกครั้ง');
    if (params.has('error')) return fail(params.get('error') === 'access_denied' ? 'ยกเลิกการเข้าสู่ระบบแล้ว หรือบัญชีนี้ไม่ได้รับอนุญาต' : `Google แจ้งว่า ${params.get('error')}`);
    if (!(params.get('scope') || '').split(' ').includes(SCOPE)) return fail('ต้องติ๊กอนุญาตให้ใช้ Google Drive ด้วย ไม่อย่างนั้นจะเก็บการ์ตูนไม่ได้');
    token = { value: params.get('access_token'), expires: Date.now() + (Number(params.get('expires_in')) || 3600) * 1000 - 60000 };
    store.set(KEYS.token, token);
    return {};
  }

  // The library on this device belongs to one Google account. Another account must not be mixed into it.
  async function identify() {
    const { user } = await (await api('drive/v3/about?fields=user(emailAddress,displayName)')).json();
    if (account && account.email !== user.emailAddress) {
      forgetToken();
      throw new SyncError('account', `เครื่องนี้ใช้บัญชี ${account.email} อยู่ ถ้าจะเปลี่ยนเป็น ${user.emailAddress} ให้ออกจากระบบก่อน`);
    }
    account = { email: user.emailAddress, name: user.displayName };
    store.set(KEYS.account, account);
  }

  // Tokens last about an hour. When Google still remembers the person this redirect returns at once without any
  // screen. The probe keeps a bad connection from replacing the offline library with a browser error page.
  async function reconnectQuietly() {
    if (!account || hasToken() || navigator.standalone || sessionStorage.getItem(KEYS.noSilent)) return;
    try { await fetch(`${API}drive/v3/about?fields=user`, { signal: AbortSignal.timeout(5000), cache: 'no-store' }); } catch { return; }
    if (!canLeave()) return;
    signIn({ silent: true });
    await new Promise(() => {}); // the page is being replaced
  }

  let settled = Promise.resolve(); // done once it is clear that no silent sign-in will replace the page

  // Call before the first screen is drawn. Resolves to a message for the person, or ''.
  async function boot() {
    const back = readRedirect();
    let message = back?.error ?? '';
    if (back && !back.error && hasToken()) {
      try { await identify(); } catch (err) { message = err instanceof SyncError ? err.message : 'ติดต่อ Google ไม่ได้ ลองใหม่อีกครั้ง'; }
    }
    if (!account) return message;
    if (hasToken()) sync();
    else {
      setStatus(navigator.onLine ? 'auth' : 'offline');
      if (!back) settled = reconnectQuietly();
    }
    return message;
  }

  async function signOut() {
    account = null; // first, so a sync still in flight cannot fill the library again
    await run(['series', 'episodes', 'files', 'deleted'], 'readwrite', s => { for (const name of ['series', 'episodes', 'files', 'deleted']) s(name).clear(); });
    clearTimeout(timer);
    forgetToken();
    remote = null;
    store.drop(KEYS.credit);
    store.drop(KEYS.account);
    setStatus('idle');
  }

  // ---------- Drive ----------

  // fetch rejects with a TypeError when the network is gone.
  const request = (url, options) => fetch(url, options).catch(() => { throw new SyncError('offline', 'ติดต่อ Google Drive ไม่ได้ เช็คอินเทอร์เน็ตแล้วลองใหม่'); });

  async function api(path, options = {}) {
    if (!hasToken()) throw authError();
    const res = await request(API + path, { cache: 'no-store', ...options, headers: { Authorization: `Bearer ${token.value}`, ...options.headers } });
    if (res.ok) return res;
    if (res.status === 401) {
      forgetToken();
      throw authError();
    }
    const reason = (await res.json().catch(() => null))?.error?.errors?.[0]?.reason;
    if (reason === 'storageQuotaExceeded') throw new SyncError('quota', 'พื้นที่ Google Drive เต็ม ตอนที่เหลือยังอยู่ในเครื่องนี้');
    if (reason === 'accessNotConfigured') throw new SyncError('setup', 'ยังไม่ได้เปิดใช้ Google Drive API ในโปรเจกต์ Google Cloud');
    throw new SyncError('http', `Google Drive ตอบกลับ ${res.status}${reason ? ` (${reason})` : ''}`, res.status);
  }

  async function listFiles() {
    const files = [];
    let pageToken = '';
    do {
      const query = new URLSearchParams({ q: 'trashed=false', pageSize: '1000', fields: 'nextPageToken,files(id,createdTime,appProperties)', ...(pageToken && { pageToken }) });
      const page = await (await api(`drive/v3/files?${query}`)).json();
      files.push(...page.files);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files.filter(f => f.appProperties?.kind);
  }

  // Creates or replaces a file in one step, so a dropped connection never leaves a half-written one.
  async function upload(id, meta, blob) {
    const path = `upload/drive/v3/files${id ? `/${id}` : ''}`;
    const method = id ? 'PATCH' : 'POST';
    const start = await api(`${path}?uploadType=resumable&fields=id`, { method, headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(meta) });
    const session = start.headers.get('Location');
    if (session) {
      const res = await request(session, { method: 'PUT', body: blob });
      if (!res.ok) throw new SyncError('http', `อัปโหลดไม่สำเร็จ (${res.status})`);
      return (await res.json()).id;
    }
    // Some proxies hide the Location header from scripts. Send everything in a single request instead.
    const boundary = `comic-${crypto.randomUUID()}`;
    const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${boundary}--`]);
    const res = await api(`${path}?uploadType=multipart&fields=id`, { method, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    return (await res.json()).id;
  }

  // Moves the file to the Drive trash, where a mistake can still be undone.
  const removeFile = id => api(`drive/v3/files/${id}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"trashed":true}' }).catch(err => { if (err.code !== 'http') throw err; });
  const content = id => api(`drive/v3/files/${id}?alt=media`);

  // ---------- merging ----------
  // Each group of fields has its own clock, so renaming on one device never undoes reading progress on another.

  const GROUPS = {
    series: { updatedAt: ['title', 'prefs'], coverAt: [] },
    episodes: { updatedAt: ['seriesId', 'title', 'view'], contentAt: ['fileName', 'pages', 'size', 'warn'], readAt: ['progress', 'store'] },
  };
  const clock = (item, key) => (key === 'readAt' ? item.progress?.at : item[key]) ?? 0;

  // Plain copy with a fixed key order, so two equal records always serialise to the same text.
  function toIndex(kind, item) {
    const out = { id: item.id, addedAt: item.addedAt };
    for (const [key, fields] of Object.entries(GROUPS[kind])) {
      if (key !== 'readAt') out[key] = item[key] ?? 0;
      for (const field of fields) if (item[field] != null) out[field] = item[field];
    }
    return out;
  }

  function mergeItem(kind, mine, theirs) {
    if (!mine) return { ...theirs };
    const out = { ...mine, addedAt: Math.min(mine.addedAt, theirs.addedAt) };
    for (const [key, fields] of Object.entries(GROUPS[kind])) {
      if (clock(theirs, key) <= clock(mine, key)) continue;
      if (key !== 'readAt') out[key] = theirs[key];
      for (const field of fields) out[field] = theirs[field];
    }
    return out;
  }

  // Runs inside one transaction, so nothing the person does meanwhile can be overwritten.
  async function mergeIntoLocal(indexes) {
    let result;
    await run(['series', 'episodes', 'files', 'deleted'], 'readwrite', s => {
      const local = {};
      const names = ['series', 'episodes', 'deleted'];
      for (const name of names) {
        s(name).getAll().onsuccess = event => {
          local[name] = event.target.result;
          if (names.every(n => local[n])) result = merge(local, s);
        };
      }
    });
    return result;

    function merge(local, s) {
      let changed = false;
      const deleted = new Map();
      for (const { id, at } of [local.deleted, ...indexes.map(index => index.deleted)].flat()) deleted.set(id, Math.max(at, deleted.get(id) ?? 0));

      const combine = (kind, isNeeded = () => false) => {
        const before = new Map(local[kind].map(item => [item.id, item]));
        const all = new Map(before);
        for (const index of indexes) for (const item of index[kind]) all.set(item.id, mergeItem(kind, all.get(item.id), item));
        const alive = [];
        for (const [id, item] of all) {
          const old = before.get(id);
          if (deleted.has(id) && deleted.get(id) >= item.updatedAt && !isNeeded(id)) {
            if (!old) continue;
            s(kind).delete(id);
            if (kind === 'episodes') s('files').delete(id);
            changed = true;
            continue;
          }
          deleted.delete(id);
          alive.push(item);
          if (old && kind === 'episodes' && item.contentAt > old.contentAt) s('files').delete(id); // replaced elsewhere, download again
          if (old && JSON.stringify(toIndex(kind, old)) === JSON.stringify(toIndex(kind, item))) continue;
          s(kind).put(item);
          changed = true;
        }
        return alive.sort((a, b) => (a.id < b.id ? -1 : 1));
      };

      const episodes = combine('episodes');
      const used = new Set(episodes.map(ep => ep.seriesId));
      const series = combine('series', id => used.has(id)); // an episode added elsewhere brings its deleted series back
      s('deleted').clear();
      const gone = Array.from(deleted, ([id, at]) => ({ id, at })).sort((a, b) => (a.id < b.id ? -1 : 1));
      for (const item of gone) s('deleted').put(item);
      return {
        changed, series, episodes, deleted,
        index: { v: 1, series: series.map(x => toIndex('series', x)), episodes: episodes.map(x => toIndex('episodes', x)), deleted: gone },
      };
    }
  }

  // ---------- Claude credit ----------
  // How much credit Image Grabber last counted as left. Only the number ever comes here, never the API key. The newest
  // report wins, and one without a number takes the line away. Each device keeps its own copy as well, because an older
  // page that is still open somewhere writes the index without it.

  const asCredit = report => {
    const number = n => (Number.isFinite(n) ? n : null);
    return Number.isFinite(report?.at) ? { left: number(report.left), at: report.at, next: number(report.next), monthly: number(report.monthly) } : null; // fixed key order, like toIndex
  };

  // Returns the newest report and keeps it on this device while someone is signed in.
  function keepCredit(...reports) {
    const [newest] = [store.get(KEYS.credit), ...reports].map(asCredit).filter(Boolean).sort((a, b) => b.at - a.at);
    if (newest && account) store.set(KEYS.credit, newest);
    return newest;
  }

  // ---------- syncing ----------

  let remote = null; // newest Drive file per "kind:id", known after the first sync
  let timer;
  let running = null;
  let again = false;
  let lastMerge = 0;
  let merged = Promise.resolve();
  let markMerged = () => {};

  const safeName = text => text.replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 120) || 'comic';

  async function syncOnce() {
    setStatus('working', 'กำลังซิงก์');
    const files = await listFiles();
    const indexFiles = files.filter(f => f.appProperties.kind === 'index').sort((a, b) => (a.createdTime < b.createdTime ? -1 : 1));
    const indexes = await Promise.all(indexFiles.map(async f => (await content(f.id)).json()));
    if (indexes.some(index => index.v !== 1)) throw new SyncError('version', 'ข้อมูลใน Drive มาจากเว็บเวอร์ชันใหม่กว่า รีเฟรชหน้านี้ก่อน');
    if (!account) throw authError(); // signed out meanwhile
    const shown = store.get(KEYS.credit)?.at;
    const credit = keepCredit(...indexes.map(index => index.credit));
    const { changed, series, episodes, deleted, index } = await mergeIntoLocal(indexes);
    if (credit) index.credit = credit;
    lastMerge = Date.now();
    markMerged();
    if (changed || credit?.at !== shown) onChange();

    const found = new Map();
    const stale = [];
    for (const f of files) {
      const { kind, id, at } = f.appProperties;
      if (kind !== 'episode' && kind !== 'cover') continue;
      const entry = { fileId: f.id, at: Number(at) };
      const key = `${kind}:${id}`;
      const other = found.get(key);
      // Only files that were deleted on purpose or replaced are removed. Anything unknown is left alone.
      if (deleted.has(id)) stale.push(entry);
      else if (!other) found.set(key, entry);
      else if (entry.at > other.at) { stale.push(other); found.set(key, entry); }
      else stale.push(entry);
    }
    remote = found;

    let folder = files.find(f => f.appProperties.kind === 'folder')?.id;
    folder ??= (await (await api('drive/v3/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: folderName, mimeType: 'application/vnd.google-apps.folder', appProperties: { kind: 'folder' } }),
    })).json()).id;
    const put = async (kind, id, at, name, blob) => {
      const key = `${kind}:${id}`;
      const fileId = kind === 'index' ? indexFiles[0]?.id : remote.get(key)?.fileId;
      const appProperties = { kind, id, at: String(at) };
      const newId = await upload(fileId, { name, appProperties, ...(!fileId && { parents: [folder] }) }, blob);
      if (kind !== 'index') remote.set(key, { fileId: newId, at });
    };

    if (indexFiles.length !== 1 || JSON.stringify(indexes[0]) !== JSON.stringify(index)) {
      await put('index', 'index', Date.now(), 'library.json', new Blob([JSON.stringify(index)], { type: 'application/json' }));
      for (const extra of indexFiles.slice(1)) await removeFile(extra.id);
    }
    for (const entry of stale) await removeFile(entry.fileId);

    let covers = 0;
    for (const item of series) {
      if (!item.coverAt) continue;
      const there = remote.get(`cover:${item.id}`);
      if (item.coverHas === item.coverAt) {
        if (item.cover && !(there?.at >= item.coverAt)) await put('cover', item.id, item.coverAt, `${safeName(item.title)}.jpg`, item.cover);
      } else if (there?.at >= item.coverAt) {
        const cover = await (await content(there.fileId)).blob();
        await patch('series', item.id, now => ({ ...now, cover, coverHas: item.coverAt }));
        covers++;
      }
    }
    if (covers) onChange();

    const have = new Set(await run('files', 'readonly', s => s('files').getAllKeys()));
    const waiting = episodes.filter(ep => have.has(ep.id) && !(remote.get(`episode:${ep.id}`)?.at >= ep.contentAt));
    const titles = new Map(series.map(item => [item.id, item]));
    for (const [i, { id }] of waiting.entries()) {
      setStatus('uploading', `กำลังอัปโหลดขึ้น Drive ${i + 1}/${waiting.length}`);
      const [ep, file] = await Promise.all([run('episodes', 'readonly', s => s('episodes').get(id)), run('files', 'readonly', s => s('files').get(id))]);
      const owner = titles.get(ep?.seriesId);
      if (!file || !owner) continue; // deleted or moved while we were busy, the next sync sorts it out
      await put('episode', id, ep.contentAt, `${safeName(`${owner.title} - ${ep.title}`)}.comicshelf`, pack({ series: [owner], episodes: [ep], files: [file] }));
    }
    setStatus('idle', `ซิงก์ล่าสุด ${new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}`);
  }

  const patch = (name, id, change) => run(name, 'readwrite', s => {
    s(name).get(id).onsuccess = event => { if (event.target.result) s(name).put(change(event.target.result)); };
  });

  function sync() {
    clearTimeout(timer);
    if (!account) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    if (!hasToken()) {
      setStatus(navigator.onLine ? 'auth' : 'offline');
      return Promise.resolve();
    }
    merged = new Promise(resolve => { markMerged = resolve; });
    const exclusive = navigator.locks ? work => navigator.locks.request('comic-sync', work) : work => work(); // one tab at a time
    running = exclusive(syncOnce).catch(err => {
      if (err.code === 'auth' || err.code === 'offline') setStatus(err.code);
      else if (err instanceof SyncError) setStatus('error', err.message);
      else {
        console.error(err);
        setStatus('error', `ซิงก์ไม่สำเร็จ: ${err.message}`);
      }
      again = false;
    }).then(() => {
      markMerged();
      running = null;
      if (again) {
        again = false;
        schedule(500);
      }
    });
    return running;
  }

  function schedule(delay) {
    if (!account) return;
    clearTimeout(timer);
    timer = setTimeout(sync, delay);
  }

  // Before opening an episode: pick up progress made on another device, but never make the person wait long.
  async function freshen() {
    if (!account || !hasToken() || !navigator.onLine || Date.now() - lastMerge < FRESH_FOR) return;
    sync();
    await Promise.race([merged, new Promise(resolve => { setTimeout(resolve, 2500); })]);
  }

  // ---------- opening an episode that is only in Drive ----------
  // An episode is tens of megabytes and a mobile connection often drops on the way. What has arrived stays in memory,
  // so after a drop, or when the person tries again, the rest is fetched instead of the whole file.

  const STALL = 20000; // give up on a connection after this long without a single byte
  const TRIES = 6; // in a row without any progress
  const partial = new Map(); // "fileId:at" -> { parts, got }
  const downloads = new Map(); // episode id -> { done, watchers }

  // Asks for this one file, so opening an episode never waits for a whole sync, here or in another tab.
  async function locate(id) {
    const query = new URLSearchParams({ q: `trashed=false and appProperties has { key='id' and value='${id.replace(/['\\]/g, '\\$&')}' }`, fields: 'files(id,size,appProperties)' });
    const { files } = await (await api(`drive/v3/files?${query}`, { signal: AbortSignal.timeout(STALL) })).json();
    const [newest] = files.filter(f => f.appProperties.kind === 'episode').sort((a, b) => Number(b.appProperties.at) - Number(a.appProperties.at));
    if (!newest) throw new SyncError('missing', 'ไฟล์ของตอนนี้ยังไม่อยู่ใน Drive เปิดเว็บทิ้งไว้บนเครื่องที่อัปโหลดจนซิงก์เสร็จก่อน');
    return { fileId: newest.id, at: newest.appProperties.at, size: Number(newest.size) };
  }

  // Adds to job.parts until the file is complete. Throws when the connection ends or stops moving before that.
  async function receive({ fileId, size }, job, onProgress) {
    if (job.got >= size) return;
    const stop = new AbortController();
    let stallTimer;
    const alive = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => stop.abort(), STALL);
    };
    alive();
    try {
      const res = await api(`drive/v3/files/${fileId}?alt=media`, { headers: { Range: `bytes=${job.got}-` }, signal: stop.signal });
      if (res.status !== 206) Object.assign(job, { parts: [], got: 0 }); // the whole file after all
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        job.parts.push(value);
        job.got += value.length;
        alive();
        onProgress({ got: job.got, size });
      }
    } catch (err) {
      throw err instanceof SyncError ? err : new SyncError('offline', '');
    } finally {
      clearTimeout(stallTimer);
    }
    if (job.got < size) throw new SyncError('offline', '');
  }

  // Resolves early when the connection comes back.
  const pause = ms => new Promise(resolve => {
    const go = () => {
      clearTimeout(waiting);
      removeEventListener('online', go);
      resolve();
    };
    const waiting = setTimeout(go, ms);
    addEventListener('online', go);
  });

  async function fetchEpisode(id, onProgress) {
    let entry;
    let job = { parts: [], got: 0 };
    for (let failed = 0; ;) {
      const before = job.got;
      try {
        entry ??= await locate(id);
        const key = `${entry.fileId}:${entry.at}`;
        job = partial.get(key) ?? job;
        partial.set(key, job);
        await receive(entry, job, onProgress);
        partial.delete(key);
        break;
      } catch (err) {
        const passing = !(err instanceof SyncError) || err.code === 'offline' || err.status === 429 || err.status >= 500;
        if (!passing) throw err;
        failed = job.got > before ? 1 : failed + 1;
        if (failed > TRIES) {
          const share = entry?.size ? Math.floor((job.got / entry.size) * 100) : 0;
          throw new SyncError('offline', share ? `เน็ตหลุดระหว่างโหลด ได้มาแล้ว ${share}% กดลองอีกครั้งเพื่อโหลดต่อจากเดิม` : 'ติดต่อ Google Drive ไม่ได้ เช็คอินเทอร์เน็ตแล้วลองใหม่');
        }
        onProgress({ got: job.got, size: entry?.size ?? 0, waiting: true });
        await pause(Math.min(1000 * 2 ** (failed - 1), 15000));
      }
    }
    const { files } = await unpack(new Blob(job.parts));
    return { ...files[0], id };
  }

  // Everyone who asks for the same episode shares one download. Resolves to { file, saveError }: when this device is
  // full the episode can still be read now, it only has to be downloaded again next time.
  function download(id, onProgress) {
    if (!hasToken()) return Promise.reject(navigator.onLine ? authError() : new SyncError('offline', 'ตอนนี้ยังไม่ได้โหลดลงเครื่อง ต้องต่อเน็ตก่อน'));
    let shared = downloads.get(id);
    if (!shared) {
      const watchers = new Set();
      const work = async () => {
        const awake = navigator.wakeLock?.request('screen').catch(() => null); // a locked iPad cuts the connection
        try {
          const file = await fetchEpisode(id, progress => { for (const watch of watchers) watch(progress); });
          const saveError = await run(['episodes', 'files'], 'readwrite', s => {
            s('episodes').get(id).onsuccess = event => { if (event.target.result) s('files').put(file); };
          }).then(() => null, err => err);
          return { file, saveError };
        } finally {
          downloads.delete(id);
          awake?.then(lock => lock?.release());
        }
      };
      shared = { watchers, done: work() };
      downloads.set(id, shared);
    }
    if (onProgress) shared.watchers.add(onProgress);
    return shared.done;
  }

  // Episodes on this device that Drive does not have yet, or null when that is not known.
  async function unsaved() {
    if (!remote) return null;
    const have = new Set(await run('files', 'readonly', s => s('files').getAllKeys()));
    const episodes = await run('episodes', 'readonly', s => s('episodes').getAll());
    return episodes.filter(ep => have.has(ep.id) && !(remote.get(`episode:${ep.id}`)?.at >= ep.contentAt)).length;
  }

  addEventListener('online', () => schedule(500));
  addEventListener('storage', event => {
    if (event.key === KEYS.account) location.reload(); // signed in or out in another tab
    if (event.key === KEYS.credit) onChange();
  });
  addEventListener('beforeunload', event => { if (status.state === 'uploading') event.preventDefault(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) sync();
    else if (Date.now() - lastMerge > FRESH_FOR) schedule(300);
  });

  return {
    boot, signIn, signOut, sync, schedule, freshen, download, unsaved, keepCredit,
    get account() { return account; },
    get settled() { return settled; },
    get status() { return status; },
    get credit() { return asCredit(store.get(KEYS.credit)); },
  };
};
