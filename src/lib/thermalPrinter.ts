/**
 * Thermal Printer Service for NEXOR ERP
 * Supports 58mm and 80mm thermal printers (ESC/POS compatible)
 * Works with USB, Serial, and Network printers
 */

import { Sale, Branch } from '@/types/erp';
import { buildAGTQRCodeString, saleToAGTQRData, getInvoiceHash } from './agtQRCode';
import { getCompanySettings, softwareValidationLine } from './companySettings';
import { taxBreakdownFromItems, IVA_EXEMPTION_REASON } from './taxUtils';
import { receiptDocTypeLabel } from './fiscalInvoiceType';
import { withFiscalHash } from './saleFiscalHash';
import { OFFLINE_LOGIN_PRINTER_KEY } from './offlineAuth';

// Printer configuration
export interface PrinterConfig {
  type: 'usb' | 'serial' | 'network' | 'browser';
  paperWidth: 58 | 80; // mm
  characterWidth: number; // characters per line
  /** Windows printer name (Electron). Required for silent POS auto-print. */
  deviceName?: string;
  /** When true (default once deviceName is saved), POS prints silently after each sale. */
  posAutoPrint?: boolean;
  ip?: string;
  port?: number;
  serialPort?: string;
  baudRate?: number;
  /**
   * Per-machine horizontal nudge (mm) for the browser/Electron HTML receipt.
   * Different PCs can have the same app settings but a different Windows printer
   * driver/model for the same physical printer — some drivers bake in their own left
   * margin or use a different DPI mapping for custom page sizes, which shifts the
   * printed content sideways even though we send the identical page size / HTML.
   * This lets a machine compensate without touching Windows driver settings.
   */
  horizontalOffsetMm?: number;
}

export const DEFAULT_PRINTER_CONFIG: PrinterConfig = {
  type: 'browser',
  paperWidth: 80,
  characterWidth: 48, // 80mm = 48 chars, 58mm = 32 chars
  horizontalOffsetMm: 0,
};

/** Clamp so the receipt can never be pushed fully off the printable band. */
function normalizeOffsetMm(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(10, Math.max(-2, Math.round(n)));
}

// ESC/POS Commands
const ESC = '\x1B';
const GS = '\x1D';

export const ESC_POS = {
  // Initialize printer
  INIT: ESC + '@',
  
  // Text formatting
  ALIGN_LEFT: ESC + 'a' + '\x00',
  ALIGN_CENTER: ESC + 'a' + '\x01',
  ALIGN_RIGHT: ESC + 'a' + '\x02',
  
  // Font styles
  BOLD_ON: ESC + 'E' + '\x01',
  BOLD_OFF: ESC + 'E' + '\x00',
  DOUBLE_HEIGHT_ON: GS + '!' + '\x01',
  DOUBLE_WIDTH_ON: GS + '!' + '\x10',
  DOUBLE_SIZE_ON: GS + '!' + '\x11',
  NORMAL_SIZE: GS + '!' + '\x00',
  UNDERLINE_ON: ESC + '-' + '\x01',
  UNDERLINE_OFF: ESC + '-' + '\x00',
  
  // Paper handling
  CUT_PAPER: GS + 'V' + '\x00',
  PARTIAL_CUT: GS + 'V' + '\x01',
  FEED_LINES: (n: number) => ESC + 'd' + String.fromCharCode(n),
  
  // Cash drawer
  OPEN_DRAWER: ESC + 'p' + '\x00' + '\x19' + '\xFA',
  
  // Line spacing
  LINE_SPACING_DEFAULT: ESC + '2',
  LINE_SPACING: (n: number) => ESC + '3' + String.fromCharCode(n),
};

function receiptPayName(method: string, style: 'text' | 'html'): string {
  if (method === 'cash') return 'DINHEIRO';
  if (method === 'card') return style === 'html' ? 'CARTÃO' : 'CARTAO';
  if (method === 'transfer') return style === 'html' ? 'TRANSF.' : 'TRANSFERENCIA';
  if (method === 'credit') return style === 'html' ? 'A PRAZO' : 'CREDITO';
  if (method === 'mixed') return 'MISTO';
  return String(method || '').toUpperCase();
}

/** Two or more tenders on a mixed sale. Older mixed rows have no breakdown. */
function mixedReceiptParts(sale: Sale): { method: string; amount: number }[] | null {
  if (sale.paymentMethod !== 'mixed' || !Array.isArray(sale.payments)) return null;
  const parts = sale.payments.filter((part) => Number(part.amount) > 0);
  return parts.length >= 2 ? parts : null;
}

function receiptMoney(value: number): string {
  return `${Number(value || 0).toLocaleString('pt-AO')} Kz`;
}

// Generate receipt text for thermal printer
export function generateReceiptText(
  sale: Sale,
  branch: Branch,
  config: PrinterConfig = DEFAULT_PRINTER_CONFIG
): string {
  const company = getCompanySettings();
  const width = Number(config.paperWidth) === 80 ? 48 : 32;
  const divider = '-'.repeat(width);
  const doubleDivider = '='.repeat(width);
  
  const center = (text: string) => {
    const pad = Math.floor((width - text.length) / 2);
    return ' '.repeat(Math.max(0, pad)) + text;
  };

  // Wrap a long string to the paper width and center each resulting line.
  const wrapCenter = (text: string, max: number): string[] => {
    const words = text.split(' ');
    const out: string[] = [];
    let current = '';
    for (const word of words) {
      if ((current + (current ? ' ' : '') + word).length > max) {
        if (current) out.push(center(current));
        current = word;
      } else {
        current = current ? `${current} ${word}` : word;
      }
    }
    if (current) out.push(center(current));
    return out;
  };
  
  const leftRight = (left: string, right: string) => {
    const spaces = width - left.length - right.length;
    return left + ' '.repeat(Math.max(1, spaces)) + right;
  };
  
  const formatMoney = (value: number) => {
    return value.toLocaleString('pt-AO') + ' Kz';
  };
  
  const lines: string[] = [];
  
  // Header - Use branch info for multi-branch display
  lines.push(center(branch.name.toUpperCase()));
  lines.push(center(branch.address || ''));
  lines.push(center('Tel: ' + (branch.phone || '')));
  lines.push(center('NIF: ' + company.nif));
  lines.push('');
  lines.push(divider);
  
  // Invoice info
  lines.push(center(receiptDocTypeLabel(sale.invoiceType, sale.invoiceNumber)));
  lines.push(center(sale.invoiceNumber));
  lines.push(center(new Date(sale.createdAt).toLocaleString('pt-AO')));
  lines.push(center('Caixa: ' + (sale.cashierName || sale.cashierId || 'N/A')));
  lines.push(divider);
  
  // Items header
  lines.push(leftRight('ITEM', 'VALOR'));
  lines.push(divider);
  
  // Items
  for (const item of sale.items) {
    const name = item.productName.substring(0, width - 15);
    lines.push(name);
    const qtyPrice = `  ${item.quantity} x ${item.unitPrice.toLocaleString('pt-AO')}`;
    const grossLine = item.quantity * item.unitPrice;
    const discPct = item.discount || 0;
    if (discPct > 0) {
      // Show the original line value, then the discount, so the net is transparent.
      lines.push(leftRight(qtyPrice, formatMoney(grossLine)));
      lines.push(leftRight(`  Desc. ${discPct}%`, '-' + formatMoney(grossLine - item.subtotal)));
    } else {
      lines.push(leftRight(qtyPrice, formatMoney(item.subtotal)));
    }
  }
  
  lines.push(divider);
  
  // Totals
  const grossSubtotal = sale.subtotal + (sale.discount || 0);
  lines.push(leftRight('Subtotal:', formatMoney(grossSubtotal)));
  if ((sale.discount || 0) > 0) {
    lines.push(leftRight('Desconto:', '-' + formatMoney(sale.discount)));
  }
  for (const row of taxBreakdownFromItems(sale.items)) {
    lines.push(leftRight(`Base IVA ${row.rate}%:`, formatMoney(row.base)));
    lines.push(leftRight(`IVA ${row.rate}%:`, formatMoney(row.tax)));
    if (row.rate === 0) {
      lines.push(IVA_EXEMPTION_REASON);
    }
  }
  lines.push(doubleDivider);
  lines.push(leftRight('TOTAL:', formatMoney(sale.total)));
  lines.push(doubleDivider);
  
  // Multi-currency equivalents
  if (company.exchangeRateUSD && company.exchangeRateUSD > 0) {
    const usdVal = (sale.total / company.exchangeRateUSD).toFixed(2);
    lines.push(leftRight('Equiv. USD:', '$ ' + usdVal));
  }
  if (company.exchangeRateEUR && company.exchangeRateEUR > 0) {
    const eurVal = (sale.total / company.exchangeRateEUR).toFixed(2);
    lines.push(leftRight('Equiv. EUR:', 'E ' + eurVal));
  }
  
  // Payment info
  lines.push('');
  const mixedParts = mixedReceiptParts(sale);
  if (mixedParts) {
    for (const part of mixedParts) {
      lines.push(leftRight(`${receiptPayName(part.method, 'text')}:`, formatMoney(part.amount)));
    }
  } else {
    const single = sale.paymentMethod === 'mixed'
      ? 'MISTO'
      : ({ cash: 'DINHEIRO', card: 'CARTAO', transfer: 'TRANSFERENCIA' } as Record<string, string>)[sale.paymentMethod]
        || sale.paymentMethod.toUpperCase();
    lines.push(leftRight('Pagamento:', single));
    lines.push(leftRight('Recebido:', formatMoney(sale.amountPaid)));
  }
  
  if (sale.change > 0) {
    lines.push(leftRight('Troco:', formatMoney(sale.change)));
  }
  
  // Customer info
  if (sale.customerNif || sale.customerName) {
    lines.push('');
    lines.push(divider);
    if (sale.customerNif) {
      lines.push(leftRight('NIF Cliente:', sale.customerNif));
    }
    if (sale.customerName) {
      lines.push(leftRight('Cliente:', sale.customerName));
    }
  }
  
  // Footer
  lines.push('');
  lines.push(divider);
  lines.push(center('Documento processado por'));
  lines.push(center(company.tradeName || company.name || 'NEXOR ERP'));
  for (const ln of wrapCenter(softwareValidationLine(company), width)) {
    lines.push(ln);
  }
  lines.push('');
  lines.push(center(company.footerText || 'Obrigado pela preferencia!'));
  lines.push('');
  lines.push('');
  lines.push('');
  
  return lines.join('\n');
}

// Generate ESC/POS commands for thermal printer
export const POS_RECEIPT_COPY_LABELS = ['ORIGINAL', 'CLIENTE'] as const;

export type PrintReceiptOptions = {
  openDrawer?: boolean;
  copies?: number;
  copyLabels?: string[];
  /** Skip preview and print immediately (POS auto-print). */
  direct?: boolean;
  /** Electron: open Windows print dialog if silent print fails (off for POS auto-print). */
  allowDialogFallback?: boolean;
};

export function generateESCPOSReceipt(
  sale: Sale,
  branch: Branch,
  config: PrinterConfig = DEFAULT_PRINTER_CONFIG,
  copyLabel?: string,
): Uint8Array {
  const company = getCompanySettings();
  const encoder = new TextEncoder();
  const commands: number[] = [];
  
  const addText = (text: string) => {
    const bytes = encoder.encode(text);
    commands.push(...bytes);
  };
  
  const addCommand = (cmd: string) => {
    for (let i = 0; i < cmd.length; i++) {
      commands.push(cmd.charCodeAt(i));
    }
  };
  
  // Initialize
  addCommand(ESC_POS.INIT);
  addCommand(ESC_POS.ALIGN_CENTER);

  if (copyLabel) {
    addCommand(ESC_POS.BOLD_ON);
    addCommand(ESC_POS.DOUBLE_WIDTH_ON);
    addText(`*** ${copyLabel.toUpperCase()} ***\n`);
    addCommand(ESC_POS.NORMAL_SIZE);
    addCommand(ESC_POS.BOLD_OFF);
    addText('\n');
  }
  
  // Header - Bold and larger with branch info
  addCommand(ESC_POS.BOLD_ON);
  addCommand(ESC_POS.DOUBLE_SIZE_ON);
  addText(branch.name.toUpperCase() + '\n');
  addCommand(ESC_POS.NORMAL_SIZE);
  addCommand(ESC_POS.BOLD_OFF);
  
  addText((branch.address || '') + '\n');
  addText('Tel: ' + (branch.phone || '') + '\n');
  addText('NIF: ' + company.nif + '\n\n');
  
  // Invoice number
  addCommand(ESC_POS.BOLD_ON);
  addText(receiptDocTypeLabel(sale.invoiceType, sale.invoiceNumber) + '\n');
  addText(sale.invoiceNumber + '\n');
  addCommand(ESC_POS.BOLD_OFF);
  addText(new Date(sale.createdAt).toLocaleString('pt-AO') + '\n');
  addText('Caixa: ' + (sale.cashierName || sale.cashierId || 'N/A') + '\n\n');
  
  addCommand(ESC_POS.ALIGN_LEFT);
  addText('-'.repeat(config.characterWidth) + '\n');
  
  // Items
  for (const item of sale.items) {
    addText(item.productName + '\n');
    const qtyLine = `  ${item.quantity} x ${item.unitPrice.toLocaleString('pt-AO')}`;
    const subtotal = item.subtotal.toLocaleString('pt-AO') + ' Kz';
    const spaces = config.characterWidth - qtyLine.length - subtotal.length;
    addText(qtyLine + ' '.repeat(Math.max(1, spaces)) + subtotal + '\n');
  }
  
  addText('-'.repeat(config.characterWidth) + '\n');
  
  // Totals
  const formatLine = (label: string, value: string) => {
    const spaces = config.characterWidth - label.length - value.length;
    return label + ' '.repeat(Math.max(1, spaces)) + value + '\n';
  };
  
  addText(formatLine('Subtotal:', sale.subtotal.toLocaleString('pt-AO') + ' Kz'));
  for (const row of taxBreakdownFromItems(sale.items)) {
    addText(formatLine(`Base IVA ${row.rate}%:`, row.base.toLocaleString('pt-AO') + ' Kz'));
    addText(formatLine(`IVA ${row.rate}%:`, row.tax.toLocaleString('pt-AO') + ' Kz'));
    if (row.rate === 0) {
      addText(IVA_EXEMPTION_REASON + '\n');
    }
  }
  
  addCommand(ESC_POS.BOLD_ON);
  addCommand(ESC_POS.DOUBLE_HEIGHT_ON);
  addText(formatLine('TOTAL:', sale.total.toLocaleString('pt-AO') + ' Kz'));
  addCommand(ESC_POS.NORMAL_SIZE);
  addCommand(ESC_POS.BOLD_OFF);
  
  // Payment
  addText('\n');
  const mixedParts = mixedReceiptParts(sale);
  if (mixedParts) {
    for (const part of mixedParts) {
      addText(formatLine(`${receiptPayName(part.method, 'text')}:`, receiptMoney(part.amount)));
    }
  } else {
    const single = sale.paymentMethod === 'mixed'
      ? 'MISTO'
      : ({ cash: 'DINHEIRO', card: 'CARTAO', transfer: 'TRANSFERENCIA' } as Record<string, string>)[sale.paymentMethod]
        || sale.paymentMethod;
    addText(formatLine('Pagamento:', single));
    addText(formatLine('Recebido:', receiptMoney(sale.amountPaid)));
  }
  
  if (sale.change > 0) {
    addCommand(ESC_POS.BOLD_ON);
    addText(formatLine('Troco:', sale.change.toLocaleString('pt-AO') + ' Kz'));
    addCommand(ESC_POS.BOLD_OFF);
  }
  
  // Customer
  if (sale.customerNif || sale.customerName) {
    addText('\n');
    if (sale.customerNif) {
      addText(formatLine('NIF Cliente:', sale.customerNif));
    }
    if (sale.customerName) {
      addText(formatLine('Cliente:', sale.customerName));
    }
  }
  
  // Footer
  addText('\n');
  addCommand(ESC_POS.ALIGN_CENTER);
  addText('Documento processado por\n');
  addText((company.tradeName || company.name || 'NEXOR ERP') + '\n');
  addText(softwareValidationLine(company) + '\n\n');
  addText((company.footerText || 'Obrigado pela preferencia!') + '\n');
  
  // Feed and cut
  addCommand(ESC_POS.FEED_LINES(4));
  addCommand(ESC_POS.PARTIAL_CUT);
  
  return new Uint8Array(commands);
}

// Print using Web Serial API (for USB thermal printers)
export async function printViaSerial(data: Uint8Array): Promise<boolean> {
  try {
    if (!('serial' in navigator)) {
      console.warn('Web Serial API not supported');
      return false;
    }
    
    // Request port access
    const port = await (navigator as any).serial.requestPort();
    await port.open({ baudRate: 9600 });
    
    const writer = port.writable.getWriter();
    await writer.write(data);
    writer.releaseLock();
    
    await port.close();
    return true;
  } catch (error) {
    console.error('Serial print error:', error);
    return false;
  }
}

// Print using browser's print dialog (fallback)
function buildReceiptCopyBody(
  sale: Sale,
  branch: Branch,
  paperWidth: 58 | 80,
  company: ReturnType<typeof getCompanySettings>,
  qrCodeDataURL: string,
  copyLabel?: string,
): string {
  const mixedParts = mixedReceiptParts(sale);
  return `
  <div class="receipt-copy">
  ${copyLabel ? `<div class="center bold large" style="margin-bottom:6px;">*** ${copyLabel.toUpperCase()} ***</div>` : ''}
  ${company.logo ? `<div class="center" style="margin-bottom: 5px;"><img src="${company.logo}" alt="Logo" style="max-height: 40px; max-width: ${Number(paperWidth) === 80 ? '60' : '40'}mm; object-fit: contain;"></div>` : ''}
  <div class="center bold large">${company.tradeName || company.name || branch.name.toUpperCase()}</div>
  <div class="center small">${branch.address || ''}</div>
  <div class="center small">Tel: ${branch.phone || ''}</div>
  <div class="center small">NIF: ${company.nif}</div>
  
  <div class="divider"></div>
  
  <div class="center bold">${sale.invoiceNumber}</div>
  <div class="center small">${new Date(sale.createdAt).toLocaleString('pt-AO')}</div>
  <div class="center small">Caixa: ${sale.cashierName || sale.cashierId || 'N/A'}</div>
  
  <div class="divider"></div>
  
  ${sale.items.map(item => `
    <div class="item-name">${item.productName}</div>
    <div class="item-details">
      <span>${item.quantity} x ${item.unitPrice.toLocaleString('pt-AO')}</span>
      <span>${item.subtotal.toLocaleString('pt-AO')} Kz</span>
    </div>
  `).join('')}
  
  <div class="divider"></div>
  
  <div class="row">
    <span>Subtotal:</span>
    <span>${sale.subtotal.toLocaleString('pt-AO')} Kz</span>
  </div>
  ${taxBreakdownFromItems(sale.items).map(row => `
  <div class="row small">
    <span>Base IVA ${row.rate}%:</span>
    <span>${row.base.toLocaleString('pt-AO')} Kz</span>
  </div>
  <div class="row">
    <span>IVA ${row.rate}%:</span>
    <span>${row.tax.toLocaleString('pt-AO')} Kz</span>
  </div>
  ${row.rate === 0 ? `<div class="small">${IVA_EXEMPTION_REASON}</div>` : ''}
  `).join('')}
  
  <div class="double-divider"></div>
  
  <div class="row total-row">
    <span>TOTAL:</span>
    <span>${sale.total.toLocaleString('pt-AO')} Kz</span>
  </div>
  
  <div class="double-divider"></div>
  
  ${mixedParts
    ? mixedParts.map((part) => `
  <div class="row">
    <span>${receiptPayName(part.method, 'html')}:</span>
    <span>${receiptMoney(part.amount)}</span>
  </div>`).join('')
    : `
  <div class="row">
    <span>Pagamento:</span>
    <span>${sale.paymentMethod === 'cash' ? 'DINHEIRO' : sale.paymentMethod === 'card' ? 'CARTÃO' : sale.paymentMethod === 'mixed' ? 'MISTO' : 'TRANSF.'}</span>
  </div>
  <div class="row">
    <span>Recebido:</span>
    <span>${sale.amountPaid.toLocaleString('pt-AO')} Kz</span>
  </div>`}
  ${sale.change > 0 ? `
  <div class="row bold">
    <span>Troco:</span>
    <span>${sale.change.toLocaleString('pt-AO')} Kz</span>
  </div>
  ` : ''}
  
  ${(sale.customerNif || sale.customerName) ? `
  <div class="divider"></div>
  ${sale.customerNif ? `<div class="row small"><span>NIF Cliente:</span><span>${sale.customerNif}</span></div>` : ''}
  ${sale.customerName ? `<div class="row small"><span>Cliente:</span><span>${sale.customerName}</span></div>` : ''}
  ` : ''}
  
  <div class="divider"></div>
  
  <div class="center" style="padding: 10px 0;">
    ${qrCodeDataURL ? `<img class="qr" src="${qrCodeDataURL}" alt="QR Code AGT" style="width: 100px; height: 100px;">` : ''}
    <div style="font-size: 8px; margin-top: 5px; font-family: monospace;">
      Hash: ${getInvoiceHash(sale)}
    </div>
    <div style="font-size: 7px; color: #000; margin-top: 3px;">
      ${softwareValidationLine(company)}
    </div>
  </div>
  
  <div class="divider"></div>
  
  <div class="footer center">
    <div>${company.tradeName || company.name || 'NEXOR ERP'}</div>
    <br>
    <div>${company.footerText || 'Obrigado pela preferência!'}</div>
  </div>
  </div>`;
}

async function buildReceiptBrowserHtml(
  sale: Sale,
  branch: Branch,
  paperWidth: 58 | 80 = 80,
  copyLabels: (string | undefined)[] = [undefined],
  offsetMm = 0,
): Promise<string> {
  let qrCodeDataURL = '';
  try {
    const { generateAGTQRCodeDataURL } = await import('./agtQRCode');
    qrCodeDataURL = await generateAGTQRCodeDataURL(sale, branch, { size: 100, margin: 1 });
  } catch (error) {
    console.warn('[thermal] QR code skipped for print:', error);
  }
  const company = getCompanySettings();
  const paperMm = Number(paperWidth) === 80 ? 80 : 58;
  // Thermal heads only print the inner area of the roll — the outer ~4mm (80mm) /
  // ~5mm (58mm) per side is a mechanical dead zone. Printing at the full paper width
  // pushes edge content (left labels / right values) into that dead zone, so it gets
  // clipped. Constrain content to the printable width and centre it on the page.
  const printableMm = paperMm === 80 ? 66 : 44;
  const width = `${paperMm}mm`;
  const contentWidth = `${printableMm}mm`;
  // Base 2mm keeps the first character off the physical edge; the per-machine offset
  // (set in Printer Settings) nudges right (or slightly left) to compensate a driver
  // that doesn't line up with this specific printer.
  const leftPadMm = Math.max(0, 2 + normalizeOffsetMm(offsetMm));
  // Narrower 58mm paper needs smaller type to avoid clipping.
  const baseFont = paperMm === 80 ? 12 : 10;
  const largeFont = paperMm === 80 ? 14 : 11;
  const totalFont = paperMm === 80 ? 15 : 12;
  const smallFont = paperMm === 80 ? 10 : 9;
  const bodies = copyLabels.map((label) =>
    buildReceiptCopyBody(sale, branch, paperMm, company, qrCodeDataURL, label),
  );

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Recibo - ${sale.invoiceNumber}</title>
  <style>
    @page {
      size: ${width} auto;
      margin: 0;
    }
    .receipt-copy {
      /* Thermal heads print from the LEFT edge of the paper, so keep the receipt
         left-aligned and cap the width to the printable band. Centring pushes the
         right side into the non-printable dead zone and clips it. A small left pad
         (inside the width via border-box) keeps the first characters off the edge. */
      width: ${contentWidth};
      max-width: ${contentWidth};
      margin: 0;
      padding-left: ${leftPadMm}mm;
    }
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
      color: #000;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    html, body {
      background: #fff;
    }
    body {
      font-family: 'Courier New', monospace;
      font-size: ${baseFont}px;
      /* Heavier weight + no anti-aliasing keeps text dark and sharp on heat-based thermal heads (avoids faded, A4-style greys). */
      font-weight: 700;
      -webkit-font-smoothing: none;
      line-height: 1.25;
      width: ${width};
      max-width: ${width};
      padding: 0;
      color: #000;
      word-wrap: break-word;
      overflow-wrap: anywhere;
    }
    .receipt-copy + .receipt-copy {
      page-break-before: always;
      break-before: page;
    }
    .center { text-align: center; }
    .bold { font-weight: bold; }
    .large { font-size: ${largeFont}px; }
    .small { font-size: ${smallFont}px; }
    .divider {
      border-top: 1px dashed #000;
      margin: 4px 0;
    }
    .double-divider {
      border-top: 3px solid #000;
      margin: 4px 0;
    }
    .row {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      margin: 2px 0;
    }
    .row span:first-child { overflow-wrap: anywhere; }
    .row span:last-child { white-space: nowrap; text-align: right; }
    .item-name {
      margin-top: 4px;
      overflow-wrap: anywhere;
    }
    .item-details {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      padding-left: 8px;
      font-size: ${smallFont + 1}px;
    }
    .item-details span:last-child { white-space: nowrap; }
    .total-row {
      font-size: ${totalFont}px;
      font-weight: bold;
      margin: 5px 0;
    }
    .footer {
      margin-top: 15px;
      font-size: 10px;
    }
    @media print {
      html, body, * {
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
        color: #000 !important;
      }
      .qr { filter: grayscale(100%) contrast(1000%); image-rendering: pixelated; }
    }
  </style>
</head>
<body data-items="${sale.items.length}" data-copies="${copyLabels.length}">
  ${bodies.join('\n')}
</body>
</html>`;
}

/**
 * Measure the rendered height (mm) of the tallest receipt copy by laying the HTML
 * out in a hidden iframe inside the current document. The renderer always performs
 * layout (unlike the hidden print window), so this gives a reliable content height
 * we can hand to the print layer — that's what keeps a long receipt on ONE
 * continuous page instead of paginating at A4.
 */
async function measureReceiptHeightMm(
  html: string,
  paperWidth: 58 | 80,
): Promise<number | null> {
  if (typeof document === 'undefined') return null;
  const paperMm = Number(paperWidth) === 80 ? 80 : 58;
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText = [
    'position:fixed',
    'left:-10000px',
    'top:0',
    `width:${paperMm}mm`,
    'height:10px',
    'border:0',
    'visibility:hidden',
    'pointer-events:none',
  ].join(';');
  document.body.appendChild(iframe);
  try {
    const doc = iframe.contentDocument;
    if (!doc) return null;
    doc.open();
    doc.write(html);
    doc.close();

    // Wait for fonts + images so the measured height matches the printed layout.
    const win = iframe.contentWindow;
    const fontsReady = (doc as Document).fonts?.ready ?? Promise.resolve();
    const imgs = Array.from(doc.images || []);
    const imgsReady = Promise.all(
      imgs
        .filter((img) => !img.complete)
        .map(
          (img) =>
            new Promise<void>((res) => {
              img.addEventListener('load', () => res(), { once: true });
              img.addEventListener('error', () => res(), { once: true });
            }),
        ),
    );
    await Promise.race([
      Promise.all([fontsReady, imgsReady]),
      new Promise((res) => setTimeout(res, 1500)),
    ]);
    await new Promise((res) =>
      (win || window).requestAnimationFrame(() => (win || window).requestAnimationFrame(() => res(null))),
    );

    const copies = Array.from(doc.querySelectorAll('.receipt-copy')) as HTMLElement[];
    let maxPx = 0;
    for (const el of copies) {
      const h = el.getBoundingClientRect().height;
      if (h > maxPx) maxPx = h;
    }
    if (maxPx < 1) {
      maxPx = Math.max(doc.body.scrollHeight, doc.documentElement.scrollHeight);
    }
    if (maxPx < 1) return null;
    // CSS px -> mm at 96dpi, plus a generous bottom buffer so QR + hash + footer
    // clear the cut (thermal drivers often clip the last ~15–20mm).
    return (maxPx * 25.4) / 96 + 28;
  } finally {
    iframe.remove();
  }
}

export async function printViaBrowser(
  sale: Sale,
  branch: Branch,
  paperWidth: 58 | 80 = 80,
  copyLabelOrLabels?: string | (string | undefined)[],
  options: { direct?: boolean; deviceName?: string; allowDialogFallback?: boolean } = {},
): Promise<void> {
  const fiscalSale = await withFiscalHash(sale);
  const labels = Array.isArray(copyLabelOrLabels)
    ? copyLabelOrLabels
    : [copyLabelOrLabels];
  const config = getPrinterConfig();
  const html = await buildReceiptBrowserHtml(
    fiscalSale,
    branch,
    normalizePaperWidth(paperWidth),
    labels,
    config.horizontalOffsetMm,
  );
  const deviceName = options.deviceName ?? config.deviceName;
  const useSilent = !!(options.direct && deviceName?.trim());
  const widthMm = normalizePaperWidth(paperWidth);
  let pageHeightMm: number | undefined;
  try {
    const measured = await measureReceiptHeightMm(html, widthMm);
    if (measured && Number.isFinite(measured)) pageHeightMm = measured;
  } catch {
    pageHeightMm = undefined;
  }
  const { printHtml } = await import('./printHtml');
  await printHtml(html, {
    direct: options.direct,
    silent: useSilent,
    deviceName,
    pageWidthMm: widthMm,
    pageHeightMm,
    allowDialogFallback: options.allowDialogFallback ?? !useSilent,
  });
}

/**
 * Print many shift receipts in one job (page-break between each invoice).
 * One copy per sale — use for end-of-shift batch reprint.
 */
export async function printReceiptsBatch(
  sales: Sale[],
  branch: Branch,
  options: { paperWidth?: 58 | 80; direct?: boolean; allowDialogFallback?: boolean } = {},
): Promise<{ success: boolean; count: number }> {
  const list = (sales || []).filter((s) => s && String(s.status || '').toLowerCase() !== 'voided');
  if (list.length === 0) return { success: false, count: 0 };

  const printerConfig = getPrinterConfig();
  const paperMm = normalizePaperWidth(options.paperWidth ?? printerConfig.paperWidth);
  const company = getCompanySettings();
  const printableMm = paperMm === 80 ? 66 : 44;
  const width = `${paperMm}mm`;
  const contentWidth = `${printableMm}mm`;
  const leftPadMm = Math.max(0, 2 + normalizeOffsetMm(printerConfig.horizontalOffsetMm));
  const baseFont = paperMm === 80 ? 12 : 10;
  const largeFont = paperMm === 80 ? 14 : 11;
  const totalFont = paperMm === 80 ? 15 : 12;
  const smallFont = paperMm === 80 ? 10 : 9;

  const bodies: string[] = [];
  for (const sale of list) {
    const fiscalSale = await withFiscalHash(sale);
    let qrCodeDataURL = '';
    try {
      const { generateAGTQRCodeDataURL } = await import('./agtQRCode');
      qrCodeDataURL = await generateAGTQRCodeDataURL(fiscalSale, branch, { size: 100, margin: 1 });
    } catch (error) {
      console.warn('[thermal] QR skipped for batch print:', fiscalSale.invoiceNumber, error);
    }
    bodies.push(buildReceiptCopyBody(fiscalSale, branch, paperMm, company, qrCodeDataURL, undefined));
  }

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Recibos do turno (${list.length})</title>
  <style>
    @page { size: ${width} auto; margin: 0; }
    .receipt-copy {
      width: ${contentWidth};
      max-width: ${contentWidth};
      margin: 0;
      padding-left: ${leftPadMm}mm;
    }
    * {
      margin: 0; padding: 0; box-sizing: border-box; color: #000;
      -webkit-print-color-adjust: exact; print-color-adjust: exact;
    }
    html, body { background: #fff; }
    body {
      font-family: 'Courier New', monospace;
      font-size: ${baseFont}px;
      font-weight: 700;
      -webkit-font-smoothing: none;
      line-height: 1.25;
      width: ${width};
      max-width: ${width};
      padding: 0;
      color: #000;
      word-wrap: break-word;
      overflow-wrap: anywhere;
    }
    .receipt-copy + .receipt-copy {
      page-break-before: always;
      break-before: page;
    }
    .center { text-align: center; }
    .bold { font-weight: bold; }
    .large { font-size: ${largeFont}px; }
    .small { font-size: ${smallFont}px; }
    .divider { border-top: 1px dashed #000; margin: 4px 0; }
    .double-divider { border-top: 3px solid #000; margin: 4px 0; }
    .row { display: flex; justify-content: space-between; gap: 6px; margin: 2px 0; }
    .row span:first-child { overflow-wrap: anywhere; }
    .row span:last-child { white-space: nowrap; text-align: right; }
    .item-name { margin-top: 4px; overflow-wrap: anywhere; }
    .item-details { display: flex; justify-content: space-between; gap: 6px; padding-left: 8px; font-size: ${smallFont + 1}px; }
    .item-details span:last-child { white-space: nowrap; }
    .total-row { font-size: ${totalFont}px; font-weight: bold; margin: 5px 0; }
    .footer { margin-top: 15px; font-size: 10px; }
    @media print {
      html, body, * {
        -webkit-print-color-adjust: exact; print-color-adjust: exact; color: #000 !important;
      }
      .qr { filter: grayscale(100%) contrast(1000%); image-rendering: pixelated; }
    }
  </style>
</head>
<body data-batch="${list.length}">
  ${bodies.join('\n')}
</body>
</html>`;

  const config = getPrinterConfig();
  const deviceName = config.deviceName;
  const useSilent = !!(options.direct && deviceName?.trim());
  const { printHtml } = await import('./printHtml');
  await printHtml(html, {
    direct: options.direct,
    silent: useSilent,
    deviceName,
    pageWidthMm: paperMm,
    allowDialogFallback: options.allowDialogFallback ?? !useSilent,
  });
  return { success: true, count: list.length };
}

function normalizePrintReceiptOptions(
  openDrawerOrOptions: boolean | PrintReceiptOptions = false,
): PrintReceiptOptions {
  if (typeof openDrawerOrOptions === 'boolean') {
    return { openDrawer: openDrawerOrOptions };
  }
  return openDrawerOrOptions;
}

/** POS auto-print: always thermal HTML path (QR + hash), 2 copies (original + customer). */
export async function printPosThermalReceipts(
  sale: Sale,
  branch: Branch,
  options: { openDrawer?: boolean } = {},
): Promise<{ success: boolean; method: string; needsPrinterSetup?: boolean }> {
  const saved = getPrinterConfig();
  const deviceName = saved.deviceName?.trim();
  if (!deviceName) {
    return { success: false, method: 'browser', needsPrinterSetup: true };
  }
  // Force browser/Electron HTML print — USB ESC/POS has no QR code or hash block.
  const config: PrinterConfig = {
    ...saved,
    type: 'browser',
    paperWidth: normalizePaperWidth(saved.paperWidth),
  };
  return printReceipt(sale, branch, config, {
    openDrawer: options.openDrawer ?? false,
    copies: POS_RECEIPT_COPY_LABELS.length,
    copyLabels: [...POS_RECEIPT_COPY_LABELS],
    direct: true,
    allowDialogFallback: false,
  });
}

// Main print function - tries thermal first, falls back to browser
export async function printReceipt(
  sale: Sale,
  branch: Branch,
  config: PrinterConfig = DEFAULT_PRINTER_CONFIG,
  openDrawerOrOptions: boolean | PrintReceiptOptions = false,
): Promise<{ success: boolean; method: string }> {
  const fiscalSale = await withFiscalHash(sale);
  const options = normalizePrintReceiptOptions(openDrawerOrOptions);
  const copies = Math.max(1, options.copies ?? 1);
  const copyLabels = options.copyLabels ?? [];
  const labels = Array.from({ length: copies }, (_, i) => copyLabels[i]);

  if (config.type === 'usb' && 'serial' in navigator) {
    try {
      let serialOk = true;
      for (let copyIndex = 0; copyIndex < copies; copyIndex++) {
        const copyLabel = copyLabels[copyIndex];
        const openDrawer = options.openDrawer === true && copyIndex === 0;
        let data = generateESCPOSReceipt(fiscalSale, branch, config, copyLabel);

        if (openDrawer) {
          const encoder = new TextEncoder();
          const drawerCmd = encoder.encode(ESC_POS.OPEN_DRAWER);
          const combined = new Uint8Array(data.length + drawerCmd.length);
          combined.set(drawerCmd);
          combined.set(data, drawerCmd.length);
          data = combined;
        }

        const success = await printViaSerial(data);
        if (!success) {
          serialOk = false;
          break;
        }
      }
      if (serialOk) {
        return { success: true, method: 'serial' };
      }
    } catch (error) {
      console.warn('Serial printing failed, falling back to browser:', error);
    }
  }

  try {
    await printViaBrowser(fiscalSale, branch, config.paperWidth, labels, {
      direct: options.direct ?? false,
      deviceName: config.deviceName,
      allowDialogFallback: options.allowDialogFallback,
    });
    return { success: true, method: 'browser' };
  } catch (error) {
    console.error('Browser print failed:', error);
    return { success: false, method: 'browser' };
  }
}

// Open cash drawer only
export async function openCashDrawer(): Promise<boolean> {
  try {
    if (!('serial' in navigator)) {
      console.warn('Web Serial API not supported for cash drawer');
      return false;
    }
    
    const port = await (navigator as any).serial.requestPort();
    await port.open({ baudRate: 9600 });
    
    const encoder = new TextEncoder();
    const data = encoder.encode(ESC_POS.OPEN_DRAWER);
    
    const writer = port.writable.getWriter();
    await writer.write(data);
    writer.releaseLock();
    
    await port.close();
    return true;
  } catch (error) {
    console.error('Failed to open cash drawer:', error);
    return false;
  }
}

/** Exclude virtual/PDF printers — not suitable for POS thermal receipts. */
export function isLikelyThermalPrinterName(name: string): boolean {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  if (/pdf|xps|fax|onenote|anydesk|microsoft print|send to|document writer|snagit|cutepdf|bullzip|adobe/i.test(n)) {
    return false;
  }
  return /thermal|pos|receipt|ticket|epson|star|bixolon|citizen|xprinter|gprinter|mp-|tm-|rp\d|esc\/pos|80mm|58mm|rongta|zjiang|hprt|sunmi/i.test(n);
}

/** Pick the best Windows printer for silent POS thermal printing. */
export function pickLikelyThermalPrinter(
  printers: Array<{ name: string }>,
): string | undefined {
  const names = printers.map((p) => String(p.name || '').trim()).filter(Boolean);
  const thermal = names.find((name) => isLikelyThermalPrinterName(name));
  if (thermal) return thermal;
  const nonVirtual = names.find((name) => !/pdf|xps|fax|microsoft print/i.test(name.toLowerCase()));
  return nonVirtual;
}

export function isPosPrinterConfigured(): boolean {
  return !!getPrinterConfig().deviceName?.trim();
}

function normalizePaperWidth(value: unknown): 58 | 80 {
  return Number(value) === 58 ? 58 : 80;
}

function normalizePrinterType(value: unknown): PrinterConfig['type'] {
  return value === 'usb' || value === 'serial' || value === 'network' ? value : 'browser';
}

// Get saved printer configuration
export function getPrinterConfig(): PrinterConfig {
  try {
    const saved = localStorage.getItem('kwanza_printer_config');
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<PrinterConfig>;
      const paperWidth = normalizePaperWidth(parsed.paperWidth);
      return {
        ...DEFAULT_PRINTER_CONFIG,
        ...parsed,
        type: normalizePrinterType(parsed.type),
        paperWidth,
        characterWidth:
          Number(parsed.characterWidth) > 0
            ? Number(parsed.characterWidth)
            : paperWidth === 80
              ? 48
              : 32,
        deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : undefined,
        posAutoPrint: parsed.posAutoPrint,
        horizontalOffsetMm: normalizeOffsetMm(parsed.horizontalOffsetMm),
      };
    }
  } catch (error) {
    console.error('Error loading printer config:', error);
  }
  return { ...DEFAULT_PRINTER_CONFIG };
}

function printerDiskWithoutOfflineLogin(disk: Record<string, unknown>): Record<string, unknown> {
  const { [OFFLINE_LOGIN_PRINTER_KEY]: _ignored, ...rest } = disk;
  return rest;
}

/** Restore printer from Electron userData when this window's localStorage is empty (e.g. secondary login). */
export async function hydratePrinterConfigFromDisk(): Promise<PrinterConfig> {
  const local = getPrinterConfig();
  if (local.deviceName?.trim()) return local;
  try {
    const disk = await window.electronAPI?.app?.getPrinterConfig?.();
    const printerOnly = disk && typeof disk === 'object'
      ? printerDiskWithoutOfflineLogin(disk as Record<string, unknown>)
      : null;
    if (printerOnly && typeof (printerOnly as any).deviceName === 'string' && (printerOnly as any).deviceName.trim()) {
      const merged: PrinterConfig = {
        ...DEFAULT_PRINTER_CONFIG,
        ...printerOnly,
        type: normalizePrinterType((printerOnly as any).type),
        paperWidth: normalizePaperWidth((printerOnly as any).paperWidth),
        deviceName: String((printerOnly as any).deviceName),
        posAutoPrint: (printerOnly as any).posAutoPrint !== false,
        horizontalOffsetMm: normalizeOffsetMm((printerOnly as any).horizontalOffsetMm),
      } as PrinterConfig;
      localStorage.setItem('kwanza_printer_config', JSON.stringify(merged));
      localStorage.setItem('kwanza_printer_configured', 'true');
      return merged;
    }
  } catch (e) {
    console.warn('[printer] hydrate from disk failed:', e);
  }
  return local;
}

// Save printer configuration
export function savePrinterConfig(config: PrinterConfig): void {
  const paperWidth = normalizePaperWidth(config.paperWidth);
  const normalized: PrinterConfig = {
    ...config,
    type: normalizePrinterType(config.type),
    paperWidth,
    characterWidth: paperWidth === 80 ? 48 : 32,
    posAutoPrint: config.deviceName?.trim() ? (config.posAutoPrint ?? true) : config.posAutoPrint,
    horizontalOffsetMm: normalizeOffsetMm(config.horizontalOffsetMm),
  };
  localStorage.setItem('kwanza_printer_config', JSON.stringify(normalized));
  if (normalized.deviceName?.trim()) {
    localStorage.setItem('kwanza_printer_configured', 'true');
  }
  // Machine-level copy so logout / secondary Electron windows keep the same printer.
  // Preserve the offline-login map that shares this JSON on older Electron shells.
  try {
    void (async () => {
      const disk = await window.electronAPI?.app?.getPrinterConfig?.();
      const preserved = disk && typeof disk === 'object'
        ? (disk as Record<string, unknown>)[OFFLINE_LOGIN_PRINTER_KEY]
        : undefined;
      await window.electronAPI?.app?.setPrinterConfig?.({
        ...(normalized as unknown as Record<string, unknown>),
        ...(preserved != null ? { [OFFLINE_LOGIN_PRINTER_KEY]: preserved } : {}),
      });
    })();
  } catch {
    /* ignore */
  }
}
