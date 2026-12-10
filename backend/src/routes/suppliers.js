// Suppliers API routes — with auto Chart of Accounts sub-account creation
const express = require('express');
const db = require('../db');
const { openItemDebitAmountCase } = require('../lib/sqlDialect');
const { auditErpSafe } = require('../lib/erpAudit');
const { requirePermission } = require('../middleware/requirePermission');
const { attachUserBranchScope } = require('../middleware/branchScope');
const {
  ensureSupplierSubAccount,
  deactivateUnusedEntityLeaf,
  moveEntityLeafToParent,
  syncEntityLeafIdentity,
} = require('../lib/entityCoaAccounts');

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeSupplierNif(value) {
  const nif = cleanText(value);
  return nif || null;
}

function bodyHas(body, ...keys) {
  return keys.some((key) => Object.prototype.hasOwnProperty.call(body || {}, key));
}

function bodyGet(body, ...keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(body || {}, key)) return body[key];
  }
  return undefined;
}

function asActiveFlag(value) {
  const active = !(value === false || value === 0 || value === '0' || value === 'false');
  return db.engine === 'postgres' ? active : (active ? 1 : 0);
}

module.exports = function(broadcastTable) {
  const router = express.Router();
  router.use(attachUserBranchScope);

  // Every screen that picks a supplier (purchases, payments, products, statements) has one of these.
  router.get('/', requirePermission(
    'purchase_create', 'accounting_view', 'accounting_payment', 'reports_supplier_statement', 'inventory_view',
  ), async (req, res) => {
    try {
      // A branch-locked user sees that branch's open items, plus items with no branch.
      // Head office keeps the company total.
      const branchId = req.branchScope?.forceBranchId || null;
      const params = [];
      let branchSql = '';
      if (branchId) {
        params.push(branchId);
        branchSql = `AND (
             NULLIF(TRIM(CAST(oi.branch_id AS TEXT)), '') IS NULL
             OR CAST(oi.branch_id AS TEXT) = $1
           )`;
      }
      const result = await db.query(
        `SELECT s.*, COALESCE(b.balance, 0) AS balance
         FROM suppliers s
         LEFT JOIN (
           SELECT oi.entity_id, SUM(
             ${openItemDebitAmountCase(db, 'oi')}
           ) AS balance
           FROM open_items oi
           WHERE oi.entity_type = 'supplier' AND oi.status != 'cleared'
           ${branchSql}
           GROUP BY oi.entity_id
         ) b ON b.entity_id = s.id
         ORDER BY s.is_active DESC, s.name`,
        params,
      );
      res.json(result.rows);
    } catch (error) {
      console.error('[SUPPLIERS ERROR]', error);
      res.status(500).json({ error: 'Failed to fetch suppliers' });
    }
  });

  router.post('/', requirePermission('purchase_create', 'admin_settings'), async (req, res) => {
    // Validate before opening a transaction so we can return a clean 400.
    if (!cleanText(req.body?.name)) {
      return res.status(400).json({ error: 'Nome do fornecedor é obrigatório' });
    }
    if (!normalizeSupplierNif(req.body?.nif)) {
      return res.status(400).json({ error: 'NIF do fornecedor é obrigatório' });
    }

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const { name, nif, email, phone, accountantPhone, accountant_phone, address, city, country, contactPerson, paymentTerms, notes, accountParentCode } = req.body;
      const accountantPhoneValue = cleanText(accountantPhone ?? accountant_phone);
      const normalizedName = cleanText(name);
      const normalizedNif = normalizeSupplierNif(nif);
      if (!normalizedName) {
        throw new Error('Nome do fornecedor é obrigatório');
      }
      const result = await client.query(
        `INSERT INTO suppliers (name, nif, email, phone, accountant_phone, address, city, country, contact_person, payment_terms, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [normalizedName, normalizedNif, cleanText(email), cleanText(phone), accountantPhoneValue, cleanText(address), cleanText(city), cleanText(country) || 'Angola', cleanText(contactPerson), paymentTerms || '30_days', cleanText(notes)]
      );

      const supplier = result.rows[0];

      // Auto-create 3.2.XXX sub-account (non-fatal — supplier row must still commit)
      let accountCode = null;
      try {
        accountCode = await ensureSupplierSubAccount(client, normalizedName, normalizedNif, accountParentCode);
      } catch (subErr) {
        console.warn('[SUPPLIERS] Sub-account creation skipped:', subErr.message);
      }

      await client.query('COMMIT');
      await broadcastTable('suppliers');
      await broadcastTable('chart_of_accounts');

      supplier._accountCode = accountCode;
      auditErpSafe(req, {
        table: 'suppliers',
        id: supplier.id,
        action: 'create',
        description: `Fornecedor criado: ${normalizedName}${normalizedNif ? ` (${normalizedNif})` : ''}`,
        newValues: { name: normalizedName, nif: normalizedNif, accountCode },
      });
      res.status(201).json(supplier);
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('[SUPPLIERS ERROR]', error);
      const msg = String(error.message || '');
      if (error.code === 'SQLITE_CONSTRAINT' || error.code === '23505' || /unique|duplicate/i.test(msg)) {
        return res.status(409).json({ error: 'Já existe um fornecedor com este NIF.' });
      }
      res.status(500).json({ error: error.message || 'Failed to create supplier' });
    } finally {
      client.release();
    }
  });

  // Batch import — auto-creates sub-accounts for each supplier
  router.post('/batch', requirePermission('purchase_create', 'inventory_import', 'admin_settings'), async (req, res) => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const { suppliers: supplierList } = req.body;
      if (!Array.isArray(supplierList)) {
        return res.status(400).json({ error: 'suppliers array is required' });
      }

      let imported = 0, failed = 0;
      const errors = [];

      for (const s of supplierList) {
        try {
          // Upsert by NIF
          const normalizedName = cleanText(s.name);
          const normalizedNif = normalizeSupplierNif(s.nif);
          if (!normalizedName) throw new Error('Missing supplier name');

          let upsertResult;
          if (normalizedNif) {
            upsertResult = await client.query(
              `INSERT INTO suppliers (name, nif, email, phone, address, city, country, contact_person, payment_terms, notes)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
               ON CONFLICT (nif) DO UPDATE SET
                 name = EXCLUDED.name,
                 email = COALESCE(NULLIF(EXCLUDED.email, ''), suppliers.email),
                 phone = COALESCE(NULLIF(EXCLUDED.phone, ''), suppliers.phone),
                 address = COALESCE(NULLIF(EXCLUDED.address, ''), suppliers.address),
                 city = COALESCE(NULLIF(EXCLUDED.city, ''), suppliers.city),
                 country = COALESCE(NULLIF(EXCLUDED.country, ''), suppliers.country),
                 contact_person = COALESCE(NULLIF(EXCLUDED.contact_person, ''), suppliers.contact_person),
                 payment_terms = COALESCE(NULLIF(EXCLUDED.payment_terms, ''), suppliers.payment_terms),
                 notes = COALESCE(NULLIF(EXCLUDED.notes, ''), suppliers.notes),
                 updated_at = CURRENT_TIMESTAMP
               RETURNING *`,
              [
                normalizedName, normalizedNif, cleanText(s.email), cleanText(s.phone),
                cleanText(s.address), cleanText(s.city), cleanText(s.country) || 'Angola',
                cleanText(s.contactPerson || s.contact_person), s.paymentTerms || s.payment_terms || '30_days',
                cleanText(s.notes)
              ]
            );
          } else {
            const existingByName = await client.query('SELECT id FROM suppliers WHERE lower(name) = lower($1) LIMIT 1', [normalizedName]);
            if (existingByName.rows.length > 0) {
              upsertResult = await client.query(
                `UPDATE suppliers
                 SET email = COALESCE(NULLIF($1, ''), email),
                     phone = COALESCE(NULLIF($2, ''), phone),
                     address = COALESCE(NULLIF($3, ''), address),
                     city = COALESCE(NULLIF($4, ''), city),
                     country = COALESCE(NULLIF($5, ''), country),
                     contact_person = COALESCE(NULLIF($6, ''), contact_person),
                     payment_terms = COALESCE(NULLIF($7, ''), payment_terms),
                     notes = COALESCE(NULLIF($8, ''), notes),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $9
                 RETURNING *`,
                [cleanText(s.email), cleanText(s.phone), cleanText(s.address), cleanText(s.city), cleanText(s.country) || 'Angola', cleanText(s.contactPerson || s.contact_person), s.paymentTerms || s.payment_terms || '30_days', cleanText(s.notes), existingByName.rows[0].id]
              );
            } else {
              upsertResult = await client.query(
                `INSERT INTO suppliers (name, nif, email, phone, address, city, country, contact_person, payment_terms, notes)
                 VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9)
                 RETURNING *`,
                [normalizedName, cleanText(s.email), cleanText(s.phone), cleanText(s.address), cleanText(s.city), cleanText(s.country) || 'Angola', cleanText(s.contactPerson || s.contact_person), s.paymentTerms || s.payment_terms || '30_days', cleanText(s.notes)]
              );
            }
          }

          // Auto-create sub-account
          await ensureSupplierSubAccount(client, normalizedName, normalizedNif);
          imported++;
        } catch (err) {
          failed++;
          errors.push({ supplier: s.name, error: err.message });
        }
      }

      await client.query('COMMIT');
      await broadcastTable('suppliers');
      await broadcastTable('chart_of_accounts');

      console.log(`[SUPPLIERS] Batch import: ${imported} imported, ${failed} failed`);
      auditErpSafe(req, {
        table: 'suppliers',
        id: null,
        action: 'import',
        description: `Importação de fornecedores: +${imported} / fail ${failed}`,
        newValues: { imported, failed },
      });
      res.json({ imported, failed, errors });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('[SUPPLIERS BATCH ERROR]', error);
      res.status(500).json({ error: error.message || 'Batch import failed' });
    } finally {
      client.release();
    }
  });

  router.put('/:id', requirePermission('purchase_create', 'admin_settings'), async (req, res) => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { id } = req.params;
      const body = req.body || {};
      const existing = await client.query('SELECT * FROM suppliers WHERE id = $1', [id]);
      if (existing.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Supplier not found' });
      }
      const prev = existing.rows[0];

      if (bodyHas(body, 'name') && !cleanText(bodyGet(body, 'name'))) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Nome do fornecedor é obrigatório' });
      }
      // An empty NIF may not wipe a NIF that exists. A legacy supplier that never had one
      // (batch import allows it) can still be edited or reactivated: its NIF is left alone.
      const nifSent = bodyHas(body, 'nif');
      const nifValue = nifSent ? normalizeSupplierNif(bodyGet(body, 'nif')) : null;
      if (nifSent && !nifValue && normalizeSupplierNif(prev.nif)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'NIF do fornecedor é obrigatório' });
      }

      const sets = [];
      const params = [];
      const add = (column, value) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
      };
      if (bodyHas(body, 'name')) add('name', cleanText(bodyGet(body, 'name')));
      if (nifSent && nifValue) add('nif', nifValue);
      if (bodyHas(body, 'email')) add('email', cleanText(bodyGet(body, 'email')));
      if (bodyHas(body, 'phone')) add('phone', cleanText(bodyGet(body, 'phone')));
      if (bodyHas(body, 'accountantPhone', 'accountant_phone')) {
        add('accountant_phone', cleanText(bodyGet(body, 'accountantPhone', 'accountant_phone')));
      }
      if (bodyHas(body, 'address')) add('address', cleanText(bodyGet(body, 'address')));
      if (bodyHas(body, 'city')) add('city', cleanText(bodyGet(body, 'city')));
      if (bodyHas(body, 'country')) add('country', cleanText(bodyGet(body, 'country')) || 'Angola');
      if (bodyHas(body, 'contactPerson', 'contact_person')) {
        add('contact_person', cleanText(bodyGet(body, 'contactPerson', 'contact_person')));
      }
      if (bodyHas(body, 'paymentTerms', 'payment_terms')) {
        add('payment_terms', bodyGet(body, 'paymentTerms', 'payment_terms') || '30_days');
      }
      if (bodyHas(body, 'notes')) add('notes', cleanText(bodyGet(body, 'notes')));
      if (bodyHas(body, 'isActive', 'is_active')) {
        add('is_active', asActiveFlag(bodyGet(body, 'isActive', 'is_active')));
      }

      let row = prev;
      if (sets.length > 0) {
        params.push(id);
        const result = await client.query(
          `UPDATE suppliers SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
            WHERE id = $${params.length} RETURNING *`,
          params,
        );
        row = result.rows[0] || prev;
      }

      const nameChanged = cleanText(row.name) !== cleanText(prev.name);
      const nifChanged = normalizeSupplierNif(row.nif) !== normalizeSupplierNif(prev.nif);
      if (nameChanged || nifChanged) {
        await syncEntityLeafIdentity(client, {
          entityType: 'supplier',
          oldName: prev.name,
          oldNif: prev.nif,
          newName: row.name,
          newNif: row.nif,
        });
      }

      let movedAccount = null;
      const parentCode = String(body.accountParentCode || body.account_parent_code || '').trim();
      if (parentCode) {
        try {
          movedAccount = await moveEntityLeafToParent(client, {
            name: row.name,
            nif: row.nif,
            parentCode,
          });
        } catch (moveErr) {
          console.warn('[SUPPLIERS] Category move skipped:', moveErr.message);
        }
      }

      await client.query('COMMIT');
      await broadcastTable('suppliers');
      if (nameChanged || nifChanged || movedAccount?.moved) await broadcastTable('chart_of_accounts');
      auditErpSafe(req, {
        table: 'suppliers',
        id,
        action: 'update',
        description: `Fornecedor actualizado: ${row.name || id}`,
        newValues: { name: row.name, nif: row.nif, isActive: row.is_active },
      });
      if (movedAccount) row._movedAccount = movedAccount;
      res.json(row);
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) { /* already closed */ }
      console.error('[SUPPLIERS ERROR]', error);
      const msg = String(error.message || '');
      if (error.code === 'SQLITE_CONSTRAINT' || error.code === '23505' || /unique|duplicate/i.test(msg)) {
        return res.status(409).json({ error: 'Já existe um fornecedor com este NIF.' });
      }
      res.status(500).json({ error: 'Failed to update supplier' });
    } finally {
      client.release();
    }
  });

  router.post('/reconcile-balances', requirePermission('admin_settings', 'admin_consistency'), async (req, res) => {
    try {
      const { runDataConsistencyRepair } = require('../dataConsistencyRepair');
      const result = await runDataConsistencyRepair();
      await broadcastTable('suppliers');
      await broadcastTable('clients');
      await broadcastTable('products');
      res.json(result);
    } catch (error) {
      console.error('[SUPPLIERS ERROR] reconcile-balances:', error);
      res.status(500).json({ error: error.message || 'Failed to reconcile balances' });
    }
  });

  router.delete('/:id', requirePermission('admin_settings', 'purchase_create'), async (req, res) => {
    try {
      const { id } = req.params;
      const existing = await db.query(
        'SELECT id, name, nif FROM suppliers WHERE id = $1',
        [id],
      );
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Supplier not found' });
      }
      const supplier = existing.rows[0];

      // Deactivate. A hard delete drops the row the open bills point at, so the
      // debt leaves the list while the bills stay. Inactive rows stay on the list.
      const usage = await db.query(
        `SELECT
           (SELECT COUNT(*) FROM open_items
             WHERE entity_type = 'supplier'
               AND CAST(entity_id AS TEXT) = CAST($1 AS TEXT)
               AND status != 'cleared') AS open_items,
           (SELECT COUNT(*) FROM purchase_invoices
             WHERE CAST(supplier_id AS TEXT) = CAST($1 AS TEXT)) AS invoices,
           (SELECT COUNT(*) FROM payments
             WHERE entity_type = 'supplier'
               AND CAST(entity_id AS TEXT) = CAST($1 AS TEXT)) AS payments`,
        [id],
      );
      const counts = usage.rows[0] || {};
      const inUse = Number(counts.open_items || 0) + Number(counts.invoices || 0) + Number(counts.payments || 0) > 0;
      const inactive = db.engine === 'postgres' ? false : 0;
      await db.query(
        'UPDATE suppliers SET is_active = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [inactive, id],
      );

      if (!inUse) {
        try {
          const leaf = await deactivateUnusedEntityLeaf(db, {
            name: supplier.name,
            nif: supplier.nif,
          });
          if (leaf.deactivated) await broadcastTable('chart_of_accounts');
        } catch (leafErr) {
          console.warn('[SUPPLIERS] COA leaf cleanup skipped:', leafErr.message);
        }
      }

      await broadcastTable('suppliers');
      auditErpSafe(req, {
        table: 'suppliers',
        id,
        action: 'delete',
        description: `Fornecedor desactivado: ${supplier.name || id}`,
      });
      res.json({ success: true, id, deactivated: true });
    } catch (error) {
      console.error('[SUPPLIERS ERROR]', error);
      res.status(500).json({ error: 'Failed to delete supplier' });
    }
  });

  return router;
};
