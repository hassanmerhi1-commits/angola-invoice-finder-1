/**
 * Shared customer (31x) / supplier (32x) leaf account resolution for COA posting.
 * Payments, purchases, and master-data create must all resolve the same 8-digit leaf —
 * never silently fall back to parent 311/321 when a leaf exists or can be created.
 */
const { randomUUID } = require('crypto');
const { runOptionalInSavepoint } = require('./pgSavepoint');

const CLIENT_GROUP_CODE = '31';
const CLIENT_PARENT_CODE = '311';
const SUPPLIER_GROUP_CODE = '32';
const SUPPLIER_PARENT_CODE = '321';
const CASH_GROUP_CODE = '45';
const CASH_PARENT_CODE = '45';
const ENTITY_ACCOUNT_CODE_LENGTH = 8;

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeNif(value) {
  return String(value || '').replace(/\s/g, '').trim() || null;
}

function nextEntityAccountCode(parentCode, existingCodes, nestedHeaderCodes) {
  const parent = String(parentCode || '').trim();
  // A leaf is exactly 8 digits. A parent that is already 8 digits must not grow a 9th.
  if (!parent || parent.length >= ENTITY_ACCOUNT_CODE_LENGTH) return '';
  const headers = (nestedHeaderCodes || []).filter(
    (h) => h && h !== parent && String(h).startsWith(parent) && String(h).length > parent.length && String(h).length < ENTITY_ACCOUNT_CODE_LENGTH,
  );
  const suffixLen = ENTITY_ACCOUNT_CODE_LENGTH - parent.length;
  const maxSeq = existingCodes.reduce((max, code) => {
    const value = String(code || '').trim();
    if (!value.startsWith(parent) || value.length !== ENTITY_ACCOUNT_CODE_LENGTH) return max;
    if (headers.some((h) => value.startsWith(h))) return max;
    const parsed = Number(value.slice(parent.length));
    return Number.isFinite(parsed) ? Math.max(max, parsed) : max;
  }, 0);
  return `${parent}${String(maxSeq + 1).padStart(suffixLen, '0')}`;
}

function isTruthyFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function isActiveFlag(value) {
  return value !== false && value !== 0 && value !== '0' && value !== 'false';
}

/** Compact 3211 / 3112 / 4511 slot — used by old leaves and new category headers. */
function isCompactEntityCode(code) {
  const c = String(code || '').trim();
  if (c.startsWith(SUPPLIER_PARENT_CODE) && c.length > SUPPLIER_PARENT_CODE.length && c.length < ENTITY_ACCOUNT_CODE_LENGTH) {
    return true;
  }
  if (c.startsWith(CLIENT_PARENT_CODE) && c.length > CLIENT_PARENT_CODE.length && c.length < ENTITY_ACCOUNT_CODE_LENGTH) {
    return true;
  }
  if (c.startsWith(CASH_PARENT_CODE) && c !== CASH_PARENT_CODE && c.length < ENTITY_ACCOUNT_CODE_LENGTH) {
    return true;
  }
  return false;
}

function nextCompactChildCode(parentCode, existingCodes) {
  const parent = String(parentCode || '').trim();
  // The next group must stay shorter than 8 so it cannot occupy a leaf number.
  if (!parent || parent.length >= ENTITY_ACCOUNT_CODE_LENGTH - 1) return '';
  const used = new Set((existingCodes || []).map((c) => String(c || '').trim()));
  let n = 1;
  while (used.has(`${parent}${n}`)) n += 1;
  const candidate = `${parent}${n}`;
  if (candidate.length >= ENTITY_ACCOUNT_CODE_LENGTH) return '';
  return candidate;
}

/** 321 itself or a compact header under it (3211, 32111). Not an 8-digit supplier leaf. */
function isSupplierCategoryParent(code) {
  const c = String(code || '').trim();
  return c === SUPPLIER_PARENT_CODE
    || (c.startsWith(SUPPLIER_PARENT_CODE) && c.length > SUPPLIER_PARENT_CODE.length && c.length < ENTITY_ACCOUNT_CODE_LENGTH);
}

/** 311 itself or a compact header under it (3111, 31111). */
function isClientCategoryParent(code) {
  const c = String(code || '').trim();
  return c === CLIENT_PARENT_CODE
    || (c.startsWith(CLIENT_PARENT_CODE) && c.length > CLIENT_PARENT_CODE.length && c.length < ENTITY_ACCOUNT_CODE_LENGTH);
}

/** 45 itself or a compact header under it (451, 4511). */
function isCashCategoryParent(code) {
  const c = String(code || '').trim();
  return c === CASH_PARENT_CODE
    || (c.startsWith(CASH_PARENT_CODE) && c.length > CASH_PARENT_CODE.length && c.length < ENTITY_ACCOUNT_CODE_LENGTH);
}

/** Any tab: 43, 4311, 71, 7111… can parent an 8-digit child. */
function isCompactCategoryParent(code) {
  const c = String(code || '').trim();
  return /^\d+$/.test(c) && c.length >= 2 && c.length < ENTITY_ACCOUNT_CODE_LENGTH;
}

function isEightDigitEntityLeaf(code) {
  const c = String(code || '').trim();
  return c.length >= ENTITY_ACCOUNT_CODE_LENGTH && /^(3[12]|45)/.test(c);
}

function normalizeEntityName(value) {
  return cleanText(value)
    .replace(/[.,]/g, ' ')
    .replace(/\b(lda|ltda|sa|s\.a|sarl|llc|inc|co)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * NIFs live inside the free-text `description` ("NIF: 5417003210008"). Splitting on
 * non-alphanumerics gives whole identifiers, so a short NIF can no longer match as a
 * fragment of a longer one belonging to a different entity.
 */
function descriptionNifTokens(description) {
  return cleanText(description)
    .split(/[^0-9a-zA-Z]+/)
    .filter((token) => token.length >= 4)
    .map((token) => token.toLowerCase());
}

/**
 * Company suffixes are already stripped by normalizeEntityName, so containment is
 * only allowed to absorb a couple of leftover characters. A whole extra word means a
 * different party — "BASEL ANGOLA" and "BASEL ANGOLA SOYO" are two suppliers.
 */
function namesRelated(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 3) return false;
  if (a.length >= 5 && b.includes(a)) return true;
  if (b.length >= 5 && a.includes(b)) return true;
  return false;
}

async function findEntityLeafCode(client, groupCode, parentCode, name, nif) {
  const normalizedName = cleanText(name);
  const normalizedNif = normalizeNif(nif);
  if (!normalizedName && !normalizedNif) return null;

  const candidates = await client.query(
    `SELECT code, name, description FROM chart_of_accounts
     WHERE code LIKE $1
       AND code <> $2
       AND LENGTH(CAST(code AS TEXT)) > LENGTH($2)
       AND is_header IS NOT TRUE
       AND is_active IS NOT FALSE
     ORDER BY LENGTH(CAST(code AS TEXT)) DESC, code`,
    [`${groupCode}%`, parentCode],
  ).catch(() => ({ rows: [] }));
  const rows = candidates.rows || [];

  const wantExact = normalizedName.toLowerCase();
  if (wantExact) {
    const exact = rows.find((row) => cleanText(row.name).toLowerCase() === wantExact);
    if (exact) return exact.code;
  }

  const want = normalizeEntityName(normalizedName);
  const wantNif = normalizedNif ? normalizedNif.toLowerCase() : '';

  // A NIF hit is only trusted when the account name belongs to the same entity.
  // Otherwise a shared or mistyped NIF would post onto someone else's ledger.
  if (wantNif) {
    for (const row of rows) {
      if (!descriptionNifTokens(row.description).includes(wantNif)) continue;
      if (!want || namesRelated(want, normalizeEntityName(row.name))) return row.code;
    }
  }

  if (!want || want.length < 3) return null;
  let best = null;
  let bestDelta = Infinity;
  for (const row of rows) {
    const got = normalizeEntityName(row.name);
    if (!got || !namesRelated(want, got)) continue;
    const delta = Math.abs(got.length - want.length);
    if (delta < bestDelta) {
      best = row.code;
      bestDelta = delta;
    }
  }
  return best;
}

/** Leaves under this group whose description carries this NIF, active or not. */
async function findLeavesByNif(client, groupCode, parentCode, nif) {
  const want = normalizeNif(nif);
  if (!want) return [];
  const candidates = await client.query(
    `SELECT id, code, name, description, is_active FROM chart_of_accounts
     WHERE code LIKE $1
       AND code <> $2
       AND LENGTH(CAST(code AS TEXT)) > LENGTH($2)
       AND is_header IS NOT TRUE
     ORDER BY code`,
    [`${groupCode}%`, parentCode],
  ).catch(() => ({ rows: [] }));
  const token = want.toLowerCase();
  return (candidates.rows || []).filter((row) => descriptionNifTokens(row.description).includes(token));
}

/** One leaf owns this NIF. More than one means a split we must not guess at. */
async function findUniqueNifLeaf(client, groupCode, parentCode, nif) {
  const hits = await findLeavesByNif(client, groupCode, parentCode, nif);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Keep the entity's existing leaf when the master row is renamed.
 * Match the old name first, then a NIF that belongs to exactly one leaf.
 * Returns the code, or null when there is no leaf to rename.
 */
async function syncEntityLeafIdentity(client, opts) {
  const isSupplier = opts?.entityType !== 'customer';
  const groupCode = isSupplier ? SUPPLIER_GROUP_CODE : CLIENT_GROUP_CODE;
  const parentCode = isSupplier ? SUPPLIER_PARENT_CODE : CLIENT_PARENT_CODE;
  const newName = cleanText(opts?.newName);
  const newNif = normalizeNif(opts?.newNif);
  const oldName = cleanText(opts?.oldName) || newName;
  const oldNif = normalizeNif(opts?.oldNif) || newNif;
  if (!newName) return null;

  let leafId = null;
  let code = await findEntityLeafCode(client, groupCode, parentCode, oldName, oldNif);
  if (!code && oldNif) {
    const unique = await findUniqueNifLeaf(client, groupCode, parentCode, oldNif);
    if (unique) {
      code = unique.code;
      leafId = unique.id;
    }
  }
  if (!code) return null;
  if (!leafId) {
    const row = await client.query(
      'SELECT id FROM chart_of_accounts WHERE code = $1 LIMIT 1',
      [code],
    );
    leafId = row.rows?.[0]?.id || null;
  }
  if (!leafId) return code;
  const nif = newNif || oldNif;
  await client.query(
    `UPDATE chart_of_accounts
        SET name = $1, description = $2, is_active = true, updated_at = CURRENT_TIMESTAMP
      WHERE id = $3`,
    [newName, nif ? `NIF: ${nif}` : '', leafId],
  );
  return code;
}

/**
 * A leaf for this entity may exist but be deactivated (unused accounts are
 * pruned from the chart). Reuse it instead of burning a new code.
 */
async function reactivateEntityLeaf(client, groupCode, name) {
  const target = normalizeEntityName(name);
  if (!target) return null;
  const r = await client.query(
    `SELECT id, code, name FROM chart_of_accounts
     WHERE CAST(code AS TEXT) LIKE $1
       AND LENGTH(CAST(code AS TEXT)) > 3
       AND is_header IS NOT TRUE
       AND is_active = false`,
    [`${groupCode}%`],
  ).catch(() => ({ rows: [] }));
  const match = (r.rows || []).find((row) => normalizeEntityName(row.name) === target);
  if (!match) return null;
  await client.query(`UPDATE chart_of_accounts SET is_active = true WHERE id = $1`, [match.id]);
  return match.code;
}

async function createEntityLeaf(client, opts) {
  const {
    groupCode,
    defaultParentCode,
    name,
    nif,
    parentCode,
    accountType,
    accountNature,
    logTag,
  } = opts;
  const normalizedName = cleanText(name);
  const normalizedNif = normalizeNif(nif);
  if (!normalizedName) return null;

  const existing = await findEntityLeafCode(client, groupCode, defaultParentCode, normalizedName, normalizedNif);
  if (existing) return existing;

  const dormant = await reactivateEntityLeaf(client, groupCode, normalizedName);
  if (dormant) return dormant;

  let resolvedParentCode = cleanText(parentCode) || defaultParentCode;
  if (!resolvedParentCode.startsWith(groupCode)) {
    resolvedParentCode = defaultParentCode;
  }

  let parent = await client.query(
    `SELECT id, level FROM chart_of_accounts WHERE code = $1 AND is_active = true LIMIT 1`,
    [resolvedParentCode],
  );
  if (parent.rows.length === 0 && resolvedParentCode !== defaultParentCode) {
    resolvedParentCode = defaultParentCode;
    parent = await client.query(
      `SELECT id, level FROM chart_of_accounts WHERE code = $1 AND is_active = true LIMIT 1`,
      [resolvedParentCode],
    );
  }
  if (parent.rows.length === 0) {
    resolvedParentCode = groupCode;
    parent = await client.query(
      `SELECT id, level FROM chart_of_accounts WHERE code = $1 AND is_active = true LIMIT 1`,
      [resolvedParentCode],
    );
  }
  if (parent.rows.length === 0) {
    console.warn(`[${logTag}] Parent account ${defaultParentCode}/${groupCode} not found — skipping sub-account`);
    return null;
  }

  const parentId = parent.rows[0].id;
  const childLevel = (parseInt(parent.rows[0].level, 10) || 2) + 1;
  const usedRows = await client.query(
    `SELECT code, is_header FROM chart_of_accounts WHERE CAST(code AS TEXT) LIKE $1`,
    [`${resolvedParentCode}%`],
  );
  const existingCodes = (usedRows.rows || []).map((r) => String(r.code || ''));
  const headerCodes = (usedRows.rows || [])
    .filter((r) => isTruthyFlag(r.is_header))
    .map((r) => String(r.code || ''));
  let code = nextEntityAccountCode(resolvedParentCode, existingCodes, headerCodes);
  let inserted = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await client.query(
      `INSERT INTO chart_of_accounts
       (id, code, name, description, account_type, account_nature, parent_id, level, is_header, is_active, opening_balance, current_balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, true, 0, 0)
       ON CONFLICT (code) DO NOTHING`,
      [
        randomUUID(),
        code,
        normalizedName,
        normalizedNif ? `NIF: ${normalizedNif}` : '',
        accountType,
        accountNature,
        parentId,
        childLevel,
      ],
    );
    const mine = await findEntityLeafCode(client, groupCode, defaultParentCode, normalizedName, normalizedNif);
    if (mine) {
      inserted = true;
      code = mine;
      break;
    }
    existingCodes.push(code);
    code = nextEntityAccountCode(resolvedParentCode, existingCodes, headerCodes);
  }

  await runOptionalInSavepoint(client, 'coa_children_count', async () => {
    await client.query(
      `UPDATE chart_of_accounts SET children_count = (
         SELECT COUNT(*) FROM chart_of_accounts WHERE parent_id = $1 AND is_active = true
       ) WHERE id = $1`,
      [parentId],
    );
  }, (e) => {
    console.warn(`[${logTag}] children_count update skipped:`, e.message);
  });

  const created = await findEntityLeafCode(client, groupCode, defaultParentCode, normalizedName, normalizedNif);
  const resolved = created || (inserted ? code : null);
  if (!resolved) {
    console.warn(`[${logTag}] Could not allocate a free leaf under ${resolvedParentCode} for ${normalizedName}`);
    return null;
  }
  console.log(`[${logTag}] Ensured sub-account ${resolved} — ${normalizedName}`);
  return resolved;
}

async function ensureSupplierSubAccount(client, supplierName, supplierNif, parentCode) {
  return createEntityLeaf(client, {
    groupCode: SUPPLIER_GROUP_CODE,
    defaultParentCode: SUPPLIER_PARENT_CODE,
    name: supplierName,
    nif: supplierNif,
    parentCode,
    accountType: 'liability',
    accountNature: 'credit',
    logTag: 'SUPPLIERS',
  });
}

async function ensureClientSubAccount(client, clientName, clientNif, parentCode) {
  return createEntityLeaf(client, {
    groupCode: CLIENT_GROUP_CODE,
    defaultParentCode: CLIENT_PARENT_CODE,
    name: clientName,
    nif: clientNif,
    parentCode,
    accountType: 'asset',
    accountNature: 'debit',
    logTag: 'CLIENTS',
  });
}

/**
 * Resolve the leaf COA code for a supplier or customer payment/purchase posting.
 * Creates the leaf when missing. Throws when an entity is known but no leaf can be made
 * (never silently post to bare 321/311).
 */
async function resolveEntityAccountCode(client, entityType, entityId, entityName) {
  const isSupplier = entityType === 'supplier';
  const groupCode = isSupplier ? SUPPLIER_GROUP_CODE : CLIENT_GROUP_CODE;
  const parentCode = isSupplier ? SUPPLIER_PARENT_CODE : CLIENT_PARENT_CODE;

  let name = cleanText(entityName);
  let nif = null;

  if (entityId) {
    await runOptionalInSavepoint(client, 'load_entity', async () => {
      const table = isSupplier ? 'suppliers' : 'clients';
      const row = await client.query(
        `SELECT name, nif FROM ${table} WHERE id = $1 LIMIT 1`,
        [entityId],
      );
      if (row.rows[0]) {
        name = cleanText(row.rows[0].name) || name;
        nif = normalizeNif(row.rows[0].nif);
      }
    }, (e) => {
      console.warn(`[ENTITY COA] Failed to load ${entityType} ${entityId}:`, e.message);
    });
  }

  const existing = await findEntityLeafCode(client, groupCode, parentCode, name, nif);
  if (existing) return existing;

  if (name) {
    const created = isSupplier
      ? await ensureSupplierSubAccount(client, name, nif)
      : await ensureClientSubAccount(client, name, nif);
    if (created) return created;
  }

  // Never silently post to bare 321/311 when we have an entity — fail loud.
  if (name || entityId) {
    throw new Error(
      `Could not resolve ${isSupplier ? 'supplier' : 'customer'} COA leaf`
      + (name ? ` for "${name}"` : '')
      + ` (parent ${parentCode}). Create the account under ${parentCode} first.`,
    );
  }
  return parentCode;
}

function extractNifFromDescription(description) {
  const match = cleanText(description).match(/NIF:\s*([^\s]+)/i);
  return normalizeNif(match ? match[1] : '');
}

function isEntityLedgerCode(code, groupCode) {
  const c = String(code || '').trim();
  if (groupCode === SUPPLIER_GROUP_CODE) {
    return c.startsWith(SUPPLIER_PARENT_CODE) && c.length > SUPPLIER_PARENT_CODE.length;
  }
  if (groupCode === CLIENT_GROUP_CODE) {
    return c.startsWith(CLIENT_PARENT_CODE) && c.length > CLIENT_PARENT_CODE.length;
  }
  return c.startsWith(groupCode) && c.length >= ENTITY_ACCOUNT_CODE_LENGTH;
}

/**
 * When a customer (31x) / supplier (32x) leaf is renamed in the chart, keep the
 * matching row on clients / suppliers in lockstep. Prefer NIF, then a unique
 * exact old-name match — never rename two masters from one ambiguous name.
 */
async function syncLinkedEntityNameFromCoa(dbOrClient, opts) {
  const code = String(opts?.code || '').trim();
  const isSupplier = isEntityLedgerCode(code, SUPPLIER_GROUP_CODE);
  const isClient = isEntityLedgerCode(code, CLIENT_GROUP_CODE);
  if (!isSupplier && !isClient) return { table: null, updated: 0 };

  const table = isSupplier ? 'suppliers' : 'clients';
  const newName = cleanText(opts?.newName);
  const oldName = cleanText(opts?.oldName);
  const nif = normalizeNif(opts?.nif) || extractNifFromDescription(opts?.description);
  if (!newName || (oldName && newName.toLowerCase() === oldName.toLowerCase())) {
    return { table, updated: 0 };
  }

  const run = (sql, params) => dbOrClient.query(sql, params);

  if (nif) {
    const byNif = await run(
      `UPDATE ${table}
          SET name = $1, updated_at = CURRENT_TIMESTAMP
        WHERE REPLACE(REPLACE(COALESCE(nif, ''), ' ', ''), '-', '') = $2
        RETURNING id`,
      [newName, nif],
    );
    if ((byNif.rowCount || byNif.rows?.length || 0) > 0) {
      return { table, updated: byNif.rowCount || byNif.rows.length };
    }
  }

  if (!oldName) return { table, updated: 0 };

  const matches = await run(
    `SELECT id FROM ${table} WHERE LOWER(TRIM(name)) = LOWER($1)`,
    [oldName],
  );
  if ((matches.rows || []).length !== 1) return { table, updated: 0 };

  await run(
    `UPDATE ${table}
        SET name = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2`,
    [newName, matches.rows[0].id],
  );
  return { table, updated: 1 };
}

async function findLinkedEntityRow(dbOrClient, opts) {
  const code = String(opts?.code || '').trim();
  const isSupplier = isEntityLedgerCode(code, SUPPLIER_GROUP_CODE);
  const isClient = isEntityLedgerCode(code, CLIENT_GROUP_CODE);
  if (!isSupplier && !isClient) return { table: null, id: null };

  const table = isSupplier ? 'suppliers' : 'clients';
  const name = cleanText(opts?.name);
  const nif = normalizeNif(opts?.nif) || extractNifFromDescription(opts?.description);
  const run = (sql, params) => dbOrClient.query(sql, params);

  if (nif) {
    const byNif = await run(
      `SELECT id FROM ${table}
        WHERE REPLACE(REPLACE(COALESCE(nif, ''), ' ', ''), '-', '') = $1
        LIMIT 1`,
      [nif],
    );
    if (byNif.rows?.[0]?.id) return { table, id: byNif.rows[0].id };
  }

  if (!name) return { table, id: null };
  const matches = await run(
    `SELECT id FROM ${table} WHERE LOWER(TRIM(name)) = LOWER($1)`,
    [name],
  );
  if ((matches.rows || []).length !== 1) return { table, id: null };
  return { table, id: matches.rows[0].id };
}

/**
 * Remove the matching supplier / client row when its chart leaf is deleted.
 * Same match rules as rename: NIF first, then a unique exact name.
 * Purchase documents keep their stored supplier_name.
 */
async function deleteLinkedEntityFromCoa(dbOrClient, opts) {
  const found = await findLinkedEntityRow(dbOrClient, opts);
  if (!found.table || !found.id) return { table: found.table, updated: 0 };

  const result = await dbOrClient.query(
    `DELETE FROM ${found.table} WHERE id = $1`,
    [found.id],
  );
  return { table: found.table, updated: result.rowCount || result.rows?.length || 1 };
}

async function refreshChildrenCount(client, parentId) {
  if (!parentId) return;
  await runOptionalInSavepoint(client, 'coa_children_count', async () => {
    await client.query(
      `UPDATE chart_of_accounts SET children_count = (
         SELECT COUNT(*) FROM chart_of_accounts WHERE parent_id = $1 AND is_active IS NOT FALSE
       ) WHERE id = $1`,
      [parentId],
    );
  }, () => {});
}

async function accountHasJournalLines(client, row) {
  const entries = await client.query(
    `SELECT id FROM journal_entry_lines
      WHERE CAST(account_id AS TEXT) = CAST($1 AS TEXT)
         OR CAST(account_id AS TEXT) = CAST($2 AS TEXT)
      LIMIT 1`,
    [row.id, row.code],
  );
  return (entries.rows || []).length > 0;
}

/**
 * Move a compact 3211-style supplier/client leaf to an 8-digit code so 3211 can
 * become a category header. Journals that stored the old PGC code are rewritten.
 */
async function recodeOccupyingLeaf(client, row) {
  const code = String(row.code || '').trim();
  let parentCode = code.startsWith(CLIENT_PARENT_CODE)
    ? CLIENT_PARENT_CODE
    : code.startsWith(SUPPLIER_PARENT_CODE)
      ? SUPPLIER_PARENT_CODE
      : code.startsWith(CASH_PARENT_CODE)
        ? CASH_PARENT_CODE
        : code.slice(0, Math.max(1, code.length - 1));
  if (row.parent_id) {
    const parent = await client.query(
      'SELECT code FROM chart_of_accounts WHERE id = $1 LIMIT 1',
      [row.parent_id],
    );
    const got = String(parent.rows?.[0]?.code || '').trim();
    if (got) parentCode = got;
  }

  const usedRows = await client.query(
    `SELECT code, is_header FROM chart_of_accounts WHERE CAST(code AS TEXT) LIKE $1`,
    [`${parentCode}%`],
  );
  const existingCodes = (usedRows.rows || [])
    .map((r) => String(r.code || ''))
    .filter((c) => c && c !== code);
  const headerCodes = (usedRows.rows || [])
    .filter((r) => isTruthyFlag(r.is_header))
    .map((r) => String(r.code || ''));
  const newCode = nextEntityAccountCode(parentCode, existingCodes, headerCodes);
  const parent = await client.query(
    'SELECT id FROM chart_of_accounts WHERE code = $1 LIMIT 1',
    [parentCode],
  );
  await client.query(
    `UPDATE chart_of_accounts
        SET code = $1,
            parent_id = COALESCE($2, parent_id),
            is_header = false,
            is_active = true,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $3`,
    [newCode, parent.rows?.[0]?.id || null, row.id],
  );
  await rewriteStoredSupplierAccountCode(client, code, newCode);
  return { oldCode: code, newCode, id: row.id };
}

/**
 * Decide how to take a COA code: insert, reactivate an unused row, or move an
 * old compact supplier leaf (3211) to 32100001 so the number can be a category.
 */
async function claimChartAccountCode(client, opts) {
  const code = String(opts?.code || '').trim();
  const wantHeader = !!opts?.isHeader;
  if (!code) throw new Error('Account code is required');

  const existing = await client.query(
    `SELECT id, code, name, description, is_active, is_header, parent_id
       FROM chart_of_accounts WHERE code = $1 LIMIT 1`,
    [code],
  );
  const row = existing.rows?.[0];
  if (!row) return { action: 'insert', code };

  const header = isTruthyFlag(row.is_header);
  const active = isActiveFlag(row.is_active);
  const nifLeaf = /NIF\s*:/i.test(String(row.description || ''));
  const compactLeaf = (
    (isCompactEntityCode(row.code) && (!header || nifLeaf))
    || (!header && String(row.code || '').length < ENTITY_ACCOUNT_CODE_LENGTH && String(row.code || '').trim() !== CASH_PARENT_CODE)
  );

  if (wantHeader && compactLeaf) {
    const recoded = await recodeOccupyingLeaf(client, row);
    return { action: 'insert', code, recoded };
  }

  if (wantHeader && header) {
    return { action: 'reuse', row };
  }

  if (!active) {
    const busy = await accountHasJournalLines(client, row);
    if (!busy) return { action: 'reuse', row };
    if (compactLeaf) {
      const recoded = await recodeOccupyingLeaf(client, row);
      return { action: 'insert', recoded };
    }
  }

  const used = await client.query('SELECT code, is_header FROM chart_of_accounts');
  const usedCodes = (used.rows || []).map((r) => String(r.code || '').trim());
  const headerCodes = (used.rows || [])
    .filter((r) => isTruthyFlag(r.is_header))
    .map((r) => String(r.code || '').trim());
  const parent = inferParentFromLeafCode(code, usedCodes);
  if (!wantHeader && code.length >= ENTITY_ACCOUNT_CODE_LENGTH) {
    return {
      action: 'insert',
      code: nextEntityAccountCode(parent, usedCodes, headerCodes),
    };
  }
  const suggestion = nextCompactChildCode(parent, usedCodes);
  const err = new Error(`A conta ${code} já existe (${row.name}). Tente ${suggestion}.`);
  err.code = 'CODE_EXISTS';
  err.existing = { code: row.code, name: row.name };
  err.suggestion = suggestion;
  throw err;
}

function inferParentFromLeafCode(code, existingCodes) {
  const value = String(code || '').trim();
  const compact = (existingCodes || [])
    .map((item) => String(item || '').trim())
    .filter((item) => item && value.startsWith(item) && item.length < value.length && item.length < ENTITY_ACCOUNT_CODE_LENGTH)
    .sort((a, b) => b.length - a.length);
  if (compact[0]) return compact[0];
  if (value.startsWith(SUPPLIER_PARENT_CODE)) return SUPPLIER_PARENT_CODE;
  if (value.startsWith(CLIENT_PARENT_CODE)) return CLIENT_PARENT_CODE;
  if (value.startsWith(CASH_PARENT_CODE)) return CASH_PARENT_CODE;
  return value.slice(0, Math.max(1, value.length - 1));
}

async function promoteToCategoryHeader(client, parentId) {
  if (!parentId) return;
  await client.query(
    `UPDATE chart_of_accounts
        SET is_header = true, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
        AND is_header IS NOT TRUE
        AND LENGTH(CAST(code AS TEXT)) < $2`,
    [parentId, ENTITY_ACCOUNT_CODE_LENGTH],
  ).catch(() => {});
}

let journalAccountIdKind = null;

/** PostgreSQL stores the account UUID. Writing a chart code into that column aborts the renumber. */
async function journalAccountIdKindOf(client) {
  if (journalAccountIdKind) return journalAccountIdKind;
  try {
    const found = await client.query(
      `SELECT data_type
         FROM information_schema.columns
        WHERE table_name = 'journal_entry_lines' AND column_name = 'account_id'
        LIMIT 1`,
    );
    const kind = String(found.rows?.[0]?.data_type || '').toLowerCase();
    journalAccountIdKind = kind === 'uuid' ? 'uuid' : 'text';
  } catch (_) {
    journalAccountIdKind = 'text';
  }
  return journalAccountIdKind;
}

let rewriteSavepointSeq = 0;

async function runRewrite(client, sql, params) {
  const name = `coa_rw_${++rewriteSavepointSeq}`;
  let savepoint = false;
  try {
    await client.query(`SAVEPOINT ${name}`);
    savepoint = true;
  } catch (_) {
    savepoint = false;
  }
  try {
    await client.query(sql, params);
    if (savepoint) await client.query(`RELEASE SAVEPOINT ${name}`);
  } catch (err) {
    if (!savepoint) throw err;
    try { await client.query(`ROLLBACK TO SAVEPOINT ${name}`); } catch (_) { /* already cleared */ }
    try { await client.query(`RELEASE SAVEPOINT ${name}`); } catch (_) { /* already cleared */ }
  }
}

async function rewriteStoredSupplierAccountCode(client, oldCode, newCode) {
  if (!oldCode || !newCode || oldCode === newCode) return;
  // UUID lines already point at the account. Do not write a chart code into that column.
  if ((await journalAccountIdKindOf(client)) !== 'uuid') {
    await runRewrite(
      client,
      `UPDATE journal_entry_lines
          SET account_id = $1
        WHERE CAST(account_id AS TEXT) = CAST($2 AS TEXT)`,
      [newCode, oldCode],
    );
  }
  await runRewrite(
    client,
    `UPDATE purchase_invoices
        SET supplier_account_code = $1
      WHERE CAST(supplier_account_code AS TEXT) = CAST($2 AS TEXT)`,
    [newCode, oldCode],
  );
  await runRewrite(
    client,
    `UPDATE bank_accounts
        SET gl_account_code = $1
      WHERE CAST(gl_account_code AS TEXT) = CAST($2 AS TEXT)`,
    [newCode, oldCode],
  );
  await runRewrite(
    client,
    `UPDATE expenses
        SET gl_account_code = $1
      WHERE CAST(gl_account_code AS TEXT) = CAST($2 AS TEXT)`,
    [newCode, oldCode],
  );
  await runRewrite(
    client,
    `UPDATE caixas
        SET gl_account_code = $1
      WHERE CAST(gl_account_code AS TEXT) = CAST($2 AS TEXT)`,
    [newCode, oldCode],
  );
  await runRewrite(
    client,
    `UPDATE branches
        SET sales_account_code = $1
      WHERE CAST(sales_account_code AS TEXT) = CAST($2 AS TEXT)`,
    [newCode, oldCode],
  );
  await runRewrite(
    client,
    `UPDATE branches
        SET purchase_account_code = $1
      WHERE CAST(purchase_account_code AS TEXT) = CAST($2 AS TEXT)`,
    [newCode, oldCode],
  );
  await runRewrite(
    client,
    `UPDATE branches
        SET return_account_code = $1
      WHERE CAST(return_account_code AS TEXT) = CAST($2 AS TEXT)`,
    [newCode, oldCode],
  );
}

function retiredLeafCode(id) {
  return `z${String(id || '').replace(/-/g, '').slice(0, 19)}`;
}

function longestHeaderPrefix(code, headerCodesLongestFirst) {
  const value = String(code || '').trim();
  for (const header of headerCodesLongestFirst) {
    if (eightDigitLeafSuffix(header, value) != null) return header;
  }
  return '';
}

const CODE_TAB_PREFIXES = [
  ['31', 'clientes'],
  ['32', 'fornecedores'],
  ['45', 'caixa'],
  ['42', 'bancos'],
  ['43', 'bancos'],
  ['44', 'bancos'],
  ['36', 'funcionarios'],
  ['72', 'funcionarios'],
];

function inferLeafTab(row) {
  const code = String(row?.code || '');
  for (const [prefix, tab] of CODE_TAB_PREFIXES) {
    if (code.startsWith(prefix)) return tab;
  }
  const type = String(row?.account_type || '');
  if (type === 'revenue') return 'recebimentos';
  if (type === 'expense' || code.startsWith('2')) return 'custos';
  if (type === 'equity') return 'capital';
  return 'ativos';
}

/** Same rule as the chart tabs: an explicit tab wins, then the parent tab, then the code. */
function resolveLeafTab(row, byId) {
  let current = row;
  const seen = new Set();
  while (current && current.id != null && !seen.has(String(current.id))) {
    seen.add(String(current.id));
    const explicit = String(current.display_tab || '').trim();
    if (explicit) return explicit;
    const parentId = current.parent_id ? String(current.parent_id) : '';
    current = parentId && byId ? byId.get(parentId) : null;
  }
  return inferLeafTab(row);
}

/**
 * Active 8-digit leaves under one group become 00001, 00002, 00003…
 * The group is the longest shorter account number the leaf starts with
 * (31100005 and 31100014 share 311). Accounts on the same chart tab are
 * packed together, so a customer list cannot skip from 31100005 to 31100014
 * while other tabs hold the numbers in between. A hidden leaf is parked off
 * the number line. A leaf under a deeper group (31110001 under 3111) stays.
 */
function planLeafCodeCompaction(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const byId = new Map(list.filter((row) => row?.id != null).map((row) => [String(row.id), row]));
  const headerCodes = list
    .map((row) => String(row?.code || '').trim())
    .filter((code) => code && !code.startsWith('z') && /^\d+$/.test(code) && code.length < ENTITY_ACCOUNT_CODE_LENGTH)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  const byHeader = new Map();
  for (const row of list) {
    if (isTruthyFlag(row?.is_header)) continue;
    const code = String(row?.code || '').trim();
    if (!/^\d{8}$/.test(code)) continue;
    const header = longestHeaderPrefix(code, headerCodes);
    if (!header) continue;
    // 61300000 is the system's general account under 613. Packing it to 61300001
    // rewrites the number on every restart and makes the next chart load scan
    // invoices, sales and journals to follow the move.
    if (/^0+$/.test(code.slice(header.length))) continue;
    if (!byHeader.has(header)) byHeader.set(header, []);
    byHeader.get(header).push(row);
  }
  const moves = [];
  for (const [parentCode, children] of byHeader) {
    const leafIds = new Set(children.map((row) => String(row.id)));
    const occupied = new Set(
      list
        .filter((row) => !leafIds.has(String(row.id)))
        .map((row) => String(row.code || '').trim())
        .filter(Boolean),
    );
    const active = [];
    for (const row of children) {
      const seq = eightDigitLeafSuffix(parentCode, row.code);
      if (seq == null) continue;
      if (isActiveFlag(row.is_active)) active.push({ ...row, seq, tab: resolveLeafTab(row, byId) });
      else if (!String(row.code || '').startsWith('z')) {
        moves.push({
          id: row.id,
          oldCode: String(row.code),
          newCode: retiredLeafCode(row.id),
        });
      }
    }
    const blocks = new Map();
    for (const row of active) {
      if (!blocks.has(row.tab)) blocks.set(row.tab, []);
      blocks.get(row.tab).push(row);
    }
    const ordered = [...blocks.values()]
      .map((block) => block.sort((a, b) => a.seq - b.seq || String(a.id).localeCompare(String(b.id))))
      .sort((a, b) => a[0].seq - b[0].seq || String(a[0].tab).localeCompare(String(b[0].tab)));
    const used = new Set(occupied);
    let seq = 1;
    for (const block of ordered) {
      for (const row of block) {
        let newCode = eightDigitCodeForSuffix(parentCode, seq);
        while (used.has(newCode)) {
          seq += 1;
          newCode = eightDigitCodeForSuffix(parentCode, seq);
        }
        used.add(newCode);
        seq += 1;
        if (String(row.code) !== newCode) {
          moves.push({ id: row.id, oldCode: String(row.code), newCode });
        }
      }
    }
  }
  return moves;
}

let chartMoveSeq = 0;

/** One chart write must not throw away the rest of the renumber. */
async function runChartUpdate(client, sql, params) {
  const name = `coa_mv_${++chartMoveSeq}`;
  let savepoint = false;
  try {
    await client.query(`SAVEPOINT ${name}`);
    savepoint = true;
  } catch (_) {
    savepoint = false;
  }
  try {
    await client.query(sql, params);
    if (savepoint) await client.query(`RELEASE SAVEPOINT ${name}`);
    return true;
  } catch (err) {
    if (!savepoint) throw err;
    try { await client.query(`ROLLBACK TO SAVEPOINT ${name}`); } catch (_) { /* already cleared */ }
    try { await client.query(`RELEASE SAVEPOINT ${name}`); } catch (_) { /* already cleared */ }
    console.warn('[SCHEMA] chart code update skipped:', err.message);
    return false;
  }
}

/**
 * Park every moving account, then write the packed numbers.
 * Does not touch journal lines. Those stay on the account id.
 */
async function applyChartCodeMoves(client, moves) {
  if (!moves.length) return [];
  const parked = moves.filter((move) => String(move.newCode).startsWith('z'));
  const packed = moves
    .filter((move) => !String(move.newCode).startsWith('z'))
    .sort((a, b) => String(a.newCode).localeCompare(String(b.newCode), undefined, { numeric: true }));
  const parkedIds = new Set();
  for (const move of moves) {
    const ok = await runChartUpdate(
      client,
      'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [retiredLeafCode(move.id), move.id],
    );
    if (ok) parkedIds.add(String(move.id));
  }
  const applied = [];
  for (const move of parked) {
    if (!parkedIds.has(String(move.id))) continue;
    const ok = await runChartUpdate(
      client,
      'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [move.newCode, move.id],
    );
    if (ok) applied.push(move);
  }
  for (const move of packed) {
    if (!parkedIds.has(String(move.id))) continue;
    const ok = await runChartUpdate(
      client,
      'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [move.newCode, move.id],
    );
    if (ok) applied.push(move);
    else {
      await runChartUpdate(
        client,
        'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [move.oldCode, move.id],
      );
    }
  }
  return applied;
}

/**
 * Moves can chain or swap (A→B while B→C). Rewriting one by one would send A's
 * records on to C, so every old code first becomes a unique token, then each
 * token becomes its new code. Both passes share one transaction.
 */
async function rewriteMovedCodes(dbOrClient, moves) {
  const real = (moves || []).filter((move) =>
    move?.oldCode && move?.newCode && String(move.oldCode) !== String(move.newCode));
  if (!real.length) return;
  let client = dbOrClient;
  let release = null;
  if (dbOrClient?.pool && typeof dbOrClient.pool.connect === 'function') {
    client = await dbOrClient.pool.connect();
    release = () => client.release();
  }
  const runTag = Date.now().toString(36);
  const token = (i) => `#mv${runTag}${i}`;
  try {
    if (release) await client.query('BEGIN');
    for (let i = 0; i < real.length; i += 1) {
      await rewriteStoredSupplierAccountCode(client, String(real[i].oldCode), token(i));
    }
    for (let i = 0; i < real.length; i += 1) {
      await rewriteStoredSupplierAccountCode(client, token(i), String(real[i].newCode));
    }
    if (release) await client.query('COMMIT');
  } catch (err) {
    if (release) {
      try { await client.query('ROLLBACK'); } catch (_) { /* already closed */ }
    }
    console.warn('[SCHEMA] chart code rewrite skipped:', err.message);
  } finally {
    if (release) release();
  }
}

const CHART_ROWS_SQL = 'SELECT id, code, name, parent_id, level, is_header, is_active, display_tab, account_type FROM chart_of_accounts';

function isOverlongLeafCode(code, isHeader) {
  const value = String(code || '').trim();
  return !isTruthyFlag(isHeader) && /^\d{9,}$/.test(value);
}

function compactParentOf(leaf, rows, byId) {
  let parent = byId.get(String(leaf.parent_id || ''));
  const seen = new Set();
  while (parent && !seen.has(String(parent.id))) {
    seen.add(String(parent.id));
    const code = String(parent.code || '').trim();
    if (isCompactCategoryParent(code)) return parent;
    parent = byId.get(String(parent.parent_id || ''));
  }
  const value = String(leaf.code || '').trim();
  for (let len = Math.min(7, value.length - 1); len >= 2; len -= 1) {
    const prefix = value.slice(0, len);
    const match = rows.find((row) => String(row.code || '').trim() === prefix && isActiveFlag(row.is_active));
    if (match && isCompactCategoryParent(String(match.code || ''))) return match;
  }
  return null;
}

/**
 * A leaf saved with 9 or more digits (451210011 under 45121001) is moved to the
 * next free 8-digit number under the nearest group. The account id stays, so
 * journals remain attached. Drawer links stored by the old number are rewritten.
 */
async function recodeOverlongLeaves(client) {
  const all = await client.query(CHART_ROWS_SQL);
  const rows = all.rows || [];
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const overlong = rows
    .filter((row) => isActiveFlag(row.is_active) && isOverlongLeafCode(row.code, row.is_header))
    .sort((a, b) => String(b.code).length - String(a.code).length || String(a.code).localeCompare(String(b.code)));
  const used = new Set(rows.map((row) => String(row.code || '').trim()));
  const moves = [];
  for (const leaf of overlong) {
    const parent = compactParentOf(leaf, rows, byId);
    if (!parent) continue;
    const parentCode = String(parent.code || '').trim();
    const family = [];
    const headers = [];
    for (const code of used) {
      if (!code.startsWith(parentCode)) continue;
      family.push(code);
    }
    for (const row of rows) {
      const code = String(row.code || '').trim();
      if (isTruthyFlag(row.is_header) && code.startsWith(parentCode)) headers.push(code);
    }
    let newCode = nextEntityAccountCode(parentCode, family, headers);
    let guard = 0;
    while (newCode && used.has(newCode) && guard < 30) {
      family.push(newCode);
      newCode = nextEntityAccountCode(parentCode, family, headers);
      guard += 1;
    }
    if (!newCode || newCode.length !== ENTITY_ACCOUNT_CODE_LENGTH || used.has(newCode)) continue;
    used.add(newCode);
    used.delete(String(leaf.code || '').trim());
    moves.push({
      id: leaf.id,
      oldCode: String(leaf.code || '').trim(),
      newCode,
      parentId: parent.id,
      level: (parseInt(parent.level, 10) || 1) + 1,
    });
  }
  const applied = [];
  for (const move of moves) {
    const parked = await runChartUpdate(
      client,
      'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [retiredLeafCode(move.id), move.id],
    );
    if (!parked) continue;
    const ok = await runChartUpdate(
      client,
      `UPDATE chart_of_accounts
          SET code = $1, parent_id = $2, level = $3, updated_at = CURRENT_TIMESTAMP
        WHERE id = $4`,
      [move.newCode, move.parentId, move.level, move.id],
    );
    if (ok) applied.push(move);
    else {
      await runChartUpdate(
        client,
        'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [move.oldCode, move.id],
      );
    }
  }
  return applied;
}

/**
 * A new leaf must be 8 digits under a group (451, 4512), never under another leaf.
 * Returns the code and parent to store. An already-valid 8-digit code is kept.
 */
async function forceEightDigitLeaf(client, { code, parentId } = {}) {
  let parent = null;
  if (parentId) {
    const row = await client.query(
      'SELECT id, code, parent_id, level FROM chart_of_accounts WHERE id = $1 LIMIT 1',
      [parentId],
    );
    parent = row.rows?.[0] || null;
  }
  const seen = new Set();
  while (
    parent
    && String(parent.code || '').trim().length >= ENTITY_ACCOUNT_CODE_LENGTH
    && parent.parent_id
    && !seen.has(String(parent.id))
  ) {
    seen.add(String(parent.id));
    const up = await client.query(
      'SELECT id, code, parent_id, level FROM chart_of_accounts WHERE id = $1 LIMIT 1',
      [parent.parent_id],
    );
    parent = up.rows?.[0] || null;
  }
  const parentCode = String(parent?.code || '').trim();
  const current = String(code || '').trim();
  const fits = /^\d{8}$/.test(current)
    && isCompactCategoryParent(parentCode)
    && current.startsWith(parentCode);
  if (fits) {
    return { code: current, parentId: parent.id, level: (parseInt(parent.level, 10) || 1) + 1 };
  }
  if (!parent || !isCompactCategoryParent(parentCode)) {
    return { code: current, parentId: parentId || null, level: null };
  }
  const used = await client.query(
    'SELECT code, is_header FROM chart_of_accounts WHERE CAST(code AS TEXT) LIKE $1',
    [`${parentCode}%`],
  );
  const next = nextEntityAccountCode(
    parentCode,
    (used.rows || []).map((row) => row.code),
    (used.rows || []).filter((row) => isTruthyFlag(row.is_header)).map((row) => row.code),
  );
  if (!next) return { code: current, parentId: parentId || null, level: null };
  return {
    code: next,
    parentId: parent.id,
    level: (parseInt(parent.level, 10) || 1) + 1,
  };
}

/** Close existing 8-digit holes on every parent. Safe to run on each server start. */
async function compactLeafCodeGaps(client) {
  const all = await client.query(CHART_ROWS_SQL);
  const moves = planLeafCodeCompaction(all.rows || []);
  const applied = await applyChartCodeMoves(client, moves);
  await rewriteMovedCodes(client, applied);
  return applied;
}

async function widenChartCodeColumn(db) {
  if (!db || db.sqlite || typeof db.query !== 'function') return;
  try {
    await db.query('ALTER TABLE chart_of_accounts ALTER COLUMN code TYPE VARCHAR(32)');
  } catch (_) { /* already wide enough, or this engine has no ALTER TYPE */ }
}

let gapCloseDone = false;

async function ensureLeafCodeGapsClosed(db) {
  if (gapCloseDone) return { moved: 0, already: true };
  if (!db || typeof db.query !== 'function') return { moved: 0 };
  await widenChartCodeColumn(db);
  // Learn the journal column type before BEGIN. A failed probe must not cancel the renumber.
  await journalAccountIdKindOf(db);
  let client = db;
  let release = null;
  let applied = [];
  let planned = 0;
  try {
    if (db.pool && typeof db.pool.connect === 'function') {
      client = await db.pool.connect();
      release = () => client.release();
      await client.query('BEGIN');
    }
    const recoded = await recodeOverlongLeaves(client);
    const all = await client.query(CHART_ROWS_SQL);
    const moves = planLeafCodeCompaction(all.rows || []);
    planned = moves.length + recoded.length;
    applied = recoded.concat(await applyChartCodeMoves(client, moves));
    if (release) await client.query('COMMIT');
  } catch (err) {
    if (release) {
      try { await client.query('ROLLBACK'); } catch (_) { /* already closed */ }
    }
    console.warn('[SCHEMA] chart number gaps:', err.message);
    return { moved: 0, error: err.message };
  } finally {
    if (release) release();
  }
  // Stored codes on invoices are updated after the chart numbers are saved.
  if (applied.length) {
    await rewriteMovedCodes(db, applied);
    const recoded = applied.filter((move) => String(move.oldCode || '').length > ENTITY_ACCOUNT_CODE_LENGTH);
    if (recoded.length) {
      console.log(`[SCHEMA] Shortened ${recoded.length} account number(s) to 8 digits: ${recoded.map((move) => `${move.oldCode}->${move.newCode}`).join(', ')}`);
    }
    if (applied.length > recoded.length) {
      console.log(`[SCHEMA] Closed ${applied.length - recoded.length} chart account number gap(s)`);
    }
  }
  if (applied.length || planned === 0) gapCloseDone = true;
  else console.warn('[SCHEMA] chart number gaps were not saved');
  return { moved: applied.length };
}

function eightDigitLeafSuffix(parentCode, code) {
  const parent = String(parentCode || '').trim();
  const value = String(code || '').trim();
  if (!parent || parent.length >= ENTITY_ACCOUNT_CODE_LENGTH) return null;
  if (!/^\d{8}$/.test(value) || !value.startsWith(parent)) return null;
  const suffix = value.slice(parent.length);
  if (!/^\d+$/.test(suffix)) return null;
  const seq = Number(suffix);
  return Number.isFinite(seq) ? seq : null;
}

function eightDigitCodeForSuffix(parentCode, seq) {
  const suffixLen = Math.max(1, ENTITY_ACCOUNT_CODE_LENGTH - String(parentCode || '').length);
  return `${parentCode}${String(seq).padStart(suffixLen, '0')}`;
}

/**
 * After an 8-digit leaf is deleted, later leaves under the same parent move
 * down one number (11100003 → 11100002). A leaf under a deeper group
 * (11110001 under 1111) is left alone. The deleted row's code is retired so
 * the unique number can be reused. Journal lines stored by UUID stay on the
 * same account; lines stored by the old code are rewritten.
 */
async function closeDeletedLeafCodeGap(client, account) {
  const code = String(account?.code || '').trim();
  if (!/^\d{8}$/.test(code) || isTruthyFlag(account?.is_header)) return [];
  const parentId = account?.parent_id || null;
  if (!parentId) return [];
  const parent = await client.query(
    'SELECT id, code FROM chart_of_accounts WHERE id = $1 LIMIT 1',
    [parentId],
  );
  const parentCode = String(parent.rows?.[0]?.code || '').trim();
  const deletedSeq = eightDigitLeafSuffix(parentCode, code);
  if (deletedSeq == null) return [];

  const siblings = await client.query(
    `SELECT id, code, is_header
       FROM chart_of_accounts
      WHERE parent_id = $1
        AND id <> $2`,
    [parentId, account.id],
  );
  const later = (siblings.rows || [])
    .map((row) => ({ ...row, seq: eightDigitLeafSuffix(parentCode, row.code) }))
    .filter((row) => row.seq != null && row.seq > deletedSeq && !isTruthyFlag(row.is_header))
    .sort((a, b) => a.seq - b.seq);

  const tombstone = retiredLeafCode(account.id);
  await client.query(
    'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [tombstone, account.id],
  );

  const moved = [];
  for (const row of later) {
    const newCode = eightDigitCodeForSuffix(parentCode, row.seq - 1);
    await client.query(
      'UPDATE chart_of_accounts SET code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [newCode, row.id],
    );
    await rewriteStoredSupplierAccountCode(client, row.code, newCode);
    moved.push({ id: row.id, oldCode: String(row.code), newCode });
  }
  return moved;
}

async function assertNotMovingIntoSelf(client, leafId, newParentId) {
  let current = newParentId;
  const seen = new Set();
  while (current) {
    if (String(current) === String(leafId)) {
      throw new Error('Cannot move an account into itself or one of its children');
    }
    if (seen.has(String(current))) break;
    seen.add(String(current));
    const row = await client.query(
      'SELECT parent_id FROM chart_of_accounts WHERE id = $1 LIMIT 1',
      [current],
    );
    current = row.rows?.[0]?.parent_id || null;
  }
}

/**
 * Move a leaf under a category parent. Same rule on every tab: 8-digit leaf
 * (32110001 under 3211, 45100001 under 451). The COA id stays so journal
 * lines stored by UUID remain valid.
 */
async function moveEntityLeafToParent(client, opts) {
  const requestedParent = cleanText(opts?.parentCode);
  let leaf = null;
  if (opts?.accountId) {
    const r = await client.query(
      `SELECT id, code, name, description, parent_id, is_header
         FROM chart_of_accounts WHERE id = $1 LIMIT 1`,
      [opts.accountId],
    );
    leaf = r.rows?.[0] || null;
  }
  if (!leaf && (opts?.name || opts?.nif)) {
    const code = await findEntityLeafCode(
      client,
      SUPPLIER_GROUP_CODE,
      SUPPLIER_PARENT_CODE,
      opts.name,
      opts.nif,
    );
    if (code) {
      const r = await client.query(
        `SELECT id, code, name, description, parent_id, is_header
           FROM chart_of_accounts WHERE code = $1 LIMIT 1`,
        [code],
      );
      leaf = r.rows?.[0] || null;
    }
  }
  if (!leaf) throw new Error('Account not found');
  if (leaf.is_header === true || leaf.is_header === 1) {
    throw new Error('Cannot move a category header — pick an account');
  }
  if (String(leaf.code || '').trim() === CASH_PARENT_CODE) {
    throw new Error('Cannot move the cash parent (45)');
  }

  const supplierLeaf = isEntityLedgerCode(leaf.code, SUPPLIER_GROUP_CODE);
  const clientLeaf = isEntityLedgerCode(leaf.code, CLIENT_GROUP_CODE);
  const cashLeaf = String(leaf.code || '').startsWith(CASH_PARENT_CODE)
    && String(leaf.code || '').trim() !== CASH_PARENT_CODE;
  const entityLeaf = isEightDigitEntityLeaf(leaf.code) || supplierLeaf || clientLeaf;
  const parentCode = requestedParent
    || (supplierLeaf ? SUPPLIER_PARENT_CODE : clientLeaf ? CLIENT_PARENT_CODE : cashLeaf ? CASH_PARENT_CODE : '');
  if (!parentCode) throw new Error('parentCode is required');

  if (supplierLeaf && !isSupplierCategoryParent(parentCode)) {
    throw new Error(`Parent ${parentCode} is not a supplier category under 321`);
  }
  if (clientLeaf && !isClientCategoryParent(parentCode)) {
    throw new Error(`Parent ${parentCode} is not a customer category under 311`);
  }
  if (cashLeaf && !isCashCategoryParent(parentCode)) {
    throw new Error(`Parent ${parentCode} is not a cash category under 45`);
  }

  const parent = await client.query(
    `SELECT id, code, level FROM chart_of_accounts
      WHERE code = $1 AND is_active IS NOT FALSE
      LIMIT 1`,
    [parentCode],
  );
  if (!parent.rows?.[0]) {
    throw new Error(`Category ${parentCode} not found`);
  }
  if (String(leaf.id) === String(parent.rows[0].id)) {
    throw new Error('Cannot move an account into itself');
  }
  await assertNotMovingIntoSelf(client, leaf.id, parent.rows[0].id);

  if (String(leaf.parent_id || '') === String(parent.rows[0].id)) {
    return { id: leaf.id, oldCode: leaf.code, newCode: leaf.code, parentCode, moved: false };
  }

  const used = await client.query('SELECT code FROM chart_of_accounts');
  const usedCodes = (used.rows || []).map((r) => r.code).filter((c) => c !== leaf.code);
  const siblings = await client.query(
    `SELECT code FROM chart_of_accounts WHERE parent_id = $1 AND is_header IS NOT TRUE`,
    [parent.rows[0].id],
  );
  const headerCodes = usedCodes.filter(
    (c) => c && c !== parentCode && String(c).startsWith(parentCode) && String(c).length < ENTITY_ACCOUNT_CODE_LENGTH,
  );
  const newCode = nextEntityAccountCode(
    parentCode,
    usedCodes.filter((c) => String(c).length === ENTITY_ACCOUNT_CODE_LENGTH),
    headerCodes,
  );
  if (usedCodes.includes(newCode)) {
    throw new Error(`Code ${newCode} is already in use`);
  }
  const newLevel = (parseInt(parent.rows[0].level, 10) || 2) + 1;
  const oldParentId = leaf.parent_id;

  await client.query(
    `UPDATE chart_of_accounts
        SET parent_id = $1, code = $2, level = $3, updated_at = CURRENT_TIMESTAMP
      WHERE id = $4`,
    [parent.rows[0].id, newCode, newLevel, leaf.id],
  );
  await rewriteStoredSupplierAccountCode(client, leaf.code, newCode);
  await refreshChildrenCount(client, oldParentId);
  await refreshChildrenCount(client, parent.rows[0].id);

  return { id: leaf.id, oldCode: leaf.code, newCode, parentCode, moved: true };
}

/** Hide an unused 32x/31x leaf after the master row is deleted. Keep it if it has journals. */
async function deactivateUnusedEntityLeaf(dbOrClient, opts) {
  const groupCode = opts?.groupCode || SUPPLIER_GROUP_CODE;
  const parentCode = opts?.parentCode || SUPPLIER_PARENT_CODE;
  const code = await findEntityLeafCode(dbOrClient, groupCode, parentCode, opts?.name, opts?.nif);
  if (!code) return { code: null, deactivated: false };

  const acc = await dbOrClient.query(
    'SELECT id, code FROM chart_of_accounts WHERE code = $1 LIMIT 1',
    [code],
  );
  if (!acc.rows?.[0]) return { code, deactivated: false };

  const entries = await dbOrClient.query(
    `SELECT id FROM journal_entry_lines
      WHERE CAST(account_id AS TEXT) = CAST($1 AS TEXT)
         OR CAST(account_id AS TEXT) = CAST($2 AS TEXT)
      LIMIT 1`,
    [acc.rows[0].id, code],
  );
  if ((entries.rows || []).length > 0) return { code, deactivated: false };

  await dbOrClient.query(
    'UPDATE chart_of_accounts SET is_active = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
    [acc.rows[0].id],
  );
  return { code, deactivated: true };
}

module.exports = {
  CLIENT_GROUP_CODE,
  CLIENT_PARENT_CODE,
  SUPPLIER_GROUP_CODE,
  SUPPLIER_PARENT_CODE,
  CASH_GROUP_CODE,
  CASH_PARENT_CODE,
  ENTITY_ACCOUNT_CODE_LENGTH,
  nextEntityAccountCode,
  nextCompactChildCode,
  recodeOverlongLeaves,
  forceEightDigitLeaf,
  isCompactEntityCode,
  isSupplierCategoryParent,
  isClientCategoryParent,
  isCashCategoryParent,
  isCompactCategoryParent,
  promoteToCategoryHeader,
  ensureSupplierSubAccount,
  ensureClientSubAccount,
  syncEntityLeafIdentity,
  resolveEntityAccountCode,
  findEntityLeafCode,
  normalizeEntityName,
  namesRelated,
  extractNifFromDescription,
  syncLinkedEntityNameFromCoa,
  deleteLinkedEntityFromCoa,
  deactivateUnusedEntityLeaf,
  moveEntityLeafToParent,
  recodeOccupyingLeaf,
  claimChartAccountCode,
  closeDeletedLeafCodeGap,
  planLeafCodeCompaction,
  compactLeafCodeGaps,
  ensureLeafCodeGapsClosed,
  rewriteMovedCodes,
};
