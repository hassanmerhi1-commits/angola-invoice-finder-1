/**
 * Unified fiscal document signing — hash chain + optional RSA-SHA256 (PKCS#12).
 * Canonical string format matches existing NEXOR sales signing for backward compatibility.
 */
const crypto = require('crypto');
const db = require('../db');
const { loadActiveSigningMaterial } = require('./certificateStore');

const ENTITY_TABLE = {
  sale: { table: 'sales', numberCol: 'invoice_number', dateCol: 'created_at', totalCol: 'total' },
  credit_note: { table: 'credit_notes', numberCol: 'document_number', dateCol: 'issued_at', totalCol: 'total' },
  debit_note: { table: 'debit_notes', numberCol: 'document_number', dateCol: 'issued_at', totalCol: 'total' },
  transport_document: {
    table: 'transport_documents',
    numberCol: 'document_number',
    dateCol: 'issued_at',
    totalCol: 'total',
  },
};

function roundMoney(value) {
  return Number(value || 0).toFixed(2);
}

function buildCanonicalString({ documentDate, systemDate, documentNumber, total, previousHash }) {
  return [
    documentDate,
    systemDate,
    documentNumber,
    roundMoney(total),
    previousHash || '0',
  ].join(';');
}

function hashCanonical(canonicalString) {
  return crypto.createHash('sha256').update(canonicalString, 'utf8').digest('hex');
}

function shortHashFromFull(fullHash) {
  return String(fullHash || '').substring(0, 4).toUpperCase();
}

function rsaSignCanonical(canonicalString, privateKeyPem) {
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(canonicalString, 'utf8');
  signer.end();
  return signer.sign(privateKeyPem, 'base64');
}

const IDENT = /^[a-z_]+$/;
const columnCache = new Map();

function assertIdent(name) {
  if (!IDENT.test(String(name || ''))) throw new Error(`Invalid identifier: ${name}`);
  return name;
}

function hasRealSaftHash(hash) {
  const value = String(hash || '').trim();
  return value.length >= 4 && value !== '0' && value !== '----';
}

async function hasColumn(table, column) {
  const safeTable = assertIdent(table);
  const safeColumn = assertIdent(column);
  const key = `${db.engine}:${safeTable}.${safeColumn}`;
  if (columnCache.has(key)) return columnCache.get(key);
  let ok = false;
  if (db.engine === 'postgres') {
    const found = await db.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
       LIMIT 1`,
      [safeTable, safeColumn],
    );
    ok = found.rows.length > 0;
  } else {
    try {
      await db.query(`SELECT ${safeColumn} FROM ${safeTable} WHERE 0 = 1`);
      ok = true;
    } catch (_) {
      ok = false;
    }
  }
  columnCache.set(key, ok);
  return ok;
}

async function seriesTypeColumn(table) {
  if (await hasColumn(table, 'invoice_type')) return 'invoice_type';
  if (await hasColumn(table, 'doc_type')) return 'doc_type';
  return null;
}

/**
 * Predecessor in the same series (invoice type + number prefix), by sequence,
 * not by insert time. Two tills can otherwise both chain to the same document.
 */
async function getPreviousShortHash(client, {
  table,
  numberCol,
  branchId,
  excludeId,
  documentNumber,
  typeValue,
}) {
  const safeTable = assertIdent(table);
  const safeNumber = assertIdent(numberCol);
  const prefixExpr = `RTRIM(${safeNumber}, '0123456789')`;
  const seqExpr = `CAST(NULLIF(SUBSTR(${safeNumber}, LENGTH(${prefixExpr}) + 1), '') AS INTEGER)`;
  const order = db.engine === 'postgres'
    ? `${seqExpr} DESC NULLS LAST`
    : `${seqExpr} DESC`;
  const createdOrder = (await hasColumn(safeTable, 'created_at'))
    ? `, created_at DESC`
    : '';
  const typeCol = await seriesTypeColumn(safeTable);

  const params = [branchId, excludeId];
  let seriesClause = '';
  const docNo = String(documentNumber || '').trim();
  if (docNo) {
    params.push(docNo);
    seriesClause += ` AND ${prefixExpr} = RTRIM($${params.length}, '0123456789')`;
  }
  if (typeCol && typeValue != null && String(typeValue).trim() !== '') {
    params.push(String(typeValue));
    seriesClause += ` AND ${typeCol} IS NOT DISTINCT FROM $${params.length}`;
  }

  const result = await client.query(
    `SELECT saft_hash FROM ${safeTable}
     WHERE branch_id IS NOT DISTINCT FROM $1
       AND id != $2
       AND saft_hash IS NOT NULL
       ${seriesClause}
     ORDER BY ${order}${createdOrder}
     LIMIT 1`,
    params,
  );
  return result.rows[0]?.saft_hash || '0';
}

async function persistFiscalSignature(client, {
  entityType,
  entityId,
  documentNumber,
  branchId,
  signingKeyId,
  contentHash,
  previousHash,
  signatureData,
  algorithm,
  systemEntryDate,
}) {
  const id = crypto.randomUUID();
  const query = client.query.bind(client);
  await query(
    `INSERT INTO fiscal_signatures (
      id, entity_type, entity_id, document_number, branch_id,
      signing_key_id, content_hash, previous_hash, signature_data, algorithm, system_entry_date
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT (entity_type, entity_id) DO UPDATE SET
      document_number = EXCLUDED.document_number,
      signing_key_id = EXCLUDED.signing_key_id,
      content_hash = EXCLUDED.content_hash,
      previous_hash = EXCLUDED.previous_hash,
      signature_data = EXCLUDED.signature_data,
      algorithm = EXCLUDED.algorithm,
      system_entry_date = EXCLUDED.system_entry_date,
      signed_at = CURRENT_TIMESTAMP`,
    [
      id,
      entityType,
      entityId,
      documentNumber,
      branchId || null,
      signingKeyId || null,
      contentHash,
      previousHash || null,
      signatureData || null,
      algorithm,
      systemEntryDate || null,
    ],
  );

  if (entityType === 'sale') {
    const savepoint = 'invoice_sig';
    try {
      await query(`SAVEPOINT ${savepoint}`);
      await query(
        `INSERT INTO invoice_signatures (
          invoice_id, invoice_number, signing_key_id, signature_data, signed_content_hash, algorithm
        ) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (invoice_id) DO UPDATE SET
          signing_key_id = EXCLUDED.signing_key_id,
          signature_data = EXCLUDED.signature_data,
          signed_content_hash = EXCLUDED.signed_content_hash,
          algorithm = EXCLUDED.algorithm`,
        [
          entityId,
          documentNumber,
          signingKeyId || null,
          signatureData || null,
          contentHash,
          algorithm,
        ],
      );
      await query(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (_) {
      try {
        await query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await query(`RELEASE SAVEPOINT ${savepoint}`);
      } catch (_) { /* legacy sqlite without the table */ }
    }
  }
}

/**
 * Sign a fiscal document row already persisted in the database.
 */
async function signFiscalEntity(entityType, entityId, options = {}) {
  const config = ENTITY_TABLE[entityType];
  if (!config) throw new Error(`Unsupported entity type: ${entityType}`);
  assertIdent(config.table);

  const signingMaterial = await loadActiveSigningMaterial();
  await hasColumn(config.table, 'created_at');
  await seriesTypeColumn(config.table);
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const first = await client.query(
      `SELECT * FROM ${config.table} WHERE id = $1`,
      [entityId],
    );
    if (!first.rows.length) {
      await client.query('ROLLBACK');
      return null;
    }

    const branchKey = first.rows[0].branch_id == null ? '' : String(first.rows[0].branch_id);
    if (db.engine === 'postgres') {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('agt-sign:' || $1 || ':' || COALESCE($2, '')))`,
        [config.table, branchKey],
      );
    }

    const docRes = await client.query(
      `SELECT * FROM ${config.table} WHERE id = $1 FOR UPDATE`,
      [entityId],
    );
    if (!docRes.rows.length) {
      await client.query('ROLLBACK');
      return null;
    }
    const doc = docRes.rows[0];
    if (hasRealSaftHash(doc.saft_hash) && !options.force) {
      await client.query('COMMIT');
      return {
        alreadySigned: true,
        shortHash: doc.saft_hash,
        contentHash: null,
        previousHash: null,
        signatureData: null,
        algorithm: null,
        signingKeyId: null,
      };
    }

    const documentNumber = doc[config.numberCol];
    const branchId = doc.branch_id;
    const documentDate = doc[config.dateCol] || doc.created_at || new Date().toISOString();
    const total = options.total != null
      ? options.total
      : Number(doc[config.totalCol] ?? doc.total_weight ?? 0);
    const systemDate = options.systemDate || new Date().toISOString();
    const typeValue = doc.invoice_type != null ? doc.invoice_type : doc.doc_type;

    const previousHash = await getPreviousShortHash(client, {
      table: config.table,
      numberCol: config.numberCol,
      branchId,
      excludeId: entityId,
      documentNumber,
      typeValue,
    });
    const canonicalString = buildCanonicalString({
      documentDate,
      systemDate,
      documentNumber,
      total,
      previousHash,
    });
    const contentHash = hashCanonical(canonicalString);
    const shortHash = shortHashFromFull(contentHash);

    let signatureData = null;
    let signingKeyId = null;
    let algorithm = 'SHA-256';
    if (signingMaterial?.privateKeyPem) {
      signatureData = rsaSignCanonical(canonicalString, signingMaterial.privateKeyPem);
      signingKeyId = signingMaterial.keyId;
      algorithm = 'RSA-SHA256';
    }

    await client.query(
      `UPDATE ${config.table} SET saft_hash = $1 WHERE id = $2`,
      [shortHash, entityId],
    );

    await persistFiscalSignature(client, {
      entityType,
      entityId,
      documentNumber,
      branchId,
      signingKeyId,
      contentHash,
      previousHash,
      signatureData,
      algorithm,
      systemEntryDate: systemDate,
    });

    await client.query('COMMIT');
    return {
      canonicalString,
      contentHash,
      shortHash,
      previousHash,
      signatureData,
      algorithm,
      signingKeyId,
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

async function verifyFiscalEntity(entityType, entityId) {
  const config = ENTITY_TABLE[entityType];
  if (!config) throw new Error(`Unsupported entity type: ${entityType}`);

  const sigRes = await db.query(
    `SELECT fs.*, sk.public_key_pem
     FROM fiscal_signatures fs
     LEFT JOIN signing_keys sk ON sk.id = fs.signing_key_id
     WHERE fs.entity_type = $1 AND fs.entity_id = $2`,
    [entityType, entityId],
  );
  if (!sigRes.rows.length) {
    return { valid: false, reason: 'no_signature_record' };
  }
  const sig = sigRes.rows[0];
  if (!sig.signature_data || !sig.public_key_pem) {
    return {
      valid: true,
      mode: 'hash-only',
      contentHash: sig.content_hash,
      algorithm: sig.algorithm,
    };
  }

  const docRes = await db.query(`SELECT * FROM ${config.table} WHERE id = $1`, [entityId]);
  if (!docRes.rows.length) return { valid: false, reason: 'document_missing' };
  const doc = docRes.rows[0];
  const documentDate = doc[config.dateCol] || doc.created_at;
  const canonicalString = buildCanonicalString({
    documentDate,
    systemDate: sig.system_entry_date || sig.signed_at || documentDate,
    documentNumber: doc[config.numberCol],
    total: Number(doc[config.totalCol] ?? doc.total_weight ?? 0),
    previousHash: sig.previous_hash || '0',
  });
  const recomputed = hashCanonical(canonicalString);
  const hashValid = recomputed === sig.content_hash;

  let rsaValid = true;
  if (sig.signature_data && sig.public_key_pem) {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(canonicalString, 'utf8');
    verifier.end();
    rsaValid = verifier.verify(sig.public_key_pem, sig.signature_data, 'base64');
  }

  return {
    valid: hashValid && rsaValid,
    hashValid,
    rsaValid,
    mode: sig.signature_data ? 'rsa' : 'hash-only',
    contentHash: sig.content_hash,
    algorithm: sig.algorithm,
  };
}

async function getSigningStatus() {
  const material = await loadActiveSigningMaterial();
  const keysRes = await db.query(
    `SELECT id, key_alias, key_type, certificate_number, subject_cn, valid_from, valid_until, is_active
     FROM signing_keys ORDER BY created_at DESC`,
  ).catch(() => ({ rows: [] }));

  return {
    mode: material?.privateKeyPem ? 'rsa' : 'hash-only',
    activeKeyId: material?.keyId || null,
    activeKeyAlias: material?.keyAlias || null,
    publicKeyPem: material?.publicKeyPem || null,
    certificates: keysRes.rows.map((row) => ({
      id: row.id,
      alias: row.key_alias,
      keyType: row.key_type,
      certificateNumber: row.certificate_number,
      subjectCn: row.subject_cn,
      validFrom: row.valid_from,
      validUntil: row.valid_until,
      isActive: row.is_active === true || row.is_active === 1,
    })),
  };
}

module.exports = {
  ENTITY_TABLE,
  buildCanonicalString,
  hashCanonical,
  shortHashFromFull,
  signFiscalEntity,
  verifyFiscalEntity,
  getSigningStatus,
};
