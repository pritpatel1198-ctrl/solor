const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const DATA_DIR = path.join(__dirname, '../data');
const LOCAL_STORE_FILE = path.join(DATA_DIR, 'local_store.json');

const DEMO_USER_ID = '42d532a5-8e20-4bed-9122-6ee8381384c4';

// Demo mode database (no Supabase configured). With Supabase it stays empty.
const inMemoryStore = {
  entries: [],
  bills: [],
  settings: {
    [DEMO_USER_ID]: {
      user_id: DEMO_USER_ID,
      default_buying_rate: 2.25,
      default_selling_rate: 2.25,
      currency: '₹',
      theme: 'light',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }
  }
};

// Supabase setup
let rawUrl = process.env.SUPABASE_URL || 'https://demo-solar.supabase.co';
const supabaseUrl = rawUrl.replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
const supabaseKey = process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.dummy_anon_key';
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || supabaseKey;

const isDemo = !process.env.SUPABASE_URL || process.env.SUPABASE_URL.includes('demo-solar');

// local_store.json is the database in demo mode only. With Supabase configured the server
// keeps no copy of user data: a stale or empty copy (e.g. on a fresh Vercel instance) used
// to be served instead of the real readings whenever one Supabase request failed.
function loadLocalStoreFromFile() {
  try {
    if (fs.existsSync(LOCAL_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_STORE_FILE, 'utf-8'));
      if (Array.isArray(parsed.entries)) inMemoryStore.entries = parsed.entries;
      if (Array.isArray(parsed.bills)) inMemoryStore.bills = parsed.bills;
      if (parsed.settings && typeof parsed.settings === 'object') {
        inMemoryStore.settings = { ...inMemoryStore.settings, ...parsed.settings };
      }
    }
  } catch (err) {
    console.warn('[Database] Failed to read local_store.json:', err.message);
  }
}

function saveLocalStore() {
  if (!isDemo) return;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(LOCAL_STORE_FILE, JSON.stringify(inMemoryStore, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[Database] Failed to save local_store.json:', err.message);
  }
}

if (isDemo) loadLocalStoreFromFile();

let supabase = null;
let supabaseAdmin = null;

if (!isDemo) {
  try {
    // Shared clients must never hold or auto-renew a user's session: refresh tokens are
    // single-use, so a server-side renewal would silently log the real user out.
    const serverAuth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
    supabase = createClient(supabaseUrl, supabaseKey, { auth: serverAuth });
    supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, { auth: serverAuth });
  } catch (err) {
    console.warn('[Database] Supabase initialization failed:', err.message);
  }
}

const dbClient = supabaseAdmin || supabase;

// A throwaway client for one sign-in/refresh, so no user session stays in server memory
function createAuthClient() {
  return createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
}

function isNetworkOrServerError(err) {
  if (!err) return false;
  const msg = (err.message || '').toLowerCase();
  const code = (err.code || '').toString();
  return (
    msg.includes('fetch failed') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    msg.includes('network') ||
    msg.includes('503') ||
    msg.includes('521') ||
    msg.includes('schema cache') ||
    code === 'PGRST002' ||
    code === 'PGRST205'
  );
}

// Every request goes to Supabase. There is no "offline mode" any more: one failed request
// used to switch the server to its local copy for 45s+ (longer on Vercel, where the recovery
// timer doesn't run between requests), so the app showed old or no data.
function reportSupabaseError(error) {
  console.warn('[Database] Supabase request failed:', error?.message || error);
}

function isSupabaseAvailable() {
  return !isDemo && Boolean(dbClient);
}

/**
 * Execute a database query with one quick retry for transient network glitches.
 * `isOffline: true` means Supabase could not be reached (the caller reports it, never hides it).
 */
async function safeDbQuery(queryFn) {
  if (!isSupabaseAvailable()) {
    return { data: null, error: { message: 'Supabase offline' }, isOffline: true };
  }

  try {
    const result = await queryFn();
    if (result && result.error && isNetworkOrServerError(result.error)) {
      await new Promise(r => setTimeout(r, 350));
      const retryResult = await queryFn();
      if (retryResult && retryResult.error && isNetworkOrServerError(retryResult.error)) {
        reportSupabaseError(retryResult.error);
        return { data: null, error: retryResult.error, isOffline: true };
      }
      return retryResult;
    }
    return result;
  } catch (err) {
    if (isNetworkOrServerError(err)) {
      try {
        await new Promise(r => setTimeout(r, 350));
        return await queryFn();
      } catch (retryErr) {
        reportSupabaseError(retryErr);
        return { data: null, error: retryErr, isOffline: true };
      }
    }
    throw err;
  }
}

/**
 * Error carrying an HTTP status for controllers to forward.
 */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function dbUnavailableError() {
  return new HttpError(503, 'Database is temporarily unavailable. Your change was NOT saved, please try again.');
}

function dbReadError() {
  return new HttpError(503, 'Could not load your data right now. Please check your connection and try again.');
}

/**
 * Every row of a query, page by page (Supabase returns at most 1000 rows per request).
 * Throws an HttpError instead of returning partial or empty data.
 */
async function fetchAllRows(buildQuery, action = 'Failed to load data') {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const res = await safeDbQuery(() => buildQuery().range(from, from + PAGE - 1));
    if (res.isOffline) throw dbReadError();
    if (res.error) throw new HttpError(500, `${action}: ${res.error.message}`);
    rows.push(...(res.data || []));
    if (!res.data || res.data.length < PAGE) return rows;
  }
}

/**
 * Throw if a write cannot be persisted to Supabase.
 * In demo mode (no Supabase configured) the local store is the database, so writes are allowed.
 */
function assertWritableDb() {
  if (!isDemo && !isSupabaseAvailable()) throw dbUnavailableError();
}

/**
 * Turn a Supabase write result into a value or a thrown error (never silently ignored).
 */
function unwrapWriteResult(res, fallbackMessage) {
  if (!res || res.isOffline) throw dbUnavailableError();
  if (res.error) {
    if (res.error.code === 'PGRST116') throw new HttpError(404, 'Entry not found');
    throw new HttpError(500, `${fallbackMessage}: ${res.error.message}`);
  }
  return res.data;
}

module.exports = {
  createAuthClient,
  HttpError,
  dbUnavailableError,
  dbReadError,
  fetchAllRows,
  assertWritableDb,
  unwrapWriteResult,
  isNetworkOrServerError,
  supabase,
  supabaseAdmin,
  dbClient,
  isDemo,
  DEMO_USER_ID,
  inMemoryStore,
  saveLocalStore,
  isSupabaseAvailable,
  reportSupabaseError,
  safeDbQuery
};
