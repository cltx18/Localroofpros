// Local Roof Pros — round-robin lead routing
// Mirrors the restoroute architecture: Node/Express + better-sqlite3 + Twilio on Railway

import express from 'express';
import Database from 'better-sqlite3';
import twilio from 'twilio';
import path from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const TWILIO_NUMBER = process.env.TWILIO_NUMBER; // new 888 for LocalRoofPros
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me';
const MAX_ATTEMPTS = parseInt(process.env.MAX_ATTEMPTS || '4');
const RING_TIMEOUT = parseInt(process.env.RING_TIMEOUT || '25');

const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

// ====== DATABASE ======
const db = new Database(process.env.DB_PATH || './data.db');
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS vendors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT,
    company TEXT,
    active INTEGER DEFAULT 1,
    last_called_at INTEGER DEFAULT 0,
    total_calls INTEGER DEFAULT 0,
    total_connected INTEGER DEFAULT 0,
    notes TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    zip TEXT,
    issue TEXT,
    source TEXT DEFAULT 'web',
    status TEXT DEFAULT 'new',
    last_vendor_id INTEGER,
    attempts INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER,
    vendor_id INTEGER,
    call_sid TEXT,
    direction TEXT,
    status TEXT,
    duration INTEGER DEFAULT 0,
    recording_url TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE INDEX IF NOT EXISTS idx_vendors_active_lastcalled ON vendors(active, last_called_at);
  CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at);
  CREATE INDEX IF NOT EXISTS idx_calls_sid ON calls(call_sid);
`);

// ====== MIDDLEWARE ======
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

function adminAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const expected = 'Basic ' + Buffer.from('admin:' + ADMIN_PASSWORD).toString('base64');
  if (auth !== expected) {
    res.set('WWW-Authenticate', 'Basic realm="Local Roof Pros Admin"');
    return res.status(401).send('Auth required');
  }
  next();
}

// Twilio signature validation (prod only)
function validateTwilio(req, res, next) {
  if (process.env.NODE_ENV !== 'production') return next();
  const signature = req.headers['x-twilio-signature'];
  const url = `${PUBLIC_URL}${req.originalUrl}`;
  const valid = twilio.validateRequest(
    process.env.TWILIO_AUTH_TOKEN, signature, url, req.body
  );
  if (!valid) return res.status(403).send('Invalid Twilio signature');
  next();
}

// ====== ROUND-ROBIN ======
function getNextVendor(excludeIds = []) {
  const placeholders = excludeIds.map(() => '?').join(',');
  const sql = `
    SELECT * FROM vendors
    WHERE active = 1
    ${excludeIds.length ? `AND id NOT IN (${placeholders})` : ''}
    ORDER BY last_called_at ASC, id ASC
    LIMIT 1
  `;
  return db.prepare(sql).get(...excludeIds);
}

function markVendorCalled(vendorId) {
  db.prepare(`
    UPDATE vendors
    SET last_called_at = strftime('%s','now'), total_calls = total_calls + 1
    WHERE id = ?
  `).run(vendorId);
}

function markVendorConnected(vendorId) {
  db.prepare(`UPDATE vendors SET total_connected = total_connected + 1 WHERE id = ?`)
    .run(vendorId);
}

async function dialVendorForLead(leadId, attempt = 1, excludeIds = []) {
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(leadId);
  if (!lead) return null;

  const vendor = getNextVendor(excludeIds);
  if (!vendor) {
    db.prepare(`UPDATE leads SET status = 'no_vendors' WHERE id = ?`).run(leadId);
    return null;
  }

  if (attempt > MAX_ATTEMPTS) {
    db.prepare(`UPDATE leads SET status = 'exhausted' WHERE id = ?`).run(leadId);
    return null;
  }

  const connectUrl = `${PUBLIC_URL}/twilio/connect-homeowner?leadId=${leadId}&homeownerPhone=${encodeURIComponent(lead.phone)}`;
  const statusUrl = `${PUBLIC_URL}/twilio/status?leadId=${leadId}&vendorId=${vendor.id}&attempt=${attempt}&excludeIds=${excludeIds.concat(vendor.id).join(',')}`;

  try {
    const call = await twilioClient.calls.create({
      to: vendor.phone,
      from: TWILIO_NUMBER,
      url: connectUrl,
      method: 'POST',
      statusCallback: statusUrl,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      timeout: RING_TIMEOUT,
      record: true,
      recordingStatusCallback: `${PUBLIC_URL}/twilio/recording?leadId=${leadId}`,
      machineDetection: 'Enable'
    });

    db.prepare(`
      INSERT INTO calls (lead_id, vendor_id, call_sid, direction, status)
      VALUES (?, ?, ?, 'outbound', 'initiated')
    `).run(leadId, vendor.id, call.sid);

    db.prepare(`
      UPDATE leads SET last_vendor_id = ?, attempts = ?, status = 'routing'
      WHERE id = ?
    `).run(vendor.id, attempt, leadId);

    markVendorCalled(vendor.id);
    console.log(`[lead ${leadId}] attempt ${attempt} → vendor ${vendor.id} (${vendor.name}) call ${call.sid}`);
    return { vendor, callSid: call.sid };
  } catch (err) {
    console.error(`[lead ${leadId}] dial error:`, err.message);
    return dialVendorForLead(leadId, attempt + 1, excludeIds.concat(vendor.id));
  }
}

// ====== PUBLIC ROUTES ======

// Lead form submission
app.post('/api/lead', async (req, res) => {
  const { name, phone, zip, issue } = req.body;
  if (!name || !phone) return res.status(400).json({ error: 'Missing name or phone' });

  const cleanPhone = phone.replace(/[^\d+]/g, '');
  const e164 = cleanPhone.startsWith('+') ? cleanPhone
    : cleanPhone.length === 10 ? `+1${cleanPhone}`
    : `+${cleanPhone}`;

  const result = db.prepare(`
    INSERT INTO leads (name, phone, zip, issue, source)
    VALUES (?, ?, ?, ?, ?)
  `).run(name, e164, zip || '', issue || '', 'localroofpros-web');

  const leadId = result.lastInsertRowid;
  const dial = await dialVendorForLead(leadId);

  res.json({
    ok: true,
    leadId,
    routed: !!dial,
    message: dial ? 'Vendor will call shortly' : 'Saved — no vendors currently available'
  });
});

// ====== TWILIO WEBHOOKS ======

// When a vendor answers an outbound call, this TwiML connects them to the homeowner
app.post('/twilio/connect-homeowner', validateTwilio, (req, res) => {
  const { homeownerPhone, leadId } = req.query;
  const { AnsweredBy } = req.body;

  // If voicemail picked up, hang up so the fallback kicks in
  if (AnsweredBy && AnsweredBy.startsWith('machine')) {
    return res.type('text/xml').send(`<Response><Hangup/></Response>`);
  }

  const recCb = `${PUBLIC_URL}/twilio/recording?leadId=${leadId}`;
  res.type('text/xml').send(`
    <Response>
      <Say voice="Polly.Joanna">You have a new roofing lead from Local Roof Pros. Connecting you now.</Say>
      <Pause length="1"/>
      <Dial timeout="60" record="record-from-answer" recordingStatusCallback="${recCb}" callerId="${TWILIO_NUMBER}">
        ${homeownerPhone}
      </Dial>
    </Response>
  `.trim());
});

// Status callback — handles round-robin fallback on no-answer
app.post('/twilio/status', validateTwilio, async (req, res) => {
  const { CallSid, CallStatus, CallDuration, AnsweredBy } = req.body;
  const leadId = parseInt(req.query.leadId);
  const vendorId = parseInt(req.query.vendorId);
  const attempt = parseInt(req.query.attempt || '1');
  const excludeIds = (req.query.excludeIds || '').split(',').filter(Boolean).map(Number);

  // Persist call update
  db.prepare(`
    UPDATE calls SET status = ?, duration = ? WHERE call_sid = ?
  `).run(CallStatus, parseInt(CallDuration) || 0, CallSid);

  const isVoicemail = AnsweredBy && AnsweredBy.startsWith('machine');
  const isFailure = ['no-answer', 'busy', 'failed', 'canceled'].includes(CallStatus) || isVoicemail;
  const isAnswered = CallStatus === 'completed' && parseInt(CallDuration) > 10 && !isVoicemail;

  if (isAnswered) {
    markVendorConnected(vendorId);
    db.prepare(`UPDATE leads SET status = 'connected' WHERE id = ?`).run(leadId);
    console.log(`[lead ${leadId}] connected with vendor ${vendorId} (${CallDuration}s)`);
  } else if (isFailure && CallStatus === 'completed') {
    // ignore — voicemail will hangup via TwiML, status will be 'completed' with short duration
  }

  // Only fall through on true terminal failures
  if (['no-answer', 'busy', 'failed', 'canceled'].includes(CallStatus)) {
    console.log(`[lead ${leadId}] attempt ${attempt} failed (${CallStatus}), trying next vendor`);
    await dialVendorForLead(leadId, attempt + 1, excludeIds);
  }

  res.sendStatus(200);
});

// Recording webhook — save the recording URL on the lead's latest call
app.post('/twilio/recording', validateTwilio, (req, res) => {
  const { RecordingUrl, CallSid, RecordingDuration } = req.body;
  if (RecordingUrl && CallSid) {
    db.prepare(`UPDATE calls SET recording_url = ? WHERE call_sid = ?`)
      .run(RecordingUrl + '.mp3', CallSid);
  }
  res.sendStatus(200);
});

// Inbound voice — someone dialed the 888 number directly
app.post('/twilio/voice', validateTwilio, (req, res) => {
  const { From } = req.body;
  const vendor = getNextVendor();

  if (!vendor) {
    return res.type('text/xml').send(`
      <Response>
        <Say voice="Polly.Joanna">Thanks for calling Local Roof Pros. Please leave a brief message and we'll have a roofer call you back shortly.</Say>
        <Record maxLength="120" action="${PUBLIC_URL}/twilio/voicemail" recordingStatusCallback="${PUBLIC_URL}/twilio/recording"/>
      </Response>
    `.trim());
  }

  // Log inbound lead
  const r = db.prepare(`
    INSERT INTO leads (name, phone, source, status, last_vendor_id)
    VALUES (?, ?, ?, ?, ?)
  `).run('Inbound caller', From || 'unknown', 'inbound-888', 'routing', vendor.id);

  markVendorCalled(vendor.id);

  db.prepare(`
    INSERT INTO calls (lead_id, vendor_id, direction, status)
    VALUES (?, ?, 'inbound', 'initiated')
  `).run(r.lastInsertRowid, vendor.id);

  res.type('text/xml').send(`
    <Response>
      <Say voice="Polly.Joanna">Connecting you to a local roofer. Please hold.</Say>
      <Dial timeout="${RING_TIMEOUT}" record="record-from-answer" recordingStatusCallback="${PUBLIC_URL}/twilio/recording" callerId="${From || TWILIO_NUMBER}">
        ${vendor.phone}
      </Dial>
    </Response>
  `.trim());
});

app.post('/twilio/voicemail', validateTwilio, (req, res) => {
  res.type('text/xml').send(`<Response><Say voice="Polly.Joanna">Thanks. We'll be in touch soon.</Say><Hangup/></Response>`);
});

// ====== ADMIN API ======

app.get('/admin', adminAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/api/vendors', adminAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM vendors ORDER BY id').all());
});

app.post('/api/vendors', adminAuth, (req, res) => {
  const { name, phone, email, company } = req.body;
  if (!name || !phone) return res.status(400).json({ error: 'Missing name or phone' });
  const clean = phone.replace(/[^\d+]/g, '');
  const e164 = clean.startsWith('+') ? clean : `+1${clean.slice(-10)}`;
  const r = db.prepare('INSERT INTO vendors (name, phone, email, company) VALUES (?, ?, ?, ?)')
    .run(name, e164, email || null, company || null);
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.patch('/api/vendors/:id/toggle', adminAuth, (req, res) => {
  const v = db.prepare('SELECT active FROM vendors WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE vendors SET active = ? WHERE id = ?').run(v.active ? 0 : 1, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/vendors/:id', adminAuth, (req, res) => {
  db.prepare('DELETE FROM vendors WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.get('/api/leads', adminAuth, (req, res) => {
  const leads = db.prepare(`
    SELECT l.*, v.name as vendor_name, v.company as vendor_company
    FROM leads l
    LEFT JOIN vendors v ON v.id = l.last_vendor_id
    ORDER BY l.created_at DESC
    LIMIT 200
  `).all();
  res.json(leads);
});

app.get('/api/calls', adminAuth, (req, res) => {
  const calls = db.prepare(`
    SELECT c.*, v.name as vendor_name, l.name as lead_name, l.phone as lead_phone
    FROM calls c
    LEFT JOIN vendors v ON v.id = c.vendor_id
    LEFT JOIN leads l ON l.id = c.lead_id
    ORDER BY c.created_at DESC
    LIMIT 200
  `).all();
  res.json(calls);
});

app.get('/api/stats', adminAuth, (req, res) => {
  const stats = {
    totalLeads: db.prepare('SELECT COUNT(*) as c FROM leads').get().c,
    todayLeads: db.prepare(`SELECT COUNT(*) as c FROM leads WHERE created_at > strftime('%s','now','-1 day')`).get().c,
    activeVendors: db.prepare('SELECT COUNT(*) as c FROM vendors WHERE active = 1').get().c,
    connectedToday: db.prepare(`SELECT COUNT(*) as c FROM leads WHERE status = 'connected' AND created_at > strftime('%s','now','-1 day')`).get().c
  };
  res.json(stats);
});

app.get('/health', (req, res) => res.json({ ok: true, time: Date.now() }));

app.listen(PORT, () => {
  console.log(`Local Roof Pros listening on :${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL}`);
  console.log(`Twilio number: ${TWILIO_NUMBER || '(not set)'}`);
});
