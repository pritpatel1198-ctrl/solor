const {
  dbClient,
  inMemoryStore,
  safeDbQuery,
  saveLocalStore,
  isDemo,
  assertWritableDb,
  unwrapWriteResult,
  fetchAllRows,
  dbReadError,
  HttpError
} = require('../config/supabase');
const { calculateEntryMetrics } = require('../utils/calculations');

async function getSettings(userId) {
  const getLocalSettings = () => {
    if (!inMemoryStore.settings[userId]) {
      inMemoryStore.settings[userId] = {
        user_id: userId,
        default_buying_rate: 2.25,
        default_selling_rate: 2.25,
        currency: '₹',
        theme: 'light',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      saveLocalStore();
    }
    return inMemoryStore.settings[userId];
  };

  if (isDemo) {
    return getLocalSettings();
  }

  // Wrong rates would silently change every amount, so a failed load is an error, not defaults
  const res = await safeDbQuery(async () => {
    return dbClient
      .from('user_settings')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
  });
  if (res.isOffline) throw dbReadError();
  if (res.error) throw new HttpError(500, `Failed to load settings: ${res.error.message}`);
  if (res.data) return res.data;

  // First use: create the default settings row
  const defaultSettings = {
    user_id: userId,
    default_buying_rate: 2.25,
    default_selling_rate: 2.25,
    currency: '₹',
    theme: 'light'
  };
  const createRes = await safeDbQuery(async () => {
    return dbClient
      .from('user_settings')
      .upsert(defaultSettings, { onConflict: 'user_id', ignoreDuplicates: true })
      .select()
      .maybeSingle();
  });
  if (createRes.isOffline) throw dbReadError();
  if (createRes.error) throw new HttpError(500, `Failed to create settings: ${createRes.error.message}`);
  return createRes.data || { ...defaultSettings };
}

async function updateSettings(userId, data) {
  const buy = parseFloat(data.default_buying_rate);
  const sell = parseFloat(data.default_selling_rate);
  const updatePayload = {
    default_buying_rate: Number.isFinite(buy) && buy >= 0 ? buy : 2.25,
    default_selling_rate: Number.isFinite(sell) && sell >= 0 ? sell : 2.25,
    // Matches the VARCHAR(10) column; the value is rendered in the UI
    currency: typeof data.currency === 'string' && data.currency.trim() ? data.currency.trim().slice(0, 10) : '₹',
    theme: data.theme === 'dark' ? 'dark' : 'light',
    updated_at: new Date().toISOString()
  };

  assertWritableDb();

  if (!isDemo) {
    const res = await safeDbQuery(async () => {
      return dbClient
        .from('user_settings')
        .upsert({ user_id: userId, ...updatePayload })
        .select()
        .single();
    });
    return unwrapWriteResult(res, 'Failed to save settings');
  }

  inMemoryStore.settings[userId] = {
    user_id: userId,
    ...(inMemoryStore.settings[userId] || {}),
    ...updatePayload
  };
  saveLocalStore();
  return inMemoryStore.settings[userId];
}

async function exportUserData(userId) {
  const settings = await getSettings(userId);

  // A backup must never be silently empty or cut off at 1000 rows
  const entries = isDemo
    ? inMemoryStore.entries.filter(e => e.user_id === userId)
    : await fetchAllRows(
      () => dbClient
        .from('daily_entries')
        .select('*')
        .eq('user_id', userId)
        .order('entry_date', { ascending: false }),
      'Failed to load entries for backup'
    );

  return {
    version: '1.0.0',
    exported_at: new Date().toISOString(),
    user_id: userId,
    settings,
    entries
  };
}

async function importUserData(userId, backupData) {
  if (!backupData || !Array.isArray(backupData.entries)) {
    throw new Error('Invalid backup file format');
  }
  assertWritableDb();

  const meterOrNull = v => (v === null || v === undefined || v === '' || isNaN(parseFloat(v)) ? null : parseFloat(v));

  // Last record per date wins, so one batch never contains the same (user_id, entry_date) twice
  const recordsByDate = new Map();
  for (const item of backupData.entries) {
    if (!item || typeof item.entry_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.entry_date)) continue;

    const metrics = calculateEntryMetrics({
      generatedUnits: item.generated_units,
      consumedUnits: item.consumed_units,
      buyingRate: item.buying_rate || backupData.settings?.default_buying_rate || 2.00,
      sellingRate: item.selling_rate || backupData.settings?.default_selling_rate || 2.25
    });

    recordsByDate.set(item.entry_date, {
      user_id: userId,
      entry_date: item.entry_date,
      ...metrics,
      opening_import_meter: meterOrNull(item.opening_import_meter),
      closing_import_meter: meterOrNull(item.closing_import_meter),
      opening_export_meter: meterOrNull(item.opening_export_meter),
      closing_export_meter: meterOrNull(item.closing_export_meter),
      notes: typeof item.notes === 'string' ? item.notes : '',
      updated_at: new Date().toISOString()
    });
  }
  const records = [...recordsByDate.values()];

  if (backupData.settings) {
    await updateSettings(userId, backupData.settings);
  }

  if (!isDemo) {
    if (records.length > 0) {
      const res = await safeDbQuery(async () => {
        return dbClient
          .from('daily_entries')
          .upsert(records, { onConflict: 'user_id,entry_date' })
          .select('id');
      });
      unwrapWriteResult(res, 'Failed to restore entries');
    }
    return { importedCount: records.length };
  }

  for (const record of records) {
    const idx = inMemoryStore.entries.findIndex(
      e => e.user_id === userId && e.entry_date === record.entry_date
    );
    if (idx >= 0) {
      inMemoryStore.entries[idx] = { ...inMemoryStore.entries[idx], ...record };
    } else {
      inMemoryStore.entries.push({
        id: record.id || (Math.random().toString(36).substring(2) + Date.now().toString(36)),
        created_at: new Date().toISOString(),
        ...record
      });
    }
  }

  saveLocalStore();
  return { importedCount: records.length };
}

module.exports = {
  getSettings,
  updateSettings,
  exportUserData,
  importUserData
};
