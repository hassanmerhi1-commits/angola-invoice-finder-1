/**
 * AGT Integration Routes
 * Handles invoice transmission, signing, and audit logging
 */

const express = require('express');
const crypto = require('crypto');
const { requireAuth } = require('../middleware/requireAuth');
const { requirePermission } = require('../middleware/requirePermission');
const { attachUserBranchScope, isForeignBranch } = require('../middleware/branchScope');
const { logFiscalEventFromReq } = require('../lib/fiscalAudit');
const { getAgtConfig, saveAgtConfig } = require('../agt/agtConfig');
const {
  transmitFiscalEntity,
  retryTransmission,
  getEntityAgtStatus,
  ENTITY_MAP,
} = require('../agt/agtTransmission');
const { voidFiscalInvoice } = require('../agt/voidFiscalInvoice');
const {
  runAgtReconcileCycle,
  reconcileFailedTransmissions,
} = require('../agt/agtReconcile');
const {
  buildRecordBranchFilter,
  resolveBranchRow,
  normalizeBranchIdKey,
  normalizeBranchNameKey,
  branchIdSqlNorm,
} = require('../lib/branchIdMatch');

function textCol(db, column) {
  return db.engine === 'postgres' ? `${column}::text` : `CAST(${column} AS TEXT)`;
}

/** One city only: id, dashless id, or that city's name. No other filial, and no blank branch. */
async function transmissionBranchSql(db, branchId, startParamIdx) {
  const row = await resolveBranchRow(db, branchId);
  const resolved = row?.id;
  if (!resolved) return { sql: '', params: [] };
  const key = normalizeBranchIdKey(resolved);
  const nameKey = normalizeBranchNameKey(row?.name || '');
  const params = [resolved];
  let idx = startParamIdx;
  const idParam = `$${idx++}`;
  let keyParam = '';
  if (key) {
    params.push(key);
    keyParam = `$${idx++}`;
  }
  let nameParam = '';
  if (nameKey) {
    params.push(nameKey);
    nameParam = `$${idx++}`;
  }
  const idCols = ['s.branch_id', 'cn.branch_id', 'dn.branch_id'];
  const nameCols = ['cn.branch_name', 'dn.branch_name'];
  const clauses = [];
  for (const col of idCols) {
    clauses.push(`${textCol(db, col)} = ${idParam}`);
    if (keyParam) clauses.push(`${branchIdSqlNorm(col, db)} = ${keyParam}`);
  }
  if (nameParam) {
    for (const col of nameCols) {
      clauses.push(`LOWER(TRIM(COALESCE(${col}, ''))) = ${nameParam}`);
    }
  }
  return { sql: ` AND (${clauses.join(' OR ')})`, params };
}

async function listUnsentFiscalNotes(db, kind, branchId) {
  const table = kind === 'credit_note' ? 'credit_notes' : 'debit_notes';
  const idMatch = db.engine === 'postgres'
    ? `t.entity_id::text = ${table}.id::text`
    : `CAST(t.entity_id AS TEXT) = CAST(${table}.id AS TEXT)`;
  const params = [kind];
  let branchSql = '';
  const city = String(branchId || '').trim();
  if (city && city !== 'all') {
    const branchFilter = await buildRecordBranchFilter(db, city, params.length + 1, {
      saleIdColumn: 'original_invoice_id',
    });
    if (branchFilter.sql) {
      branchSql = branchFilter.sql;
      params.push(...branchFilter.params);
    }
  }
  const res = await db.query(
    `SELECT id, document_number, original_invoice_id, customer_name, agt_status, agt_code, issued_at
     FROM ${table}
     WHERE status IN ('issued', 'transmitted')
       AND NOT EXISTS (
         SELECT 1 FROM agt_transmissions t
         WHERE t.entity_type = $1 AND ${idMatch}
           AND COALESCE(t.transmission_type, '') != 'void'
       )
       ${branchSql}
     ORDER BY issued_at DESC
     LIMIT 30`,
    params,
  );
  return (res.rows || []).map((row) => ({
    id: `unsent-${kind}-${row.id}`,
    invoice_id: row.original_invoice_id,
    invoice_number: row.document_number,
    transmission_type: kind,
    entity_type: kind,
    entity_id: row.id,
    agt_status: row.agt_status && String(row.agt_status).trim() ? row.agt_status : 'pending',
    agt_code: row.agt_code,
    error_message: null,
    retry_count: 0,
    transmitted_at: row.issued_at,
    document_number: row.document_number,
    sale_total: null,
    customer_name: row.customer_name,
    pending_send: true,
  }));
}

module.exports = function(broadcastTable) {
  const router = express.Router();
  const db = require('../db');

  router.get('/config', async (_req, res) => {
    try {
      res.json(await getAgtConfig());
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.put('/config', requireAuth, requirePermission('admin_settings'), async (req, res) => {
    try {
      const saved = await saveAgtConfig(req.body || {});
      res.json(saved);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // ==================== NIF CONSULTATION ====================

  router.get('/nif-lookup/config', requireAuth, async (_req, res) => {
    try {
      const { getNifLookupConfig } = require('../agt/nifLookup');
      res.json(await getNifLookupConfig());
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.put('/nif-lookup/config', requireAuth, requirePermission('admin_settings'), async (req, res) => {
    try {
      const { saveNifLookupConfig } = require('../agt/nifLookup');
      res.json(await saveNifLookupConfig(req.body || {}));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/nif-lookup/test', requireAuth, requirePermission('admin_settings'), async (req, res) => {
    try {
      const { lookupNif } = require('../agt/nifLookup');
      res.json(await lookupNif(req.body?.nif, { remoteOnly: true, includeRaw: true }));
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get('/nif-lookup/:nif', requireAuth, async (req, res) => {
    try {
      const { lookupNif } = require('../agt/nifLookup');
      res.json(await lookupNif(req.params.nif));
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // ==================== RSA SIGNING (Server-side backup) ====================
  
  /**
   * Sign invoice data
   * POST /api/agt/sign
   */
  router.post('/sign', requireAuth, requirePermission('agt_send', 'admin_settings'), async (req, res) => {
    try {
      const { invoiceId, force } = req.body || {};
      if (!invoiceId) {
        return res.status(400).json({ error: 'invoiceId is required' });
      }
      const forceResign = force === true || force === 1 || force === '1' || force === 'true';
      if (forceResign && String(req.user?.role || '').toLowerCase() !== 'admin') {
        return res.status(403).json({ error: 'Only an administrator can force a new signature' });
      }
      const { signFiscalEntity } = require('../agt/fiscalSigning');
      const result = await signFiscalEntity('sale', invoiceId, { force: forceResign });
      if (!result) {
        return res.status(404).json({ error: 'Sale not found' });
      }
      if (result.alreadySigned) {
        return res.status(409).json({
          error: 'Document already signed',
          shortHash: result.shortHash,
        });
      }
      res.json({
        success: true,
        hash: result.contentHash,
        shortHash: result.shortHash,
        algorithm: result.algorithm,
        signatureData: result.signatureData,
      });
    } catch (error) {
      console.error('[AGT] Sign error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // ==================== AGT TRANSMISSION ====================

  /**
   * Transmit fiscal document to AGT
   * POST /api/agt/transmit  { entityType, entityId, invoiceId? }
   */
  router.post('/transmit', requireAuth, requirePermission('agt_send'), async (req, res) => {
    try {
      const entityType = req.body.entityType || (req.body.invoiceId ? 'sale' : null);
      const entityId = req.body.entityId || req.body.invoiceId;
      if (!entityType || !entityId) {
        return res.status(400).json({ error: 'entityType and entityId are required' });
      }
      const kind = Object.keys(ENTITY_MAP).find((k) => ENTITY_MAP[k].entityType === entityType)
        || (entityType === 'invoice' ? 'sale' : null);
      if (!kind) {
        return res.status(400).json({ error: `Unsupported entityType: ${entityType}` });
      }

      const result = await transmitFiscalEntity(kind, entityId, {
        force: !!req.body.force,
        documentNumber: req.body.documentNumber || req.body.invoiceNumber,
        invoiceNumber: req.body.invoiceNumber || req.body.documentNumber,
      });
      if (result.skipped) {
        const meta = ENTITY_MAP[kind];
        await logFiscalEventFromReq(req, {
          tableName: meta.table || meta.entityType,
          recordId: result.entityId || entityId,
          action: 'agt_transmit',
          description: `Documento já validado no AGT (${result.agtCode || result.agtStatus || 'ok'})`,
          newValues: { agtCode: result.agtCode, agtStatus: result.agtStatus, skipped: true },
        });
        return res.json({ success: true, skipped: true, ...result });
      }

      const meta = ENTITY_MAP[kind];
      await logAudit(db, {
        userId: req.user?.id,
        userName: req.user?.name,
        action: 'document_transmitted',
        entityType: meta.entityType,
        entityId,
        entityNumber: result.responsePayload?.documentNumber,
        details: { agtCode: result.agtCode, agtStatus: result.agtStatus },
      });

      await logFiscalEventFromReq(req, {
        tableName: meta.table || meta.entityType,
        recordId: entityId,
        action: 'agt_transmit',
        description: `Documento enviado ao AGT (${result.agtCode || result.agtStatus || 'ok'})`,
        newValues: { agtCode: result.agtCode, agtStatus: result.agtStatus, entityType: meta.entityType },
      });

      if (broadcastTable) {
        broadcastTable(meta.table === 'sales' ? 'sales' : meta.table);
      }

      res.json({
        success: true,
        transmissionId: result.transmissionId,
        agtCode: result.agtCode,
        agtStatus: result.agtStatus,
        validatedAt: result.validatedAt,
      });
    } catch (error) {
      console.error('[AGT] Transmit error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  router.post('/transmit/:entityType/:entityId', requireAuth, requirePermission('agt_send'), async (req, res) => {
    try {
      const kind = Object.keys(ENTITY_MAP).find((k) => ENTITY_MAP[k].entityType === req.params.entityType);
      if (!kind) return res.status(400).json({ error: 'Invalid entityType' });
      const result = await transmitFiscalEntity(kind, req.params.entityId, { force: !!req.body?.force });
      const meta = ENTITY_MAP[kind];
      await logFiscalEventFromReq(req, {
        tableName: meta.table || meta.entityType,
        recordId: req.params.entityId,
        action: 'agt_transmit',
        description: `Documento enviado ao AGT (${result.agtCode || result.agtStatus || 'ok'})`,
        newValues: { agtCode: result.agtCode, agtStatus: result.agtStatus, entityType: meta.entityType },
      });
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post('/retry/:transmissionId', requireAuth, requirePermission('agt_send'), async (req, res) => {
    try {
      const result = await retryTransmission(req.params.transmissionId);
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post('/retry-failed', requireAuth, requirePermission('agt_send'), async (req, res) => {
    try {
      const limit = Math.min(Number(req.body?.limit) || 20, 50);
      const result = await reconcileFailedTransmissions(limit);
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post('/reconcile', requireAuth, requirePermission('agt_send'), async (req, res) => {
    try {
      const limit = Math.min(Number(req.body?.limit) || 10, 30);
      const result = await runAgtReconcileCycle({ limit });
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  /**
   * Check AGT status — sale by id (legacy) or /status/:entityType/:entityId
   */
  router.get('/status/:invoiceId', async (req, res) => {
    try {
      const status = await getEntityAgtStatus('sale', req.params.invoiceId, {
        documentNumber: req.query.documentNumber || req.query.invoiceNumber,
        invoiceNumber: req.query.invoiceNumber || req.query.documentNumber,
      });
      res.json({
        agt_status: status.agtStatus,
        agt_code: status.agtCode,
        agt_validated_at: status.agtValidatedAt,
        remote: status.remote,
      });
    } catch (error) {
      res.status(404).json({ error: error.message });
    }
  });

  router.get('/document-status/:entityType/:entityId', async (req, res) => {
    try {
      const kind = Object.keys(ENTITY_MAP).find((k) => ENTITY_MAP[k].entityType === req.params.entityType);
      if (!kind) return res.status(400).json({ error: 'Invalid entityType' });
      const status = await getEntityAgtStatus(kind, req.params.entityId, {
        documentNumber: req.query.documentNumber || req.query.invoiceNumber,
        invoiceNumber: req.query.invoiceNumber || req.query.documentNumber,
      });
      res.json(status);
    } catch (error) {
      res.status(404).json({ error: error.message });
    }
  });

  /**
   * Void invoice at AGT
   * POST /api/agt/void  { invoiceId, reason }
   */
  router.post('/void', requireAuth, requirePermission('pos_void'), attachUserBranchScope, async (req, res) => {
    try {
      const { invoiceId, reason } = req.body;
      if (!invoiceId) {
        return res.status(400).json({ error: 'invoiceId is required' });
      }
      if (req.branchScope?.forceBranchId) {
        const owner = await require('../db').query('SELECT branch_id FROM sales WHERE id = $1 LIMIT 1', [invoiceId]);
        if (owner.rows[0] && isForeignBranch(req.branchScope, owner.rows[0].branch_id)) {
          return res.status(403).json({ error: 'Factura de outra filial' });
        }
      }

      const result = await voidFiscalInvoice(invoiceId, {
        reason,
        userId: req.user?.id,
        userName: req.user?.name,
      });

      await logFiscalEventFromReq(req, {
        tableName: 'sales',
        recordId: invoiceId,
        action: 'void',
        description: `Factura ${result.invoiceNumber} anulada`,
        newValues: {
          reason,
          agtStatus: result.agtStatus,
          simulated: result.simulated,
        },
      });

      if (broadcastTable) {
        broadcastTable('sales');
        broadcastTable('agt_transmissions');
      }

      res.json(result);
    } catch (error) {
      const { isBranchCaixaMissingError, BRANCH_CAIXA_GL_MISSING } = require('../lib/resolveBranchCaixaGlAccount');
      if (isBranchCaixaMissingError(error)) {
        return res.status(409).json({ error: error.message, code: BRANCH_CAIXA_GL_MISSING });
      }
      const status = /não encontrada/i.test(error.message) ? 404 : 400;
      res.status(status).json({ error: error.message });
    }
  });

  // ==================== AUDIT LOGS ====================

  /**
   * Get audit logs
   * GET /api/agt/audit
   */
  router.get('/audit', async (req, res) => {
    try {
      const { startDate, endDate, action, entityType, limit = 100 } = req.query;

      let query = 'SELECT * FROM audit_logs WHERE 1=1';
      const params = [];

      if (startDate) {
        params.push(startDate);
        query += ` AND created_at >= $${params.length}`;
      }
      if (endDate) {
        params.push(endDate);
        query += ` AND created_at <= $${params.length}`;
      }
      if (action) {
        params.push(action);
        query += ` AND action = $${params.length}`;
      }
      if (entityType) {
        params.push(entityType);
        query += ` AND entity_type = $${params.length}`;
      }

      params.push(parseInt(limit));
      query += ` ORDER BY created_at DESC LIMIT $${params.length}`;

      const result = await db.query(query, params);
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  /**
   * Verify audit chain integrity
   * GET /api/agt/audit/verify
   */
  router.get('/audit/verify', async (req, res) => {
    try {
      const result = await db.query(
        'SELECT * FROM audit_logs ORDER BY sequence_number ASC'
      );

      const logs = result.rows;
      let valid = true;
      let brokenAt = null;

      for (let i = 1; i < logs.length; i++) {
        if (logs[i].previous_hash !== logs[i - 1].row_hash) {
          valid = false;
          brokenAt = logs[i].sequence_number;
          break;
        }
      }

      res.json({
        valid,
        totalLogs: logs.length,
        brokenAt,
        message: valid ? 'Integridade da cadeia verificada' : `Cadeia quebrada na sequência ${brokenAt}`
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  /**
   * AGT transmission summary for a period
   * GET /api/agt/transmissions-report
   */
  router.get('/transmissions-report', async (req, res) => {
    try {
      const year = req.query.year ? Number(req.query.year) : null;
      const month = req.query.month ? Number(req.query.month) : null;
      const params = [];
      let where = 'WHERE 1=1';

      if (year) {
        params.push(year);
        where += ` AND EXTRACT(YEAR FROM transmitted_at) = $${params.length}`;
      }
      if (month) {
        params.push(month);
        where += ` AND EXTRACT(MONTH FROM transmitted_at) = $${params.length}`;
      }

      const summaryRes = await db.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE LOWER(COALESCE(agt_status, '')) IN ('validated', 'approved'))::int AS validated,
           COUNT(*) FILTER (WHERE LOWER(COALESCE(agt_status, '')) IN ('error', 'rejected', 'invalid'))::int AS failed,
           COUNT(*) FILTER (WHERE LOWER(COALESCE(agt_status, '')) IN ('pending', 'submitted'))::int AS pending
         FROM agt_transmissions
         ${where}`,
        params,
      );

      const byTypeRes = await db.query(
        `SELECT
           transmission_type,
           LOWER(COALESCE(agt_status, 'pending')) AS agt_status,
           COUNT(*)::int AS count
         FROM agt_transmissions
         ${where}
         GROUP BY transmission_type, LOWER(COALESCE(agt_status, 'pending'))
         ORDER BY transmission_type, agt_status`,
        params,
      );

      res.json({
        year,
        month,
        summary: summaryRes.rows[0] || { total: 0, validated: 0, failed: 0, pending: 0 },
        byTypeStatus: byTypeRes.rows,
      });
    } catch (error) {
      console.error('[AGT] transmissions-report error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  function sendPortalPayload(res, row) {
    const { formatAgtRequestPayloadForPortal } = require('../agt/agtRequestPayload');
    const formatted = formatAgtRequestPayloadForPortal(row.request_payload);
    res.json({
      id: row.id,
      invoiceNumber: row.invoice_number,
      ...formatted,
    });
  }

  /**
   * Signed JSON by document number (Settings Copiar JSON).
   * GET /api/agt/portal-payload?documentNumber=NC-00005
   */
  router.get('/portal-payload', requireAuth, async (req, res) => {
    try {
      const raw = String(req.query.documentNumber || req.query.invoiceNumber || '').trim();
      if (!raw) return res.status(400).json({ error: 'documentNumber is required' });
      const exact = raw;
      const fuzzy = `%${raw}%`;
      const result = await db.query(
        `SELECT t.id, t.invoice_number, t.request_payload
         FROM agt_transmissions t
         LEFT JOIN sales s ON (
           (t.entity_type = 'sale' AND t.entity_id = s.id)
           OR t.invoice_id = s.id
         )
         LEFT JOIN credit_notes cn ON t.entity_type = 'credit_note' AND t.entity_id = cn.id
         LEFT JOIN debit_notes dn ON t.entity_type = 'debit_note' AND t.entity_id = dn.id
         WHERE COALESCE(t.transmission_type, '') != 'void'
           AND (
             t.invoice_number ILIKE $1 OR t.invoice_number ILIKE $2
             OR s.invoice_number ILIKE $1 OR s.invoice_number ILIKE $2
             OR cn.document_number ILIKE $1 OR cn.document_number ILIKE $2
             OR dn.document_number ILIKE $1 OR dn.document_number ILIKE $2
           )
         ORDER BY
           CASE WHEN t.invoice_number ILIKE $1 THEN 0 ELSE 1 END,
           t.transmitted_at DESC NULLS LAST,
           t.id DESC
         LIMIT 1`,
        [exact, fuzzy],
      );
      if (!result.rows.length) {
        return res.status(404).json({ error: 'Transmissão não encontrada' });
      }
      sendPortalPayload(res, result.rows[0]);
    } catch (error) {
      const status = /em falta|inválido/i.test(error.message) ? 400 : 500;
      res.status(status).json({ error: error.message });
    }
  });

  /**
   * Signed JSON for one transmission (AGT Partner Portal paste).
   * GET /api/agt/transmissions/:id/payload
   */
  router.get('/transmissions/:id/payload', requireAuth, async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ error: 'id is required' });
      const result = await db.query(
        'SELECT id, invoice_number, request_payload FROM agt_transmissions WHERE id = $1',
        [id],
      );
      if (!result.rows.length) {
        return res.status(404).json({ error: 'Transmissão não encontrada' });
      }
      sendPortalPayload(res, result.rows[0]);
    } catch (error) {
      const status = /em falta|inválido/i.test(error.message) ? 400 : 500;
      res.status(status).json({ error: error.message });
    }
  });

  /**
   * Get transmission history
   * GET /api/agt/transmissions
   */
  router.get('/transmissions', async (req, res) => {
    try {
      const { status, limit = 50, offset = 0, branchId } = req.query;
      const params = [];
      const where = ['latest.rn = 1'];

      if (status === 'failed') {
        where.push(`latest.agt_status IN ('error', 'rejected', 'invalid')`);
      } else if (status === 'pending') {
        where.push(`latest.agt_status IN ('pending', 'submitted')`);
      } else if (status) {
        params.push(status);
        where.push(`latest.agt_status = $${params.length}`);
      }

      const branch = String(branchId || '').trim();
      if (branch && branch !== 'all') {
        const branchFilter = await transmissionBranchSql(db, branch, params.length + 1);
        if (branchFilter.sql) {
          where.push(branchFilter.sql.replace(/^\s*AND\s+/i, ''));
          params.push(...branchFilter.params);
        }
      }

      params.push(Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100));
      params.push(Math.max(parseInt(offset, 10) || 0, 0));

      const query = `
        SELECT latest.id, latest.invoice_id, latest.invoice_number, latest.transmission_type,
               latest.entity_type, latest.entity_id, latest.agt_status, latest.agt_code,
               latest.error_message, latest.retry_count, latest.transmitted_at,
               COALESCE(latest.invoice_number, s.invoice_number, cn.document_number, dn.document_number) AS document_number,
               s.total AS sale_total,
               COALESCE(s.customer_name, cn.customer_name, dn.customer_name) AS customer_name
        FROM (
          SELECT t.*,
                 ROW_NUMBER() OVER (
                   PARTITION BY
                     COALESCE(t.entity_type, t.transmission_type, ''),
                     COALESCE(t.entity_id::text, t.invoice_id::text, t.invoice_number, t.id::text)
                   ORDER BY t.transmitted_at DESC NULLS LAST, t.id DESC
                 ) AS rn
          FROM agt_transmissions t
          WHERE COALESCE(t.transmission_type, '') != 'void'
        ) latest
        LEFT JOIN sales s ON (
          (latest.entity_type = 'sale' AND latest.entity_id = s.id)
          OR ((latest.entity_type IS NULL OR latest.entity_type IN ('invoice', 'sale')) AND latest.invoice_id = s.id)
        )
        LEFT JOIN credit_notes cn ON latest.entity_type = 'credit_note' AND ${textCol(db, 'latest.entity_id')} = ${textCol(db, 'cn.id')}
        LEFT JOIN debit_notes dn ON latest.entity_type = 'debit_note' AND ${textCol(db, 'latest.entity_id')} = ${textCol(db, 'dn.id')}
        WHERE ${where.join(' AND ')}
        ORDER BY latest.transmitted_at DESC NULLS LAST
        LIMIT $${params.length - 1}
        OFFSET $${params.length}
      `;

      const result = await db.query(query, params);
      let rows = result.rows || [];
      const pageOffset = Math.max(parseInt(offset, 10) || 0, 0);
      if (pageOffset === 0 && (!status || status === 'pending')) {
        try {
          const unsent = [
            ...(await listUnsentFiscalNotes(db, 'credit_note', branch)),
            ...(await listUnsentFiscalNotes(db, 'debit_note', branch)),
          ];
          const seen = new Set(rows.map((row) => String(row.document_number || '')));
          const extra = unsent.filter((row) => row.document_number && !seen.has(String(row.document_number)));
          rows = [...extra, ...rows];
        } catch (unsentErr) {
          console.warn('[AGT] unsent fiscal notes', unsentErr.message);
        }
      }
      res.json(rows);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  return router;
};

// ==================== HELPER FUNCTIONS ====================

/**
 * Log audit event with hash chain
 */
async function logAudit(db, { userId, userName, action, entityType, entityId, entityNumber, details }) {
  // Get last hash
  const lastResult = await db.query(
    'SELECT row_hash FROM audit_logs ORDER BY sequence_number DESC LIMIT 1'
  );
  const previousHash = lastResult.rows[0]?.row_hash || crypto.createHash('sha256').update('GENESIS').digest('hex');

  // Calculate new hash
  const rowData = {
    action,
    entityType,
    entityId,
    entityNumber,
    details,
    timestamp: new Date().toISOString()
  };
  const rowHash = crypto.createHash('sha256')
    .update(JSON.stringify(rowData) + previousHash)
    .digest('hex');

  // Insert log
  await db.query(
    `INSERT INTO audit_logs 
     (user_id, user_name, action, entity_type, entity_id, entity_number, details, previous_hash, row_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [userId, userName, action, entityType, entityId, entityNumber, JSON.stringify(details), previousHash, rowHash]
  );
}
