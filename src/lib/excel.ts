import * as XLSX from 'xlsx';
import { DEFAULT_VAT_RATE } from '@/lib/taxUtils';
import { Product, Client, Supplier } from '@/types/erp';
import { ColumnMapping } from '@/components/import/ColumnMappingDialog';

// Generic export to Excel for any data
export function exportToExcel(data: Record<string, unknown>[], filename: string) {
  if (data.length === 0) return;
  
  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Dados');
  
  // Auto-size columns
  const colWidths = Object.keys(data[0] || {}).map(key => ({ wch: Math.max(key.length, 15) }));
  ws['!cols'] = colWidths;

  XLSX.writeFile(wb, `${filename}.xlsx`);
}

/** Write multiple named sheets into one workbook. Empty sheets get a placeholder row. */
export function exportToExcelMultiSheet(
  sheets: Array<{ name: string; data: Record<string, unknown>[] }>,
  filename: string,
) {
  if (!sheets.length) return;
  const wb = XLSX.utils.book_new();
  for (const sheet of sheets) {
    const rows = sheet.data.length > 0 ? sheet.data : [{ Note: '—' }];
    const ws = XLSX.utils.json_to_sheet(rows);
    const colWidths = Object.keys(rows[0] || {}).map((key) => ({ wch: Math.max(key.length, 15) }));
    ws['!cols'] = colWidths;
    const safeName = String(sheet.name || 'Sheet').slice(0, 31) || 'Sheet';
    XLSX.utils.book_append_sheet(wb, ws, safeName);
  }
  XLSX.writeFile(wb, filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`);
}

// Export clients to Excel
export function exportClientsToExcel(clients: Client[], filename: string = 'clientes.xlsx') {
  const data = clients.map(c => ({
    'Código': c.id.slice(0, 8).toUpperCase(),
    'Nome': c.name,
    'NIF': c.nif,
    'Telefone': c.phone || '',
    'Email': c.email || '',
    'Morada': c.address || '',
    'Cidade': c.city || '',
    'País': c.country,
    'Limite Crédito': c.creditLimit,
    'Saldo Actual': c.currentBalance,
    'Estado': c.isActive ? 'Activo' : 'Inactivo',
    'Data Criação': c.createdAt ? new Date(c.createdAt).toLocaleDateString('pt-AO') : '',
  }));

  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Clientes');
  
  const colWidths = Object.keys(data[0] || {}).map(key => ({ wch: Math.max(key.length, 15) }));
  ws['!cols'] = colWidths;

  XLSX.writeFile(wb, filename);
}

// Export suppliers to Excel
export function exportSuppliersToExcel(suppliers: Supplier[], filename: string = 'fornecedores.xlsx') {
  const data = suppliers.map(s => ({
    'Código': s.id.slice(0, 8).toUpperCase(),
    'Nome': s.name,
    'NIF': s.nif,
    'Pessoa Contacto': s.contactPerson || '',
    'Telefone': s.phone || '',
    'Email': s.email || '',
    'Morada': s.address || '',
    'Cidade': s.city || '',
    'País': s.country,
    'Prazo Pagamento': s.paymentTerms,
    'Estado': s.isActive ? 'Activo' : 'Inactivo',
    'Notas': s.notes || '',
    'Data Criação': s.createdAt ? new Date(s.createdAt).toLocaleDateString('pt-AO') : '',
  }));

  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Fornecedores');
  
  const colWidths = Object.keys(data[0] || {}).map(key => ({ wch: Math.max(key.length, 15) }));
  ws['!cols'] = colWidths;

  XLSX.writeFile(wb, filename);
}

export interface ExcelProduct {
  codigo: string;
  descricao: string;
  preco: number;
  custo: number;
  quantidade: number;
  unidade: string;
  categoria: string;
  /** null when the sheet has no IVA column — must not overwrite stored tax_rate */
  iva: number | null;
  codigoBarras?: string;
  fornecedor?: string;
  qtdMinima?: number;
  localizacao?: string;
}

// Export products to Excel
export function exportProductsToExcel(products: Product[], filename: string = 'produtos.xlsx') {
  const data = products.map(p => ({
    'Código': p.sku,
    'Descrição': p.name,
    'Código de Barras': p.barcode || '',
    'Categoria': p.category,
    'Preço Venda': p.price,
    'Preço Custo': p.cost,
    'Quantidade': p.stock,
    'Unidade': p.unit,
    'IVA %': p.taxRate,
    'Activo': p.isActive ? 'Sim' : 'Não',
    'Filial': p.branchId,
  }));

  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Produtos');
  
  // Auto-size columns
  const colWidths = Object.keys(data[0] || {}).map(key => ({ wch: Math.max(key.length, 15) }));
  ws['!cols'] = colWidths;

  XLSX.writeFile(wb, filename);
}

// Export to CSV
export function exportProductsToCSV(products: Product[], filename: string = 'produtos.csv') {
  const data = products.map(p => ({
    codigo: p.sku,
    descricao: p.name,
    codigo_barras: p.barcode || '',
    categoria: p.category,
    preco_venda: p.price,
    preco_custo: p.cost,
    quantidade: p.stock,
    unidade: p.unit,
    iva: p.taxRate,
    activo: p.isActive ? '1' : '0',
  }));

  const ws = XLSX.utils.json_to_sheet(data);
  const csv = XLSX.utils.sheet_to_csv(ws);
  
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Detect if the first row looks like data (no real headers)
function detectHeaderless(sheet: XLSX.WorkSheet): boolean {
  const rawRows = XLSX.utils.sheet_to_json(sheet, { header: 1 }) as any[][];
  if (rawRows.length === 0) return false;
  const firstRow = rawRows[0];
  // If first cell is purely numeric, it's likely a code (data), not a header
  if (firstRow.length > 0 && !isNaN(Number(firstRow[0]))) return true;
  return false;
}

// Parse Excel file with optional custom column mapping
export async function parseExcelFile(file: File, columnMappings?: ColumnMapping[]): Promise<ExcelProduct[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const isHeaderless = detectHeaderless(firstSheet);
        
        let rows: any[];
        
        if (isHeaderless) {
          // No header row — read all rows as arrays, then map by column position
          const rawRows = XLSX.utils.sheet_to_json(firstSheet, { header: 1 }) as any[][];
          const colCount = rawRows[0]?.length || 0;
          
          // Auto-assign headers based on column count
          rows = rawRows.filter(r => r.some(cell => cell !== null && cell !== undefined && cell !== '')).map(r => {
            if (colCount >= 3) {
              // 3+ columns: code, description, price (or more)
              return {
                'Código': r[0],
                'Descrição': r[1] || r[0],
                'Preço Venda': r[2] || 0,
                'Preço Custo': r[3] || 0,
                'Quantidade': r[4] || 0,
                'Unidade': r[5] || 'UN',
                'Categoria': r[6] || '',
                // Only set IVA when the sheet actually has a value in that column —
                // inventing 5% here made every re-import wipe 14%/7%/0%.
                ...(r[7] != null && r[7] !== '' ? { 'IVA %': r[7] } : {}),
              };
            }
            if (colCount === 1) {
              // Code-only sheet (common for CODIGOS.xls)
              return {
                'Código': r[0],
                'Descrição': r[0],
              };
            }
            // 2 columns: code + description
            return {
              'Código': r[0],
              'Descrição': r[1] || r[0] || '',
            };
          });
        } else {
          rows = XLSX.utils.sheet_to_json(firstSheet);
        }
        
        const products: ExcelProduct[] = rows.map((row: any) => {
          // If custom mappings provided, use them
          if (columnMappings && columnMappings.length > 0) {
            const getMappedValue = (field: string) => {
              const mapping = columnMappings.find(m => m.systemField === field);
              return mapping?.excelColumn ? row[mapping.excelColumn] : undefined;
            };
            const codigo = formatSpreadsheetCode(getMappedValue('codigo'));
            let descricao = String(getMappedValue('descricao') || '').trim();
            if (!descricao && codigo) descricao = codigo;
            
            return {
              codigo,
              descricao,
              preco: parseFloat(String(getMappedValue('preco') || 0)) || 0,
              custo: parseFloat(String(getMappedValue('custo') || 0)) || 0,
              quantidade: roundStockQuantity(parseSpreadsheetNumber(getMappedValue('quantidade'))),
              unidade: String(getMappedValue('unidade') || 'UN'),
              categoria: String(getMappedValue('categoria') || ''),
              iva: parseSpreadsheetVat(getMappedValue('iva')),
              codigoBarras: String(getMappedValue('codigoBarras') || ''),
              fornecedor: String(getMappedValue('fornecedor') || ''),
              qtdMinima: parseInt(String(getMappedValue('qtdMinima') || 0), 10) || 0,
              localizacao: String(getMappedValue('localizacao') || ''),
            };
          }

          // Default mapping — fuzzy header match (CODIGOS, Codigo, SKU, …)
          const lowerKey = (k: string) =>
            String(k || '').trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
          const findByAliases = (aliases: string[]) => {
            for (const a of aliases) {
              if (row[a] !== undefined && row[a] !== null && String(row[a]).trim() !== '') return row[a];
            }
            for (const [key, val] of Object.entries(row)) {
              if (val === undefined || val === null || String(val).trim() === '') continue;
              const nk = lowerKey(key);
              if (aliases.some((a) => {
                const na = lowerKey(a);
                return nk === na || (na.length >= 4 && (nk.startsWith(na) || nk.includes(na)));
              })) {
                return val;
              }
            }
            return undefined;
          };

          const codigo = formatSpreadsheetCode(
            findByAliases([
              'Código', 'codigo', 'CODIGOS', 'Codigos', 'Codigo', 'SKU', 'sku',
              'Cod', 'COD', 'Code', 'Artigo', 'Referência', 'Referencia', 'Ref',
            ]) ?? Object.values(row)[0],
          );
          let descricao = String(
            findByAliases([
              'Descrição', 'descricao', 'Descricao', 'Nome', 'nome', 'Produto',
              'DESCRICAO', 'Description', 'Designação', 'Designacao', 'Name',
            ]) || '',
          ).trim();
          if (!descricao && codigo) descricao = codigo;

          return {
            codigo,
            descricao,
            preco: parseFloat(String(findByAliases(['Preço Venda', 'preco', 'Preço', 'Price', 'PVP', 'Preco']) || 0)) || 0,
            custo: parseFloat(String(findByAliases(['Preço Custo', 'custo', 'Cost', 'Custo', 'Preco Custo']) || 0)) || 0,
            quantidade: roundStockQuantity(parseSpreadsheetNumber(findByAliases(['Quantidade', 'quantidade', 'Stock', 'Qty', 'QTD']))),
            unidade: String(findByAliases(['Unidade', 'unidade', 'Unit', 'UN']) || 'UN'),
            categoria: String(findByAliases(['Categoria', 'categoria', 'Category']) || ''),
            iva: parseSpreadsheetVat(findByAliases([
              'IVA %', 'IVA%', 'iva', 'IVA', 'Tax', 'Taxa', 'Taxa IVA', 'TaxaIVA',
              'Imposto', 'Iva %', '% IVA', 'VAT', 'VAT %',
            ])),
            codigoBarras: String(findByAliases(['Código de Barras', 'codigo_barras', 'Barcode', 'EAN']) || ''),
            fornecedor: String(findByAliases(['Fornecedor', 'fornecedor', 'Supplier']) || ''),
            qtdMinima: parseInt(String(findByAliases(['Qtd Mínima', 'qtd_minima', 'Min Qty']) || 0), 10) || 0,
            localizacao: String(findByAliases(['Localização', 'localizacao', 'Location']) || ''),
          };
        }).filter((p) => String(p.codigo || '').trim());
        
        resolve(products);
      } catch (error) {
        reject(error);
      }
    };
    
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

// Get Excel file headers for column mapping
export async function getExcelHeaders(file: File): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const jsonData = XLSX.utils.sheet_to_json(firstSheet, { header: 1 }) as string[][];
        
        if (jsonData.length > 0) {
          const headers = jsonData[0].map(h => String(h || '').trim()).filter(Boolean);
          resolve(headers);
        } else {
          resolve([]);
        }
      } catch (error) {
        reject(error);
      }
    };
    
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

// Generate Excel template for import
export function downloadImportTemplate() {
  const templateData = [
    {
      'Código': 'PROD001',
      'Descrição': 'Exemplo de Produto',
      'Código de Barras': '1234567890123',
      'Categoria': 'GERAL',
      'Preço Venda': 1000,
      'Preço Custo': 700,
      'Quantidade': 100,
      'Unidade': 'UN',
      'IVA %': DEFAULT_VAT_RATE,
      'Fornecedor': 'Fornecedor Exemplo',
      'Qtd Mínima': 10,
      'Localização': 'A1',
    }
  ];

  const ws = XLSX.utils.json_to_sheet(templateData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Template');
  
  XLSX.writeFile(wb, 'template_importacao_produtos.xlsx');
}

// Validate imported products — new SKUs are allowed (batch import creates them).
// Missing description falls back to the code so code-only sheets still import.
export function validateImportedProducts(products: ExcelProduct[]): {
  valid: ExcelProduct[];
  errors: { row: number; errors: string[] }[];
} {
  const valid: ExcelProduct[] = [];
  const errors: { row: number; errors: string[] }[] = [];

  products.forEach((product, index) => {
    const rowErrors: string[] = [];
    const codigo = formatSpreadsheetCode(product.codigo).trim();
    let descricao = String(product.descricao || '').trim();
    if (!descricao && codigo) descricao = codigo;

    if (!codigo) {
      rowErrors.push('Código é obrigatório');
    }
    if (product.preco < 0) {
      rowErrors.push('Preço não pode ser negativo');
    }
    if (product.quantidade < 0) {
      rowErrors.push('Quantidade não pode ser negativa');
    }
    if (product.iva != null && (product.iva < 0 || product.iva > 100)) {
      rowErrors.push('IVA deve estar entre 0 e 100');
    }

    if (rowErrors.length > 0) {
      errors.push({ row: index + 2, errors: rowErrors });
    } else {
      valid.push({
        ...product,
        codigo,
        descricao,
      });
    }
  });

  return { valid, errors };
}

// ============ STOCK ENTRY (ADJUST IN) IMPORT ============

export interface ExcelStockEntryLine {
  codigo: string;
  barcode?: string;
  descricao?: string;
  quantidade: number;
  custo: number;
}

function normalizeSpreadsheetHeader(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ');
}

/** Format product codes from Excel cells (numbers must not use scientific notation). */
export function formatSpreadsheetCode(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    if (Number.isInteger(value)) return String(value);
    const asText = String(value);
    return asText.includes('e') || asText.includes('E')
      ? String(Math.trunc(value))
      : asText.replace(/\.0+$/, '');
  }
  let text = String(value).trim();
  if (!text) return '';
  if (/^\d+\.0+$/.test(text)) text = text.replace(/\.0+$/, '');
  if (/^\d+(\.\d+)?e[+-]?\d+$/i.test(text)) {
    const n = Number(text);
    if (Number.isFinite(n)) return String(Math.trunc(n));
  }
  return text;
}

/** Excel IVA cell → percent, or null when the column is empty. 0.14 means 14%. */
export function parseSpreadsheetVat(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (value > 0 && value < 1) return Math.round(value * 1000) / 10;
    return value;
  }
  let raw = String(value).trim().replace(/%/g, '').replace(/\s/g, '');
  if (!raw) return null;
  if (/^-?\d{1,3}(\.\d{3})*(,\d+)?$/.test(raw)) raw = raw.replace(/\./g, '').replace(',', '.');
  else raw = raw.replace(',', '.');
  const n = parseFloat(raw);
  if (!Number.isFinite(n)) return null;
  if (n > 0 && n < 1) return Math.round(n * 1000) / 10;
  return n;
}

export function parseSpreadsheetNumber(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const raw = String(value).trim().replace(/\s/g, '');
  if (!raw) return 0;
  // 1.234,56 (pt) vs 1,234.56 (en)
  const ptStyle = /^-?\d{1,3}(\.\d{3})*(,\d+)?$/.test(raw);
  const normalized = ptStyle ? raw.replace(/\./g, '').replace(',', '.') : raw.replace(/,/g, '');
  const n = parseFloat(normalized);
  return Number.isFinite(n) ? n : 0;
}

/** Stock quantities keep up to 3 decimal places (KG/L). */
export function roundStockQuantity(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

/**
 * Count-sheet / qty field while typing.
 * null = blank (row not counted). undefined = incomplete (keep the draft).
 */
export function parseCountDraft(raw: string): number | null | undefined {
  const trimmed = String(raw ?? '').trim().replace(/\s/g, '');
  if (!trimmed) return null;
  if (trimmed === '-' || trimmed === ',' || trimmed === '.' || trimmed === '-,' || trimmed === '-.') {
    return undefined;
  }
  if (/^-?\d+[.,]$/.test(trimmed)) return undefined;
  const looksNumeric = /^-?\d+([.,]\d+)?$/.test(trimmed)
    || /^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(trimmed);
  if (!looksNumeric) return undefined;
  const n = parseSpreadsheetNumber(trimmed);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return roundStockQuantity(n);
}

/** Pick first non-empty cell matching any header alias (exact, normalized, or fuzzy). */
function pickSpreadsheetField(row: Record<string, unknown>, aliases: string[]): unknown {
  const normalizedAliases = aliases.map(normalizeSpreadsheetHeader);

  for (const alias of aliases) {
    const val = row[alias];
    if (val !== undefined && val !== null && String(val).trim() !== '') return val;
  }

  for (const [key, val] of Object.entries(row)) {
    if (val === undefined || val === null || String(val).trim() === '') continue;
    const nk = normalizeSpreadsheetHeader(key);
    if (normalizedAliases.includes(nk)) return val;
    // Fuzzy: "CODIGOS", "Codigo Produto", "Descrição do Artigo", etc.
    if (normalizedAliases.some((a) => a.length >= 4 && (nk === a || nk.startsWith(a) || nk.includes(a)))) {
      return val;
    }
  }

  return undefined;
}

function isBarcodeHeader(header: string): boolean {
  const nk = normalizeSpreadsheetHeader(header);
  return /(barras|barcode|ean|gtin|upc)/.test(nk);
}

/** A price, cost, or line total must not be read as a quantity. */
function isMoneyHeader(header: string): boolean {
  const nk = normalizeSpreadsheetHeader(header);
  if (/(quantidade|quantity|qtd|qty|contagem|contado)/.test(nk)) return false;
  return /(preco|price|pvp|custo|cost|valor|venda|total|unitario)/.test(nk);
}

/**
 * Quantity column priority: explicit qty, then count/diff.
 * Negatives stay negative so the row can be rejected. Stock/existência is not a quantity.
 */
function pickSpreadsheetQuantity(row: Record<string, unknown>): number {
  const priorityGroups = [
    ['quantidade', 'quantity', 'qty', 'qtd a entrar', 'entrada', 'qtde'],
    ['contagem', 'count', 'contado', 'contagem fisica'],
    ['diff', 'dif', 'diferenca', 'delta'],
    ['qtd'],
  ];

  for (const group of priorityGroups) {
    for (const [key, val] of Object.entries(row)) {
      if (val === undefined || val === null || String(val).trim() === '') continue;
      if (isMoneyHeader(key)) continue;
      const nk = normalizeSpreadsheetHeader(key);
      if (group.some((g) => nk === g || nk.startsWith(`${g} `) || nk.endsWith(` ${g}`))) {
        return parseSpreadsheetNumber(val);
      }
    }
  }

  const qtyRow = Object.fromEntries(
    Object.entries(row).filter(([key]) => !isMoneyHeader(key)),
  );
  const fallback = pickSpreadsheetField(qtyRow, [
    'Quantidade', 'quantidade', 'Quantity', 'quantity',
    'Contagem', 'contagem', 'Count', 'count',
    'Diff', 'diff', 'Dif', 'Diferença', 'Diferenca',
    'Qty', 'qty', 'QTD', 'qtd', 'Qtd', 'Qtd.',
  ]);
  if (fallback === undefined || fallback === null || String(fallback).trim() === '') return 0;
  return parseSpreadsheetNumber(fallback);
}

function parseStockEntryRow(row: Record<string, unknown>): ExcelStockEntryLine {
  const codeRow = Object.fromEntries(
    Object.entries(row).filter(([key]) => !isBarcodeHeader(key)),
  );
  const codigoRaw = pickSpreadsheetField(codeRow, [
    'Código', 'Codigo', 'codigo', 'CODIGOS', 'Codigos', 'SKU', 'sku', 'Cod', 'COD', 'Code', 'code',
    'Código Produto', 'codigo_produto', 'Ref', 'Referência', 'Referencia', 'Artigo',
  ]);
  const barcodeRaw = pickSpreadsheetField(row, [
    'Código de Barras', 'Codigo de Barras', 'codigo_barras', 'Código Barras', 'Codigo Barras',
    'Barcode', 'barcode', 'EAN', 'ean', 'GTIN', 'UPC',
  ]);
  const costRaw = pickSpreadsheetField(row, [
    'Preço Custo', 'Preco Custo', 'custo', 'Custo', 'Cost', 'cost',
    'Preço de Custo', 'preco_custo', 'Valor Custo',
  ]);
  const descRaw = pickSpreadsheetField(row, [
    'Descrição', 'Descricao', 'descricao', 'Nome', 'nome', 'Produto', 'Description',
  ]);

  return {
    codigo: formatSpreadsheetCode(codigoRaw),
    barcode: formatSpreadsheetCode(barcodeRaw) || undefined,
    descricao: descRaw != null ? String(descRaw).trim() : undefined,
    quantidade: pickSpreadsheetQuantity(row),
    custo: parseSpreadsheetNumber(costRaw),
  };
}

function parseHeaderlessStockEntryRow(cells: unknown[]): ExcelStockEntryLine {
  const colCount = cells.length;
  // No column titles, so a later number may be a price. Do not guess.
  // Quantity stays blank (the screen uses 1) and the cost stays the product's cost.
  return parseStockEntryRow({
    Código: formatSpreadsheetCode(cells[0]),
    Descrição: colCount >= 2 ? cells[1] : undefined,
  });
}

export interface StockSheetColumn {
  key: string;
  label: string;
}

/** Column keys shared by the import screen and the parser. A price title is not a quantity. */
export function stockEntryColumns(firstRow: unknown[], headerless: boolean): StockSheetColumn[] {
  const seen = new Map<string, number>();
  return (firstRow || []).map((cell, i) => {
    const raw = headerless ? '' : String(cell ?? '').trim();
    const base = raw || `__col_${i}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { key: count === 0 ? base : `${base}__${i}`, label: raw };
  });
}

function isSellingPriceHeader(header: string): boolean {
  const nk = normalizeSpreadsheetHeader(header);
  if (/(quantidade|quantity|qtd|qty|contagem|contado|custo|cost)/.test(nk)) return false;
  return /(preco|price|pvp|venda|total|unitario)/.test(nk);
}

/** Suggest where each file column goes. A selling price stays unused until the user picks it. */
export function suggestStockEntryMappings(columns: StockSheetColumn[]): ColumnMapping[] {
  const used = new Set<string>();
  const take = (test: (header: string) => boolean): string => {
    const hit = columns.find((col) => {
      if (used.has(col.key) || !col.label || isSellingPriceHeader(col.label)) return false;
      return test(normalizeSpreadsheetHeader(col.label));
    });
    if (hit) used.add(hit.key);
    return hit?.key || '';
  };

  const barcode = take((nk) => /(barras|barcode|ean|gtin|upc)/.test(nk));
  let codigo = take((nk) => /(codigo|sku|code|cod|ref|referencia|artigo)/.test(nk) && !/(barras|barcode|ean|gtin|upc)/.test(nk));
  let descricao = take((nk) => /(descricao|description|produto|nome|name|item)/.test(nk));
  const quantidade = take((nk) => /(quantidade|quantity|qtd|qty|contagem|contado|count)/.test(nk));
  const custo = take((nk) => /(custo|cost)/.test(nk));

  const headerless = columns.length > 0 && columns.every((col) => !col.label);
  if (headerless) {
    if (!codigo && columns[0]) {
      codigo = columns[0].key;
      used.add(codigo);
    }
    if (!descricao && columns[1] && !used.has(columns[1].key)) {
      descricao = columns[1].key;
    }
  }

  return [
    { systemField: 'codigo', excelColumn: codigo, required: false },
    { systemField: 'barcode', excelColumn: barcode, required: false },
    { systemField: 'descricao', excelColumn: descricao, required: false },
    { systemField: 'quantidade', excelColumn: quantidade, required: false },
    { systemField: 'custo', excelColumn: custo, required: false },
  ];
}

export async function inspectStockEntrySheet(
  file: File,
): Promise<{ headerless: boolean; columns: StockSheetColumn[] }> {
  const data = await file.arrayBuffer();
  const workbook = XLSX.read(new Uint8Array(data), { type: 'array' });
  const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
  const rawRows = XLSX.utils.sheet_to_json(firstSheet, { header: 1 }) as unknown[][];
  const headerless = detectHeaderless(firstSheet);
  return { headerless, columns: stockEntryColumns(rawRows[0] || [], headerless) };
}

/** Parse Excel/CSV rows for stock entry (code + quantity + optional cost). */
export async function parseStockEntryExcelFile(
  file: File,
  columnMappings?: ColumnMapping[],
): Promise<ExcelStockEntryLine[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const isHeaderless = detectHeaderless(firstSheet);
        const rawRows = XLSX.utils.sheet_to_json(firstSheet, { header: 1 }) as unknown[][];
        const columns = stockEntryColumns(rawRows[0] || [], isHeaderless);
        const dataRows = (isHeaderless ? rawRows : rawRows.slice(1))
          .filter((r) => r.some((cell) => cell !== null && cell !== undefined && cell !== ''));

        let rows: ExcelStockEntryLine[] = [];

        if (columnMappings && columnMappings.length > 0) {
          rows = dataRows.map((cells) => {
            const obj: Record<string, unknown> = {};
            columns.forEach((col, i) => { obj[col.key] = cells[i]; });
            const getMappedValue = (field: string) => {
              const mapping = columnMappings.find((m) => m.systemField === field);
              return mapping?.excelColumn ? obj[mapping.excelColumn] : undefined;
            };
            return parseStockEntryRow({
              Código: getMappedValue('codigo'),
              'Código de Barras': getMappedValue('barcode'),
              Descrição: getMappedValue('descricao'),
              Quantidade: getMappedValue('quantidade'),
              'Preço Custo': getMappedValue('custo'),
            });
          });
        } else if (isHeaderless) {
          rows = dataRows.map((r) => parseHeaderlessStockEntryRow(r));
        } else {
          const jsonRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(firstSheet);
          rows = jsonRows.map((row) => parseStockEntryRow(row));
        }

        resolve(rows.filter((r) => String(r.codigo || '').trim() || String(r.barcode || '').trim()));
      } catch (error) {
        reject(error);
      }
    };

    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

export function validateImportedStockEntryLines(products: ExcelStockEntryLine[]): {
  valid: ExcelStockEntryLine[];
  errors: { row: number; errors: string[] }[];
} {
  const valid: ExcelStockEntryLine[] = [];
  const errors: { row: number; errors: string[] }[] = [];

  products.forEach((row, index) => {
    const rowErrors: string[] = [];

    const codigo = String(row.codigo || '').trim();
    const barcode = String(row.barcode || '').trim();
    if (!codigo && !barcode) {
      rowErrors.push('Código ou código de barras é obrigatório');
    }
    if (row.custo < 0) {
      rowErrors.push('Custo não pode ser negativo');
    }
    if (row.quantidade < 0) {
      rowErrors.push('Quantidade não pode ser negativa');
    }

    if (rowErrors.length > 0) {
      errors.push({ row: index + 2, errors: rowErrors });
    } else {
      valid.push({
        codigo,
        barcode: barcode || undefined,
        descricao: row.descricao,
        quantidade: row.quantidade > 0 ? roundStockQuantity(row.quantidade) : 0,
        custo: Math.max(0, row.custo),
      });
    }
  });

  return { valid, errors };
}

export function downloadStockEntryImportTemplate() {
  const templateData = [
    {
      'Código': 'PROD001',
      'Código de Barras': '5600000000011',
      'Descrição': 'Exemplo de produto',
    },
    {
      'Código': 'PROD002',
      'Código de Barras': '5600000000028',
      'Descrição': 'Outro produto',
    },
  ];

  const ws = XLSX.utils.json_to_sheet(templateData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Entrada');

  ws['!cols'] = [{ wch: 14 }, { wch: 18 }, { wch: 40 }];

  XLSX.writeFile(wb, 'template_entrada_stock.xlsx');
}

export function exportStockAdjustExcel(
  rows: Array<{ codigo: string; barcode?: string; descricao?: string; quantidade: number; custo?: number }>,
  filename: string,
  opts?: { includeCost?: boolean },
) {
  const includeCost = opts?.includeCost !== false;
  const data = rows.map((row) => {
    const out: Record<string, string | number> = {
      'Código': row.codigo || '',
      'Código de Barras': row.barcode || '',
      'Descrição': row.descricao || '',
      'Quantidade': row.quantidade,
    };
    if (includeCost) out['Custo'] = row.custo ?? 0;
    return out;
  });
  const ws = XLSX.utils.json_to_sheet(data.length ? data : [{
    'Código': '',
    'Código de Barras': '',
    'Descrição': '',
    'Quantidade': '',
    ...(includeCost ? { 'Custo': '' } : {}),
  }]);
  ws['!cols'] = includeCost
    ? [{ wch: 14 }, { wch: 18 }, { wch: 40 }, { wch: 12 }, { wch: 12 }]
    : [{ wch: 14 }, { wch: 18 }, { wch: 40 }, { wch: 12 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Ajuste');
  XLSX.writeFile(wb, filename);
}

// ============ CLIENT IMPORT ============

export interface ExcelClient {
  nome: string;
  nif: string;
  telefone?: string;
  email?: string;
  morada?: string;
  cidade?: string;
  pais?: string;
  limiteCredito?: number;
}

export async function parseClientsFromExcel(file: File, columnMappings?: ColumnMapping[]): Promise<ExcelClient[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const jsonData = XLSX.utils.sheet_to_json(firstSheet);
        
        const clients: ExcelClient[] = jsonData.map((row: any) => {
          // If custom mappings provided, use them
          if (columnMappings && columnMappings.length > 0) {
            const getMappedValue = (field: string) => {
              const mapping = columnMappings.find(m => m.systemField === field);
              return mapping?.excelColumn ? row[mapping.excelColumn] : undefined;
            };
            
            return {
              nome: String(getMappedValue('nome') || ''),
              nif: String(getMappedValue('nif') || ''),
              telefone: getMappedValue('telefone') || '',
              email: getMappedValue('email') || '',
              morada: getMappedValue('morada') || '',
              cidade: getMappedValue('cidade') || '',
              pais: getMappedValue('pais') || 'Angola',
              limiteCredito: parseFloat(getMappedValue('limiteCredito') || 0),
            };
          }
          
          // Default mapping
          return {
            nome: String(row['Nome'] || row['nome'] || row['Name'] || ''),
            nif: String(row['NIF'] || row['nif'] || row['Nif'] || ''),
            telefone: row['Telefone'] || row['telefone'] || row['Phone'] || '',
            email: row['Email'] || row['email'] || '',
            morada: row['Morada'] || row['morada'] || row['Endereço'] || row['Address'] || '',
            cidade: row['Cidade'] || row['cidade'] || row['City'] || '',
            pais: row['País'] || row['pais'] || row['Country'] || 'Angola',
            limiteCredito: parseFloat(row['Limite Crédito'] || row['limite_credito'] || row['Credit Limit'] || 0),
          };
        });
        
        resolve(clients);
      } catch (error) {
        reject(error);
      }
    };
    
    reader.onerror = () => reject(new Error('Falha ao ler ficheiro'));
    reader.readAsArrayBuffer(file);
  });
}

export function validateImportedClients(clients: ExcelClient[]): {
  valid: ExcelClient[];
  errors: { row: number; errors: string[] }[];
} {
  const valid: ExcelClient[] = [];
  const errors: { row: number; errors: string[] }[] = [];

  clients.forEach((client, index) => {
    const rowErrors: string[] = [];
    
    if (!client.nome) {
      rowErrors.push('Nome é obrigatório');
    }
    if (!client.nif) {
      rowErrors.push('NIF é obrigatório');
    } else {
      const cleaned = client.nif.replace(/\D/g, '');
      if (cleaned.length !== 10) {
        rowErrors.push('NIF deve ter 10 dígitos');
      }
    }

    if (rowErrors.length > 0) {
      errors.push({ row: index + 2, errors: rowErrors });
    } else {
      valid.push(client);
    }
  });

  return { valid, errors };
}

export function downloadClientImportTemplate() {
  const templateData = [
    {
      'Nome': 'Cliente Exemplo Lda',
      'NIF': '5000123456',
      'Telefone': '+244 923 456 789',
      'Email': 'cliente@exemplo.ao',
      'Morada': 'Rua Principal, 123',
      'Cidade': 'Luanda',
      'País': 'Angola',
      'Limite Crédito': 500000,
    }
  ];

  const ws = XLSX.utils.json_to_sheet(templateData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Template');
  
  XLSX.writeFile(wb, 'template_importacao_clientes.xlsx');
}

// ============ SUPPLIER IMPORT ============

export interface ExcelSupplier {
  nome: string;
  nif: string;
  pessoaContacto?: string;
  telefone?: string;
  email?: string;
  morada?: string;
  cidade?: string;
  pais?: string;
  prazoPagamento?: string;
  notas?: string;
}

export async function parseSuppliersFromExcel(file: File, columnMappings?: ColumnMapping[]): Promise<ExcelSupplier[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const isHeaderless = detectHeaderless(firstSheet);
        
        let jsonData: any[];
        
        if (isHeaderless) {
          const rawRows = XLSX.utils.sheet_to_json(firstSheet, { header: 1 }) as any[][];
          jsonData = rawRows
            .filter(r => r.some(cell => cell !== null && cell !== undefined && cell !== ''))
            .map(r => ({
              'NIF': String(r[0] || ''),
              'Nome': String(r[1] || ''),
              'Telefone': r[2] || '',
              'Email': r[3] || '',
              'Morada': r[4] || '',
              'Cidade': r[5] || '',
            }));
        } else {
          jsonData = XLSX.utils.sheet_to_json(firstSheet);
        }
        
        const suppliers: ExcelSupplier[] = jsonData.map((row: any) => {
          // If custom mappings provided, use them
          if (columnMappings && columnMappings.length > 0) {
            const getMappedValue = (field: string) => {
              const mapping = columnMappings.find(m => m.systemField === field);
              return mapping?.excelColumn ? row[mapping.excelColumn] : undefined;
            };
            
            return {
              nome: String(getMappedValue('nome') || ''),
              nif: String(getMappedValue('nif') || ''),
              pessoaContacto: getMappedValue('pessoaContacto') || '',
              telefone: getMappedValue('telefone') || '',
              email: getMappedValue('email') || '',
              morada: getMappedValue('morada') || '',
              cidade: getMappedValue('cidade') || '',
              pais: getMappedValue('pais') || 'Angola',
              prazoPagamento: getMappedValue('prazoPagamento') || 'immediate',
              notas: getMappedValue('notas') || '',
            };
          }
          
          // Default mapping
          return {
            nome: String(row['Nome'] || row['nome'] || row['Name'] || ''),
            nif: String(row['NIF'] || row['nif'] || row['Nif'] || ''),
            pessoaContacto: row['Pessoa Contacto'] || row['pessoa_contacto'] || row['Contact Person'] || '',
            telefone: row['Telefone'] || row['telefone'] || row['Phone'] || '',
            email: row['Email'] || row['email'] || '',
            morada: row['Morada'] || row['morada'] || row['Endereço'] || row['Address'] || '',
            cidade: row['Cidade'] || row['cidade'] || row['City'] || '',
            pais: row['País'] || row['pais'] || row['Country'] || 'Angola',
            prazoPagamento: row['Prazo Pagamento'] || row['prazo_pagamento'] || row['Payment Terms'] || 'immediate',
            notas: row['Notas'] || row['notas'] || row['Notes'] || '',
          };
        });
        
        resolve(suppliers);
      } catch (error) {
        reject(error);
      }
    };
    
    reader.onerror = () => reject(new Error('Falha ao ler ficheiro'));
    reader.readAsArrayBuffer(file);
  });
}

export type SupplierImportValidationMessages = {
  nameRequired: string;
  nifRequired: string;
};

export function validateImportedSuppliers(
  suppliers: ExcelSupplier[],
  messages?: SupplierImportValidationMessages,
): {
  valid: ExcelSupplier[];
  errors: { row: number; errors: string[] }[];
} {
  const valid: ExcelSupplier[] = [];
  const errors: { row: number; errors: string[] }[] = [];
  const nameRequired = messages?.nameRequired ?? 'Nome é obrigatório';
  const nifRequired = messages?.nifRequired ?? 'NIF/Código é obrigatório';

  suppliers.forEach((supplier, index) => {
    const rowErrors: string[] = [];
    
    if (!supplier.nome) {
      rowErrors.push(nameRequired);
    }
    if (!supplier.nif) {
      rowErrors.push(nifRequired);
    }

    if (rowErrors.length > 0) {
      errors.push({ row: index + 2, errors: rowErrors });
    } else {
      valid.push(supplier);
    }
  });

  return { valid, errors };
}

export type SupplierImportTemplateConfig = {
  columns: {
    name: string;
    nif: string;
    contactPerson: string;
    phone: string;
    email: string;
    address: string;
    city: string;
    country: string;
    paymentTerms: string;
    notes: string;
  };
  name: string;
  contact: string;
  phone: string;
  email: string;
  address: string;
  city: string;
  country: string;
  notes: string;
  sheetName: string;
  filename: string;
};

export function downloadSupplierImportTemplate(config?: SupplierImportTemplateConfig) {
  const cols = config?.columns ?? {
    name: 'Nome',
    nif: 'NIF',
    contactPerson: 'Pessoa Contacto',
    phone: 'Telefone',
    email: 'Email',
    address: 'Morada',
    city: 'Cidade',
    country: 'País',
    paymentTerms: 'Prazo Pagamento',
    notes: 'Notas',
  };

  const templateData = [
    {
      [cols.name]: config?.name ?? 'Fornecedor Exemplo Lda',
      [cols.nif]: '5000123456',
      [cols.contactPerson]: config?.contact ?? 'João Silva',
      [cols.phone]: config?.phone ?? '+244 923 456 789',
      [cols.email]: config?.email ?? 'fornecedor@exemplo.ao',
      [cols.address]: config?.address ?? 'Rua Principal, 123',
      [cols.city]: config?.city ?? 'Luanda',
      [cols.country]: config?.country ?? 'Angola',
      [cols.paymentTerms]: '30_days',
      [cols.notes]: config?.notes ?? 'Observações adicionais',
    },
  ];

  const ws = XLSX.utils.json_to_sheet(templateData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, config?.sheetName ?? 'Template');
  
  XLSX.writeFile(wb, config?.filename ?? 'template_importacao_fornecedores.xlsx');
}
