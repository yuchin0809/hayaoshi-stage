// クイズアリーナの対戦サーバー（Cloudflare Workers + Durable Objects）
// ・ランクマッチ（近いランクから探して、待つほど範囲をひろげる。30秒でそろわなければCPUで埋める）
// ・ルーム戦（4けたの部屋番号）
// ・試合の進行と早押しの判定（だれが一番に押したかは、サーバーに届いた順で決める）
import { TIERS, tierOf, searchRange, mixForTiers, LV_MIX, botParams, rankStrength, ansLimit, CHARS_PER_SEC, BOT_FILL_SEC, botName, botRpInTier, botRpNear, T, wrongChar, MAX_ROOM, botBuzzAt, ALL_LIMS, botAllPlan } from '../../net.js';
import lv1 from '../../questions/lv1.json';
import lv2 from '../../questions/lv2.json';
import lv3 from '../../questions/lv3.json';
import lv4 from '../../questions/lv4.json';
import lv5 from '../../questions/lv5.json';
import lv6 from '../../questions/lv6.json';

const QB = [lv1, lv2, lv3, lv4, lv5, lv6];
const READY_MS = T.ready * 1000 + 300, INTRO_MS = T.intro * 1000, JUDGE_OK_MS = T.judgeOk * 1000, JUDGE_NG_MS = T.judgeNg * 1000, REVEAL_OK_MS = T.revealAfterOk * 1000, REVEAL_MS = T.reveal * 1000, IDLE_MS = T.idle * 1000, TICK_MS = 100;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/seen') {   // ゲームを開いたら「来たよ」を知らせる（ひとりで練習だけの人も管理画面に出すため）
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'content-type': 'application/json' };
      if (req.method !== 'POST') return new Response('{}', { headers: cors });
      const res = await env.HUB.get(env.HUB.idFromName('main')).fetch(req);
      return new Response(await res.text(), { headers: cors });
    }
    if (url.pathname === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket で接続してください', { status: 426 });
      return env.HUB.get(env.HUB.idFromName('main')).fetch(req);
    }
    return new Response('hayaoshi-server: 動いています', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },
};

function pickQuestions(n, weights) {
  const out = [], used = new Set();
  for (let k = 0; k < n; k++) {
    const w = weights.map((v, i) => QB[i].length ? v : 0); if (w.every(v => !v)) break;
    let r = Math.random() * w.reduce((a, b) => a + b, 0), L = 0;
    for (let i = 0; i < 6; i++) { r -= w[i]; if (r <= 0) { L = i; break; } }
    let j, tries = 0; do { j = Math.floor(Math.random() * QB[L].length); } while (used.has(L + ':' + j) && ++tries < 50);
    used.add(L + ':' + j); const [q, a, y] = QB[L][j]; out.push({ q, a, y, lv: L + 1 });
  }
  return out;
}
const cleanName = s => String(s || '').replace(/[<>&"'\\]/g, '').trim().slice(0, 8) || 'ななし';

export class Hub {
  constructor(state, env) {
    this.state = state; this.nextId = 1;
    this.queue = [];             // ランクマッチ待ち {cl, t0}
    this.rooms = new Map();      // 部屋番号 → {code, members:[cl], bots:[], n}
    this.games = new Set();
    this.matchTimer = null;
    this.env = env; this.clients = new Set(); this.admins = new Set(); this.adminTimer = null;
    this.bans = { did: {}, ip: {} };   // BANリスト（サーバーの保存場所に残す）
    this.recs = new Map();             // 一度来た人の記録（端末ID → {did,name,rp,ip,first,last,st,warned,pendingWarn}）
    state.blockConcurrencyWhile(async () => {
      const b = await state.storage.get('bans'); if (b) this.bans = b;
      const all = await state.storage.list({ prefix: 'p:' }); for (const [, r] of all) this.recs.set(r.did, r);
    });
  }

  async fetch(req) {
    if (new URL(req.url).pathname === '/seen') {
      let m = {}; try { m = JSON.parse(await req.text()); } catch (_) {}
      const r = this.touch(String(m.did || ''), m.name, m.rp, req.headers.get('CF-Connecting-IP') || '');
      if (!r) return new Response('{}');
      const out = { banned: this.isBanned({ did: r.did, ip: r.ip }) };
      if (r.pendingWarn) { r.pendingWarn = false; out.warn = true; this.saveRec(r); }
      return new Response(JSON.stringify(out));
    }
    const pair = new WebSocketPair(), [client, ws] = [pair[0], pair[1]];
    ws.accept();
    const cl = { id: this.nextId++, ws, name: 'ななし', rp: 0, room: null, game: null, seat: -1, did: '', ip: req.headers.get('CF-Connecting-IP') || '',
      st: { ok: 0, ng: 0, hard: 0, late: 0, games: 0 }, warned: 0, tries: 0 };
    this.clients.add(cl);
    ws.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch (_) { return; } try { this.onMsg(cl, m); } catch (err) { console.log('msg error', err); } });
    const bye = () => this.leave(cl);
    ws.addEventListener('close', bye); ws.addEventListener('error', bye);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(cl, m) { try { if (cl && !cl.gone) cl.ws.send(JSON.stringify(m)); } catch (_) {} }

  // ── 警告・BAN（管理画面から） ──
  isBanned(cl) {
    const now = Date.now(), d = cl.did && this.bans.did[cl.did], p = cl.ip && this.bans.ip[cl.ip];
    return !!((d && (!d.until || d.until > now)) || (p && p.until > now));
  }
  kickBanned(cl) { this.send(cl, { t: 'banned' }); setTimeout(() => { try { cl.ws.close(4003, 'banned'); } catch (_) {} }, 300); }
  sus(st) {   // 怪しさ：むずかしい問題を、問題が全部出てから高い正解率で当て続ける人ほど高い
    const n = st.ok + st.ng, acc = n ? st.ok / n : 0;
    const pts = st.hard * 2 + st.late + (n >= 5 && acc >= .9 ? 3 : 0);
    return pts >= 10 ? 3 : pts >= 5 ? 2 : pts >= 2 ? 1 : 0;
  }
  adminList() {
    const where = c => c.game ? (c.game.mode === 'rank' ? 'ランクマッチ中' : 'ルーム戦中') : c.room ? `ルーム${c.room.code}` : this.queue.some(e => e.cl === c) ? 'さがし中' : 'ホーム';
    const now = Date.now(), online = [...this.clients].filter(c => !c.admin && !c.gone);
    const row = (k, r, c) => ({ k, name: (c || r).name, rp: (c || r).rp, dev: (r ? r.did : '').slice(0, 6), online: !!c, where: c ? where(c) : '', last: r ? r.last : now,
      st: r ? r.st : c.st, sus: this.sus(r ? r.st : c.st), warned: r ? r.warned : c.warned, banned: r ? this.isBanned({ did: r.did, ip: '' }) : false });
    const players = [...this.recs.values()].map(r => row(r.did, r, online.find(c => c.did === r.did)));
    online.filter(c => !c.did || !this.recs.has(c.did)).forEach(c => players.push(row('c' + c.id, null, c)));   // 古い画面でIDがない人
    players.sort((a, b) => b.online - a.online || b.sus - a.sus || b.last - a.last);
    const bans = [];
    for (const [k, v] of Object.entries(this.bans.did)) if (!v.until || v.until > now) bans.push({ kind: 'did', key: k, name: v.name, at: v.at, until: v.until || 0 });
    for (const [k, v] of Object.entries(this.bans.ip)) if (v.until > now) bans.push({ kind: 'ip', key: k, name: v.name, at: v.at, until: v.until });
    return { t: 'list', players: players.slice(0, 300), total: players.length, bans };
  }
  // 一度来た人として覚える（管理画面に出す）
  touch(did, name, rp, ip) {
    did = did.replace(/[^\w-]/g, '').slice(0, 40); if (!did) return null;
    const now = Date.now();
    let r = this.recs.get(did);
    if (!r) { r = { did, first: now, st: { ok: 0, ng: 0, hard: 0, late: 0, games: 0 }, warned: 0 }; this.recs.set(did, r); }
    Object.assign(r, { name: cleanName(name), rp: Math.max(0, Math.min(5000, Math.floor(+rp || 0))), last: now }); if (ip) r.ip = ip;
    this.saveRec(r); return r;
  }
  saveRec(r) { if (r) this.state.storage.put('p:' + r.did, r).catch(() => {}); }
  pushAdmin() { const m = this.adminList(); this.admins.forEach(a => this.send(a, m)); }
  async saveBans() {
    const now = Date.now();   // 期限切れは消す
    for (const k of Object.keys(this.bans.ip)) if (this.bans.ip[k].until <= now) delete this.bans.ip[k];
    await this.state.storage.put('bans', this.bans);
  }
  onAdmin(cl, m) {
    if (m.t === 'admin') {
      const key = this.env && this.env.ADMIN_KEY;
      if (!key || typeof m.key !== 'string' || m.key !== key) {
        this.send(cl, { t: 'adminNg', msg: key ? '合言葉がちがいます' : 'サーバーに合言葉がまだ登録されていません' });
        if (++cl.tries >= 3) try { cl.ws.close(); } catch (_) {}
        return;
      }
      cl.admin = true; this.admins.add(cl); this.send(cl, { t: 'adminOk' }); this.pushAdmin();
      if (!this.adminTimer) this.adminTimer = setInterval(() => { if (!this.admins.size) { clearInterval(this.adminTimer); this.adminTimer = null; } else this.pushAdmin(); }, 2000);
      return;
    }
    if (!cl.admin) return;
    // k = 端末ID（つながっていない人もOK）か 'c'+接続番号（IDのない古い画面の人）
    const k = String(m.k || ''), rec = this.recs.get(k), live = [...this.clients].filter(c => !c.admin && !c.gone && (rec ? c.did === k : 'c' + c.id === k));
    const name = rec ? rec.name : live[0] && live[0].name, did = rec ? rec.did : live[0] && live[0].did, ip = live[0] ? live[0].ip : rec && rec.ip;
    if (m.t === 'warn' && name) {
      if (rec) { rec.warned++; rec.pendingWarn = !live.length; this.saveRec(rec); } else live.forEach(c => c.warned++);
      live.forEach(c => this.send(c, { t: 'warn' }));   // いない人には次に来たときに出す
    }
    if (m.t === 'ban' && name) {
      const at = Date.now(), days = [1, 7, 30, 0].includes(+m.days) ? +m.days : 0;
      if (did) this.bans.did[did] = { name, at, until: days ? at + days * 864e5 : 0 };
      if (ip) this.bans.ip[ip] = { name, at, until: at + Math.min(days || 7, 7) * 864e5 };   // 回線は家族やお店と同じこともあるので最大7日
      this.saveBans();
      live.forEach(c => this.kickBanned(c));
    }
    if (m.t === 'unban' && typeof m.key === 'string') {
      // 同じ人のIDと回線をまとめて解除する
      const v = this.bans.did[m.key] || this.bans.ip[m.key];
      delete this.bans.did[m.key]; delete this.bans.ip[m.key];
      if (v) for (const t of ['did', 'ip']) for (const [k, x] of Object.entries(this.bans[t])) if (x.at === v.at && x.name === v.name) delete this.bans[t][k];
      this.saveBans();
    }
    this.pushAdmin();
  }

  onMsg(cl, m) {
    if (m.t === 'admin' || m.t === 'warn' || m.t === 'ban' || m.t === 'unban') return this.onAdmin(cl, m);
    if (m.t !== 'hello' && this.isBanned(cl)) return this.kickBanned(cl);
    switch (m.t) {
      case 'hello':
        cl.name = cleanName(m.name); cl.rp = Math.max(0, Math.min(5000, Math.floor(+m.rp || 0)));
        cl.did = String(m.did || '').replace(/[^\w-]/g, '').slice(0, 40);
        if (this.isBanned(cl)) return this.kickBanned(cl);
        if (cl.did) {
          const r = this.touch(cl.did, cl.name, cl.rp, cl.ip); cl.st = r.st;
          if (r.pendingWarn) { r.pendingWarn = false; this.send(cl, { t: 'warn' }); this.saveRec(r); }
        }
        break;
      case 'find': if (cl.game) return; this.leaveRoom(cl); this.dequeue(cl); this.queue.push({ cl, t0: Date.now() }); this.startMatchTimer(); this.matchTick(); break;
      case 'cancel': this.dequeue(cl); break;
      case 'create': this.createRoom(cl, m.n); break;
      case 'join': this.joinRoom(cl, String(m.code || '')); break;
      case 'addbot': this.addBot(cl); break;
      case 'kickbot': { const r = cl.room; if (r && r.members[0] === cl && !r.playing && r.bots.length) { r.bots.pop(); this.roomCast(r); } break; }
      case 'start': this.startRoom(cl, m.n, m.qd, m.style, m.lim); break;
      case 'leave': this.leaveRoom(cl); break;
      case 'buzz': if (cl.game) cl.game.buzz(cl.seat, m.shown); break;
      case 'char': if (cl.game && typeof m.ch === 'string') cl.game.char(cl.seat, m.ch.slice(0, 1)); break;
    }
  }

  leave(cl) {
    if (cl.gone) return; cl.gone = true; this.clients.delete(cl); this.admins.delete(cl);
    this.dequeue(cl); this.leaveRoom(cl);
    if (cl.game) cl.game.playerGone(cl.seat);
  }

  // ── ランクマッチ ──
  dequeue(cl) { this.queue = this.queue.filter(e => e.cl !== cl); if (!this.queue.length) this.stopMatchTimer(); }
  startMatchTimer() { if (!this.matchTimer) this.matchTimer = setInterval(() => this.matchTick(), 1000); }
  stopMatchTimer() { clearInterval(this.matchTimer); this.matchTimer = null; }
  matchTick() {
    const now = Date.now();
    const info = this.queue.map(e => { const sec = Math.floor((now - e.t0) / 1000), tier = tierOf(e.cl.rp); return { e, sec, tier, range: searchRange(tier, sec) }; });
    const ok = (a, b) => b.tier >= a.range[0] && b.tier <= a.range[1] && a.tier >= b.range[0] && a.tier <= b.range[1];
    const taken = new Set();
    for (const a of info) {               // 早く待ち始めた人から順に組む
      if (taken.has(a)) continue;
      const mates = info.filter(b => b !== a && !taken.has(b) && ok(a, b)).slice(0, 3);
      if (mates.length >= 3 || a.sec >= BOT_FILL_SEC) {
        const group = [a, ...mates]; group.forEach(g => taken.add(g));
        const players = group.map(g => ({ cl: g.e.cl, name: g.e.cl.name, rp: g.e.cl.rp }));
        const used = new Set(players.map(p => p.name));
        // 人が足りない席は、待っていた人と同じランク帯のCPUで埋める
        while (players.length < 4) { const rp = botRpNear(a.e.cl.rp); players.push({ cl: null, name: botName(used), rp, str: rankStrength(rp) }); }
        this.startGame(players, 10, 'rank');
      } else {
        this.send(a.e.cl, { t: 'search', sec: a.sec, range: a.range, players: mates.map(b => ({ name: b.e.cl.name, rp: b.e.cl.rp })) });
      }
    }
    if (taken.size) { this.queue = this.queue.filter(e => !info.some(i => i.e === e && taken.has(i))); if (!this.queue.length) this.stopMatchTimer(); }
  }

  // ── ルーム戦 ──
  roomView(r) { return [...r.members.map((c, i) => ({ name: c.name + (i === 0 ? '（主）' : ''), rp: c.rp })), ...r.bots.map(b => ({ name: b.name, rp: b.rp, bot: true }))]; }
  roomCast(r) { r.members.forEach((c, i) => this.send(c, { t: 'room', code: r.code, players: this.roomView(r), host: i === 0 })); }
  createRoom(cl, n) {
    if (cl.game) return; this.dequeue(cl); this.leaveRoom(cl);
    let code; do { code = String(1000 + Math.floor(Math.random() * 9000)); } while (this.rooms.has(code));
    const r = { code, members: [cl], bots: [], n: [5, 10, 20].includes(+n) ? +n : 10 };
    this.rooms.set(code, r); cl.room = r; this.roomCast(r);
  }
  joinRoom(cl, code) {
    if (cl.game) return; const r = this.rooms.get(code);
    if (!r) return this.send(cl, { t: 'error', msg: 'その番号の部屋は見つかりませんでした' });
    if (r.playing) return this.send(cl, { t: 'error', msg: 'その部屋はいま試合中です' });
    if (r.members.length + r.bots.length >= MAX_ROOM) return this.send(cl, { t: 'error', msg: 'その部屋は満員です' });
    this.dequeue(cl); this.leaveRoom(cl); r.members.push(cl); cl.room = r; this.roomCast(r);
  }
  addBot(cl) {
    const r = cl.room; if (!r || r.members[0] !== cl || r.playing || r.members.length + r.bots.length >= MAX_ROOM) return;
    const used = new Set([...r.members.map(c => c.name), ...r.bots.map(b => b.name)]);
    const t = Math.max(0, Math.min(TIERS.length - 1, tierOf(cl.rp) + Math.floor(Math.random() * 3) - 1)), rp = botRpInTier(t);
    r.bots.push({ name: botName(used), rp, str: rankStrength(rp) }); this.roomCast(r);
  }
  leaveRoom(cl) {
    const r = cl.room; if (!r) return; cl.room = null;
    r.members = r.members.filter(c => c !== cl);
    if (!r.members.length) this.rooms.delete(r.code); else this.roomCast(r);
  }
  startRoom(cl, n, qd, style, lim) {
    const r = cl.room; if (!r || r.members[0] !== cl || r.playing) return;
    if ([5, 10, 20].includes(+n)) r.n = +n;
    const players = [...r.members.map(c => ({ cl: c, name: c.name, rp: c.rp })), ...r.bots.map(b => ({ cl: null, ...b }))];
    const used = new Set(players.map(p => p.name));
    while (players.length < 4) { const rp = botRpInTier(tierOf(cl.rp)); players.push({ cl: null, name: botName(used), rp, str: rankStrength(rp) }); }
    r.playing = true;
    this.startGame(players, r.n, 'room', r, Number.isInteger(qd) && qd >= 0 && qd < LV_MIX.length ? LV_MIX[qd] : null,
      style === 'all' ? { style: 'all', lim: ALL_LIMS.includes(+lim) ? +lim : 20 } : null);
  }

  startGame(players, n, mode, room = null, weights = null, opt = null) {
    const g = new Game(this, players, n, mode, room, weights, opt); this.games.add(g); g.start();
  }
  gameOver(g) {
    this.games.delete(g);
    if (g.room) { g.room.playing = false; g.room.bots = g.room.bots; if (this.rooms.has(g.room.code)) this.roomCast(g.room); }
  }
}

class Game {
  constructor(hub, players, n, mode, room, weights, opt) {
    this.hub = hub; this.mode = mode; this.room = room; this.style = opt ? opt.style : 'buzz'; this.lim = opt ? opt.lim : 0;
    // 席の順番をまぜる
    this.seats = players.sort(() => Math.random() - .5).map(p => ({ ...p, tier: tierOf(p.rp), gone: false }));
    const tiers = this.seats.map(s => s.tier);
    this.questions = pickQuestions(n, weights || mixForTiers(Math.min(...tiers), Math.max(...tiers)));
    this.scores = this.seats.map(() => 0); this.qi = 0; this.phase = 'ready'; this.timers = new Set();
    this.seats.forEach((s, i) => { if (s.cl) { s.cl.game = this; s.cl.seat = i; } });
  }
  cast(m) { this.seats.forEach(s => s.cl && this.hub.send(s.cl, m)); }
  later(ms, fn) { const t = setTimeout(() => { this.timers.delete(t); if (!this.over) fn(); }, ms); this.timers.add(t); }
  start() {
    const players = this.seats.map(s => ({ name: s.name, rp: s.rp, bot: !s.cl }));
    this.seats.forEach((s, i) => s.cl && this.hub.send(s.cl, { t: 'begin', mode: this.mode, style: this.style, lim: this.lim, seat: i, players, questions: this.questions }));
    this.tick = setInterval(() => this.onTick(), TICK_MS);
    this.later(READY_MS, () => this.intro(0));
  }
  get Q() { return this.questions[this.qi]; }
  shown() { return this.phase === 'reading' ? Math.min(this.Q.q.length, Math.floor(this.base + (Date.now() - this.t0) / 1000 * CHARS_PER_SEC)) : this.base; }
  intro(i) { this.qi = i; this.phase = 'intro'; this.cast({ t: 'intro', i }); this.later(INTRO_MS, () => this.read(0, true)); }
  // ── みんなで回答モード：問題を全部見せて、制限時間内に正解した人は全員 +10点 ──
  readAll() {
    const Q = this.Q; this.phase = 'all'; this.t0 = Date.now(); this.lastOk = true;
    this.done = this.seats.map(s => s.gone ? false : null); this.pos = this.seats.map(() => 0);
    this.allPlans = this.seats.map(s => s.cl || s.gone ? null : botAllPlan(botParams(s.str - (Q.lv - 2 - s.tier) * .07), s.str, Q, this.lim));
    this.cast({ t: 'read', i: this.qi, shown: Q.q.length, fresh: true });
  }
  allTick() {
    const t = (Date.now() - this.t0) / 1000;
    this.allPlans.forEach((p, i) => { if (p && this.done[i] === null && t >= p.at) { this.done[i] = p.ok; this.cast({ t: 'done', seat: i }); } });
    if (t >= this.lim + .6 || this.done.every(v => v !== null)) this.allEnd();   // 通信の遅れのぶん少しおまけ
  }
  allChar(i, ch) {
    if (this.done[i] !== null) return;
    const y = this.Q.y, cl = this.seats[i].cl;
    if (ch !== y[this.pos[i]]) this.done[i] = false;
    else if (++this.pos[i] >= y.length) this.done[i] = true;
    this.hub.send(cl, { t: 'mine', pos: this.pos[i], ok: this.done[i] });
    if (this.done[i] !== null) this.cast({ t: 'done', seat: i });
  }
  allEnd() {
    this.phase = 'judge';
    const oks = []; this.done.forEach((v, i) => { if (v === true) { oks.push(i); this.scores[i] += 10; } if (v !== null) this.note(i, v === true, false); });
    this.cast({ t: 'allEnd', oks, scores: this.scores });
    this.later(JUDGE_OK_MS, () => this.reveal());
  }
  read(from, fresh) {
    if (this.style === 'all') return this.readAll();
    if (fresh) {
      this.locked = new Set(this.seats.map((s, i) => s.gone ? i : -1).filter(i => i >= 0));
      const Q = this.Q;
      this.plans = this.seats.map((s, i) => {
        if (s.cl || s.gone) return null;
        const L = botParams(s.str - (Q.lv - 2 - s.tier) * .07);
        return Math.random() < L.prob ? { i, at: botBuzzAt(Q.q.length, L), delay: L.delay[0] + Math.random() * (L.delay[1] - L.delay[0]), skill: L.skill } : null;
      }).filter(Boolean);
    }
    this.phase = 'reading'; this.base = from; this.t0 = Date.now(); this.endAt = 0;
    this.cast({ t: 'read', i: this.qi, shown: from, fresh: !!fresh });
  }
  onTick() {
    const now = Date.now();
    // こまめに答え合わせ：1秒ごとに「いまの問題・場面・どこまで読んだか・点数」を全員に送る（ラグでズレた人を直す）
    if (now - (this.lastSync || 0) >= 1000) { this.lastSync = now; this.cast({ t: 'sync', i: this.qi, ph: this.phase, s: this.shown() || 0, sc: this.scores }); }
    if (this.phase === 'all') return this.allTick();
    if (this.phase === 'reading') {
      const s = this.shown();
      if (s >= this.Q.q.length) { if (!this.endAt) this.endAt = now; else if (now - this.endAt > IDLE_MS) return this.reveal(); }
      for (const p of this.plans) {
        if (this.locked.has(p.i)) continue;
        if (s >= p.at) { p.delay -= TICK_MS / 1000; if (p.delay <= 0) { this.buzz(p.i); break; } }
      }
    } else if (this.phase === 'answering') {
      const t = (now - this.ansT0) / 1000, seat = this.seats[this.buzzer];
      if (!seat.cl) { // CPUの解答
        const want = Math.floor(Math.max(0, t - .8) / .55);
        if (want > this.ansPos) {
          if (this.ansPos === this.wrongAt) return this.judge(false, wrongChar(this.Q.y[this.ansPos]));
          this.ansPos++; this.cast({ t: 'char', seat: this.buzzer, pos: this.ansPos, ch: this.Q.y[this.ansPos - 1] });
          if (this.ansPos >= this.Q.y.length) return this.judge(true);
        }
      } else if (t > ansLimit(this.Q.y) + 1) this.judge(false);   // 通信の遅れのぶん1秒おまけ
    }
  }
  buzz(i, seen) {
    // 一番ではなかった人には「何秒差で負けたか」を返す
    if (this.phase === 'answering' && i >= 0 && i !== this.buzzer && !this.locked.has(i) && this.seats[i].cl && this.lateSent && !this.lateSent.has(i)) {
      const by = performance.now() - this.buzzWall;
      if (by >= 0 && by < 1500) { this.lateSent.add(i); this.hub.send(this.seats[i].cl, { t: 'late', by }); }
      return;
    }
    if (this.phase !== 'reading' || this.locked.has(i) || i < 0) return;
    this.buzzWall = performance.now(); this.lateSent = new Set();
    // 押した人の画面で見えていたところで問題を止める（通信の遅れで先に進まないように）
    const now = this.shown();
    // CPUのときは、みんなの画面がサーバーより少し遅れているぶん1文字もどして止める
    this.base = Number.isFinite(seen) ? Math.max(this.base, Math.min(now, Math.floor(seen))) : this.seats[i].cl ? now : Math.max(this.base, now - 1); this.phase = 'answering'; this.buzzer = i; this.ansPos = 0; this.ansT0 = Date.now();
    if (!this.seats[i].cl) { const p = this.plans.find(x => x.i === i); const okAns = Math.random() < (p ? p.skill : .7); this.wrongAt = okAns ? 99 : Math.floor(Math.random() * Math.min(3, this.Q.y.length)); }
    this.cast({ t: 'buzzed', seat: i, shown: this.base });
  }
  char(i, ch) {
    if (this.phase === 'all') return this.allChar(i, ch);
    if (this.phase !== 'answering' || this.buzzer !== i) return;
    if (ch !== this.Q.y[this.ansPos]) return this.judge(false);
    this.ansPos++;
    if (this.ansPos >= this.Q.y.length) return this.judge(true);
    this.cast({ t: 'char', seat: i, pos: this.ansPos, ch });
  }
  judge(ok, ch) {
    const i = this.buzzer; this.phase = 'judge'; this.lastOk = ok;
    this.note(i, ok, this.base >= this.Q.q.length);
    if (ok) this.scores[i] += 10; else { this.scores[i] -= 5; this.locked.add(i); }
    this.cast(ch ? { t: 'judge', seat: i, ok, ch } : { t: 'judge', seat: i, ok });
    this.later(ok ? JUDGE_OK_MS : JUDGE_NG_MS, () => { if (ok || this.locked.size >= this.seats.length) this.reveal(); else this.read(this.base, false); });
  }
  reveal() {
    this.phase = 'reveal'; this.cast({ t: 'reveal' });
    const ms = this.lastOk ? REVEAL_OK_MS : REVEAL_MS; this.lastOk = false;
    this.later(ms, () => { if (this.qi + 1 >= this.questions.length) this.end(); else this.intro(this.qi + 1); });
  }
  end() { this.cast({ t: 'end', scores: this.scores }); this.seats.forEach(s => { if (s.cl) { s.cl.st.games++; const r = this.hub.recs.get(s.cl.did); if (r) { r.last = Date.now(); this.hub.saveRec(r); } } }); this.stop(); }
  // 管理画面の「怪しさ」用に、人の答えの記録をとる（むずかしい問題の正解・問題が全部出てからの正解）
  note(i, ok, late) {
    const cl = this.seats[i] && this.seats[i].cl; if (!cl) return;
    if (ok) { cl.st.ok++; if (this.Q.lv >= 5 && this.Q.lv - 2 > this.seats[i].tier) cl.st.hard++; if (late && this.Q.y.length >= 5) cl.st.late++; } else cl.st.ng++;
  }
  stop() {
    this.over = true; clearInterval(this.tick); this.timers.forEach(t => clearTimeout(t));
    this.seats.forEach(s => { if (s.cl) { s.cl.game = null; s.cl.seat = -1; } });
    this.hub.gameOver(this);
  }
  playerGone(i) {
    const s = this.seats[i]; s.gone = true; s.cl = null; if (this.locked) this.locked.add(i);
    if (this.seats.every(x => !x.cl)) return this.stop();       // 人がいなくなったら終わり
    if (this.phase === 'answering' && this.buzzer === i) this.judge(false);
    if (this.phase === 'all' && this.done[i] === null) this.done[i] = false;
  }
}
