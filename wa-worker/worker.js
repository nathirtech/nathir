// خادم الإرسال التلقائي لسجل الغياب والتأخر (Cloudflare Worker)
// - كل دقيقة صباح أيام الدراسة: عند بداية كل حصة تحضير يرسل لمعلم كل فصل لم يُحضَّر رسالة واتساب
//   (قالب رسمي من Meta) فيها اسم الفصل والحصة وزر يفتح رابطه الدائم — دفعة واحدة لكل المعلمين.
// - يقرأ نفس بيانات التطبيق من Firebase: أوقات الحصص، حصص التحضير، الجدول، المعلمين، روابطهم، والتحضير.
// - يسجّل ما أرسله في att_wa_log ليعرضه التطبيق، ويستقبل حالة التسليم من Meta (webhook).
//
// الأسرار (wrangler secret put): WA_TOKEN, WA_PHONE_ID, WA_VERIFY
// المتغيرات (wrangler.toml): FB_URL, APP_URL, WA_TEMPLATE, WA_LANG

const TZ_OFFSET_MIN = 180; // توقيت الرياض UTC+3 دون توقيت صيفي
const CATCHUP_MIN = 20;    // إن فات موعد الإرسال (توقف مؤقت) يُرسل خلال هذه الدقائق فقط
const CIRC_MAX = 35;      // حد رسائل التعميم في الطلب الواحد
const MAX_PER_RUN = 40;    // حد أعلى للرسائل في التشغيل الواحد: Cloudflare المجاني يسمح بـ50 طلباً خارجياً فقط لكل تشغيل
const PNAMES = ['الأولى','الثانية','الثالثة','الرابعة','الخامسة','السادسة','السابعة','الثامنة'];

// ---------- أدوات ----------
const toArr = v => !v ? [] : Array.isArray(v) ? v : Object.values(v);
const pad2 = n => String(n).padStart(2, '0');
const toMin = t => { if (!t) return -1; const p = String(t).split(':'); return (+p[0]) * 60 + (+p[1] || 0); };
const pLabel = p => 'الحصة ' + (PNAMES[p - 1] || p);
const clsName = c => !c ? '' : c.grade + (c.section ? ' / ' + c.section : '');
export function normPhone(p) {
  p = String(p || '').replace(/\D/g, '');
  if (!p) return '';
  if (p.indexOf('00') === 0) p = p.slice(2);
  if (p.indexOf('05') === 0 && p.length === 10) return '966' + p.slice(1);
  if (p.indexOf('5') === 0 && p.length === 9) return '966' + p;
  return p;
}
// الوقت المحلي في الرياض: التاريخ، يوم الأسبوع (الأحد=0)، والدقيقة من بداية اليوم
export function riyadhNow(date = new Date()) {
  const d = new Date(date.getTime() + TZ_OFFSET_MIN * 60000);
  return {
    key: d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()),
    dow: d.getUTCDay(),
    min: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}
// نفس إعدادات التطبيق (normSettings في attendance.html)
const DEF_PERIODS = [{s:'07:00',e:'07:45'},{s:'07:45',e:'08:30'},{s:'08:30',e:'09:15'},{s:'09:35',e:'10:20'},{s:'10:20',e:'11:05'},{s:'11:05',e:'11:50'},{s:'12:10',e:'12:55'}];
export function normSettings(s) {
  s = s || {};
  const periods = toArr(s.periods);
  const att = toArr(s.att).map(Number).filter(n => n > 0);
  return { periods: periods.length ? periods : DEF_PERIODS, att: (att.length ? att : [1, 4]).sort((a, b) => a - b) };
}

// ---------- Firebase (REST) ----------
function fb(env) {
  const base = env.FB_URL.replace(/\/$/, '');
  const url = p => base + '/' + p.split('/').map(encodeURIComponent).join('/') + '.json';
  return {
    get: p => fetch(url(p)).then(r => { if (!r.ok) throw new Error('FB get ' + p + ' ' + r.status); return r.json(); }),
    put: (p, v) => fetch(url(p), { method: 'PUT', body: JSON.stringify(v) }).then(r => { if (!r.ok) throw new Error('FB put ' + p + ' ' + r.status); }),
    patch: (p, v) => fetch(url(p), { method: 'PATCH', body: JSON.stringify(v) }).then(r => { if (!r.ok) throw new Error('FB patch ' + p + ' ' + r.status); }),
    // حجز الحصة قبل الإرسال حتى لا تُرسل مرتين إن تداخل تشغيلان (كتابة مشروطة بـ ETag)
    claim: async (p, v) => {
      const r = await fetch(url(p), { headers: { 'X-Firebase-ETag': 'true' } });
      const cur = await r.json();
      if (cur !== null) return false;
      const w = await fetch(url(p), { method: 'PUT', headers: { 'if-match': r.headers.get('ETag') }, body: JSON.stringify(v) });
      return w.ok;
    },
  };
}

// ---------- تقويم الأسابيع الدراسية: يُقرأ من التطبيق نفسه (مصدر واحد) ----------
export function parseWeeks(html) {
  const m = html.match(/var WEEKS=(\[[\s\S]*?\]\]);/);
  if (!m) return null;
  try { return JSON.parse(m[1].replace(/'/g, '"')); } catch (e) { return null; }
}
export function isSchoolDay(weeks, key) {
  const t = Date.parse(key + 'T00:00:00Z');
  return weeks.some(w => { const s = Date.parse(w[1] + 'T00:00:00Z'); const d = (t - s) / 864e5; return d >= 0 && d <= 4; });
}
async function loadWeeks(env) {
  const html = await fetch(env.APP_URL.replace(/\/$/, '') + '/attendance.html', { cf: { cacheTtl: 3600 } }).then(r => r.text());
  return parseWeeks(html);
}

// ---------- واتساب (Cloud API) ----------
async function sendTemplate(env, to, params, linkSuffix, name) {
  const body = {
    messaging_product: 'whatsapp', to, type: 'template',
    template: {
      name: name || env.WA_TEMPLATE, language: { code: env.WA_LANG || 'ar' },
      components: [
        // Meta ترفض المتغيرات التي فيها أسطر جديدة أو مسافات متتالية
        { type: 'body', parameters: params.map(t => ({ type: 'text', text: String(t == null ? '' : t).replace(/\s+/g, ' ').trim() || '—' })) },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: linkSuffix }] },
      ],
    },
  };
  const r = await fetch('https://graph.facebook.com/v21.0/' + env.WA_PHONE_ID + '/messages', {
    method: 'POST', headers: { 'Authorization': 'Bearer ' + env.WA_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, err: (j.error && (j.error.error_user_msg || j.error.message)) || ('HTTP ' + r.status) };
  return { ok: true, id: j.messages && j.messages[0] && j.messages[0].id };
}

// ---------- قائمة من يُرسل لهم في حصة معينة ----------
export function buildBatch({ teachers, sched, classes, keys, records, school, schoolName, dow, p }) {
  const out = [], skipped = [];
  for (const t of toArr(teachers).filter(Boolean)) {
    const tid = String(t.id);
    const cid = sched && sched[tid] && sched[tid]['d' + dow] && sched[tid]['d' + dow]['p' + p];
    if (!cid) continue;
    if (records && records[cid]) { skipped.push({ tid, cid, why: 'done' }); continue; }
    const phone = normPhone(t.phone);
    if (!phone || phone.length < 11) { skipped.push({ tid, cid, why: 'no_phone' }); continue; }
    const k = keys && keys[tid];
    if (!k || !k.key) { skipped.push({ tid, cid, why: 'no_link' }); continue; }
    out.push({ tid, cid, phone, name: t.name, cls: clsName(classes && classes[cid]) || 'الفصل',
      suffix: [school, tid, k.key].map(encodeURIComponent).join('.'), schoolName });
  }
  return { out, skipped };
}

// ---------- التشغيل المجدول ----------
export async function runSchedule(env, now = new Date(), log = console.log) {
  const R = riyadhNow(now);
  if (R.dow > 4) return { skipped: 'weekend' };
  const db = fb(env);
  const cfg = await db.get('att_wa');
  const schools = Object.keys(cfg || {}).filter(c => cfg[c] && cfg[c].on);
  if (!schools.length) return { skipped: 'none_enabled' };
  // ما الحصص المستحقة الآن؟ (قبل تحميل التقويم والجداول لتوفير القراءات)
  const due = [];
  for (const school of schools) {
    const S = normSettings(await db.get('att_settings/' + school));
    const offset = Math.max(0, Math.min(30, +cfg[school].offset || 0));
    for (const p of S.att) {
      const P = S.periods[p - 1]; if (!P) continue;
      const at = toMin(P.s) + offset;
      if (R.min >= at && R.min <= at + CATCHUP_MIN) due.push({ school, p, at });
    }
  }
  if (!due.length) return { skipped: 'nothing_due' };
  const weeks = await loadWeeks(env);
  if (!weeks) { log('calendar parse failed — not sending'); return { error: 'calendar' }; }
  if (!isSchoolDay(weeks, R.key)) return { skipped: 'holiday' };
  const results = [];
  // حصة واحدة فقط في كل تشغيل (كل دقيقة): حصتان في نفس الدقيقة تتجاوزان حد الطلبات فينقطع الإرسال في منتصفه
  for (const d of due) {
    const r = await sendPeriod(env, d.school, d.p, R, 'auto', log);
    results.push(r);
    if (r.skipped !== 'already_sent') break;
  }
  return { results };
}

// إرسال حصة واحدة لمدرسة واحدة (مجدول أو يدوي)
export async function sendPeriod(env, school, p, R, by, log = console.log) {
  const db = fb(env);
  const logPath = 'att_wa_log/' + school + '/' + R.key + '/p' + p;
  const claimed = await db.claim(logPath + '/claim', { at: Date.now(), by });
  if (!claimed) return { school, p, skipped: 'already_sent' };
  const [teachers, sched, classes, keys, records, schools] = await Promise.all([
    db.get('pt_' + school + '/teachers'), db.get('att_schedule/' + school), db.get('att_classes/' + school),
    db.get('att_tkeys/' + school), db.get('att_records/' + school + '/' + R.key + '/p' + p), db.get('pt_schools'),
  ]);
  const sc = toArr(schools).find(s => s && s.code === school);
  const schoolName = (sc && sc.name) || '';
  const { out, skipped } = buildBatch({ teachers, sched, classes, keys, records, school, schoolName, dow: R.dow, p });
  const sent = {};
  skipped.forEach(s => { sent[s.tid] = { cid: s.cid, status: s.why }; });
  const refs = {};
  for (const m of out.slice(0, MAX_PER_RUN)) {
    const r = await sendTemplate(env, m.phone, [m.name, m.cls, pLabel(p), m.schoolName], m.suffix);
    sent[m.tid] = r.ok ? { cid: m.cid, status: 'sent', id: r.id || '', at: Date.now() } : { cid: m.cid, status: 'failed', err: r.err, at: Date.now() };
    if (r.ok && r.id) refs[r.id.replace(/[.#$\[\]\/]/g, '_')] = { path: logPath + '/sent/' + m.tid };
  }
  const n = Object.values(sent).filter(s => s.status === 'sent').length;
  await db.patch(logPath, { sent, n, done: Date.now() });
  if (Object.keys(refs).length) await db.patch('att_wa_msg', refs).catch(() => {}); // طلب واحد بدل طلب لكل رسالة
  log(school + ' p' + p + ' ' + R.key + ': sent ' + n + ', skipped ' + skipped.length);
  return { school, p, n, skipped: skipped.length };
}

// ---------- مراقبة حالة القوالب: تنبيه واحد لكل قالب على جوال المسؤول (NOTIFY_PHONE) عند الموافقة أو الرفض ----------
// القالب المعتمد يُرسل نفسه كتنبيه وتجربة أولى؛ المرفوض لا يمكن إرساله فيُرسل hello_world إشارةً للرفض
function watchList(env) {
  const out = [{ name: env.WA_TEMPLATE, test: ['مدير المنصة', 'الفصل التجريبي', 'رسالة تجريبية: وافقت Meta على القالب ✅', 'منصة رابط'] }];
  if (env.WA_CIRC_TEMPLATE) out.push({ name: env.WA_CIRC_TEMPLATE, test: ['مدير المنصة', 'رسالة تجريبية: وافقت Meta على قالب التعاميم ✅', 'منصة رابط'] });
  return out;
}
export async function watchTemplate(env, log = console.log) {
  if (!env.NOTIFY_PHONE || !env.WA_WABA_ID) return { skipped: 'no_notify' };
  const results = [];
  for (const w of watchList(env)) results.push(await watchOne(env, w, log));
  return results.length === 1 ? results[0] : results;
}
async function watchOne(env, w, log) {
  const db = fb(env), st = (await db.get('att_wa_notify/' + w.name)) || {};
  if (st.done || (st.tries || 0) >= 3) return { name: w.name, skipped: 'done' };
  const tpl = await fetch('https://graph.facebook.com/v21.0/' + env.WA_WABA_ID + '/message_templates?name=' + encodeURIComponent(w.name) + '&fields=name,status,rejected_reason',
    { headers: { 'Authorization': 'Bearer ' + env.WA_TOKEN } }).then(r => r.json()).catch(() => ({}));
  const t = (tpl.data || []).find(x => !x.name || x.name === w.name);
  if (!t || (t.status !== 'APPROVED' && t.status !== 'REJECTED')) return { name: w.name, status: t ? t.status : 'unknown' };
  let r;
  if (t.status === 'APPROVED') {
    r = await sendTemplate(env, normPhone(env.NOTIFY_PHONE), w.test, 'test', w.name);
  } else {
    const res = await fetch('https://graph.facebook.com/v21.0/' + env.WA_PHONE_ID + '/messages', {
      method: 'POST', headers: { 'Authorization': 'Bearer ' + env.WA_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: normPhone(env.NOTIFY_PHONE), type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } } }),
    });
    r = { ok: res.ok };
  }
  await db.put('att_wa_notify/' + w.name, { status: t.status, reason: t.rejected_reason || '', done: !!r.ok, id: r.id || '', tries: (st.tries || 0) + 1, err: r.err || '', at: Date.now() });
  log('template ' + w.name + ' ' + t.status + ' notify ' + (r.ok ? 'sent' : 'failed ' + (r.err || '')));
  return { name: w.name, status: t.status, notified: r.ok };
}

// ---------- إرسال تعميم دفعة واحدة لكل مستلميه ----------
// يتخطى من اطّلع أو من أُرسل له سابقاً (إلا عند resend)، ويسجّل حالة كل معلم في att_wa_circ/{school}/{cid}/sent/{tid}
export async function sendCircular(env, school, cid, resend, by) {
  if (!env.WA_CIRC_TEMPLATE) return { error: 'no_template' };
  const db = fb(env), base = 'att_wa_circ/' + school + '/' + cid;
  const [circs, teachers, keys, schools, prev] = await Promise.all([
    db.get('pt_' + school + '/circulars'), db.get('pt_' + school + '/teachers'), db.get('att_tkeys/' + school), db.get('pt_schools'), db.get(base + '/sent'),
  ]);
  const c = toArr(circs).find(x => String(x.id) === String(cid));
  if (!c) return { error: 'not_found' };
  const sc = toArr(schools).find(x => x && x.code === school), schoolName = (sc && sc.name) || '';
  const ids = toArr(c.targetIds).map(String), viewed = new Set(toArr(c.views).map(v => String(v.tid)));
  const out = {}, refs = {}, done = ['sent', 'delivered', 'read'];
  let n = 0, failed = 0, skipped = 0, already = 0, left = 0;
  for (const t of toArr(teachers)) {
    const tid = String(t.id);
    if (ids.indexOf(tid) < 0 || viewed.has(tid)) continue;
    const p = prev && prev[tid];
    if (p && !resend && done.indexOf(p.status) >= 0) { already++; continue; }
    const phone = normPhone(t.phone);
    if (!phone || phone.length < 11) { out[tid] = { status: 'no_phone', at: Date.now() }; skipped++; continue; }
    const k = keys && keys[tid];
    if (!k || !k.key) { out[tid] = { status: 'no_link', at: Date.now() }; skipped++; continue; }
    if (n + failed >= CIRC_MAX) { left++; continue; } // 5 قراءات + 35 رسالة + 3 كتابات < حد الـ50 طلباً؛ التطبيق يكمل الباقي
    const r = await sendTemplate(env, phone, [t.name, c.title, schoolName], [school, tid, k.key].map(encodeURIComponent).join('.') + '.c' + c.id, env.WA_CIRC_TEMPLATE);
    if (r.ok) { n++; out[tid] = { status: 'sent', id: r.id || '', at: Date.now() }; if (r.id) refs[r.id.replace(/[.#$\[\]\/]/g, '_')] = { path: base + '/sent/' + tid }; }
    else { failed++; out[tid] = { status: 'failed', err: r.err, at: Date.now() }; }
  }
  if (Object.keys(out).length) await db.patch(base + '/sent', out);
  await db.patch(base, { last: Date.now(), by: by || '' });
  if (Object.keys(refs).length) await db.patch('att_wa_msg', refs).catch(() => {});
  return { n, failed, skipped, already, left, err: failed ? (Object.values(out).find(x => x.err) || {}).err : '' };
}

// ---------- طلبات التطبيق و Meta ----------
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS) });

// التحقق من أن الطلب من مدير/وكيل مفعّل لهذه المدرسة (رمز الدعوة)
async function authInvite(env, token, school) {
  if (!token || !/^[a-z0-9]{8,40}$/i.test(token)) return null;
  const inv = await fb(env).get('att_invites/' + token);
  if (!inv || inv.active === false) return null;
  const list = toArr(inv.schools).concat(inv.schoolCode ? [inv.schoolCode] : []);
  return list.indexOf(school) >= 0 ? inv : null;
}

const HOURLY = '0 * * * *';
export default {
  async scheduled(event, env, ctx) {
    if (event.cron === HOURLY) ctx.waitUntil(watchTemplate(env).catch(e => console.log('watch error', e.message)));
    else ctx.waitUntil(runSchedule(env, new Date(event.scheduledTime)).catch(e => console.log('run error', e.message)));
  },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    // Meta webhook: التحقق ثم حالات التسليم (sent / delivered / read / failed)
    if (u.pathname === '/webhook') {
      if (req.method === 'GET') {
        return u.searchParams.get('hub.verify_token') === env.WA_VERIFY ? new Response(u.searchParams.get('hub.challenge')) : new Response('forbidden', { status: 403 });
      }
      const body = await req.json().catch(() => ({}));
      const db = fb(env);
      for (const e of toArr(body.entry)) for (const c of toArr(e.changes)) for (const s of toArr(c.value && c.value.statuses)) {
        const ref = await db.get('att_wa_msg/' + String(s.id).replace(/[.#$\[\]\/]/g, '_')).catch(() => null);
        if (ref && ref.path) await db.patch(ref.path, { status: s.status, ...(s.errors ? { err: (s.errors[0].error_data && s.errors[0].error_data.details) || s.errors[0].title } : {}) }).catch(() => {});
        // سجل تشخيصي لكل حالة تسليم (آخر حالة لكل رسالة) لتتبع الرسائل التي لا تصل
        await db.put('att_wa_status/' + String(s.id).replace(/[.#$\[\]\/]/g, '_'), { status: s.status, to: String(s.recipient_id || '').slice(-4), at: Date.now(), ...(s.errors ? { code: s.errors[0].code, err: (s.errors[0].error_data && s.errors[0].error_data.details) || s.errors[0].title } : {}) }).catch(() => {});
      }
      return new Response('ok');
    }
    if (u.pathname === '/status') return json({ ok: true, configured: !!(env.WA_TOKEN && env.WA_PHONE_ID && env.WA_TEMPLATE), now: riyadhNow() });
    // فحص الإعداد دون إرسال: صلاحية المفتاح، بيانات الرقم، وحالة القالب لدى Meta (لا يُظهر المفتاح)
    if (u.pathname === '/check') {
      const g = p => fetch('https://graph.facebook.com/v21.0/' + p, { headers: { 'Authorization': 'Bearer ' + env.WA_TOKEN } }).then(r => r.json()).catch(e => ({ error: { message: e.message } }));
      const phone = await g(env.WA_PHONE_ID + '?fields=display_phone_number,verified_name,quality_rating,code_verification_status,name_status,messaging_limit_tier');
      const tpl = env.WA_WABA_ID ? await g(env.WA_WABA_ID + '/message_templates?name=' + encodeURIComponent(env.WA_TEMPLATE) + '&fields=name,status,category,language,rejected_reason') : null;
      const ctpl = env.WA_WABA_ID && env.WA_CIRC_TEMPLATE ? await g(env.WA_WABA_ID + '/message_templates?name=' + encodeURIComponent(env.WA_CIRC_TEMPLATE) + '&fields=name,status,category,language,rejected_reason') : null;
      const subs = env.WA_WABA_ID ? await g(env.WA_WABA_ID + '/subscribed_apps') : null;
      const prof = await g(env.WA_PHONE_ID + '/whatsapp_business_profile?fields=profile_picture_url,about,description,vertical,websites');
      return json({
        token: phone.error ? 'invalid: ' + (phone.error.message || '') : 'ok',
        phone: phone.error ? null : { number: phone.display_phone_number, name: phone.verified_name, quality: phone.quality_rating, name_status: phone.name_status, limit: phone.messaging_limit_tier },
        profile: prof.error ? 'error: ' + prof.error.message : (d => d ? { picture: d.profile_picture_url ? 'set' : 'EMPTY', about: d.about || '', vertical: d.vertical || '', websites: d.websites || [] } : null)((prof.data || [])[0]),
        webhook: !subs ? 'unknown' : subs.error ? 'error: ' + subs.error.message : (subs.data || []).length ? 'subscribed' : 'NOT subscribed',
        template: !tpl ? 'unknown' : tpl.error ? 'error: ' + tpl.error.message : (tpl.data || []).map(t => ({ status: t.status, category: t.category, language: t.language, rejected: t.rejected_reason })),
        circ_template: !ctpl ? 'unknown' : ctpl.error ? 'error: ' + ctpl.error.message : (ctpl.data || []).filter(t => t.name === env.WA_CIRC_TEMPLATE).map(t => ({ status: t.status, category: t.category, rejected: t.rejected_reason })),
      });
    }
    if (req.method !== 'POST') return json({ error: 'not found' }, 404);
    const b = await req.json().catch(() => ({}));
    const inv = await authInvite(env, b.token, b.school);
    if (!inv) return json({ error: 'unauthorized' }, 401);
    // رسالة تجريبية إلى جوال المدير/الوكيل نفسه
    if (u.pathname === '/test') {
      const to = normPhone(b.phone || inv.phone);
      if (!to) return json({ error: 'no_phone' }, 400);
      const sc = toArr(await fb(env).get('pt_schools')).find(s => s && s.code === b.school);
      const r = await sendTemplate(env, to, [inv.name || 'المدير', 'الفصل التجريبي', pLabel(1), (sc && sc.name) || ''], 'test');
      return json(r, r.ok ? 200 : 502);
    }
    // إرسال حصة الآن (يدوي) — نفس منطق الجدولة
    if (u.pathname === '/send') {
      const R = riyadhNow();
      if (R.dow > 4) return json({ error: 'weekend' }, 400);
      return json(await sendPeriod(env, b.school, +b.p, R, 'manual:' + (inv.name || '')));
    }
    // إرسال تعميم دفعة واحدة
    if (u.pathname === '/circ') {
      const r = await sendCircular(env, b.school, b.cid, !!b.resend, inv.name || '');
      return json(r, r.error ? 400 : 200);
    }
    return json({ error: 'not found' }, 404);
  },
};
