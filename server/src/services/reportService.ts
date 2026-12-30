import JSZip from 'jszip';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { XMLValidator } from 'fast-xml-parser';
import prisma from '../db/prisma';
import { buildCleanPhotoCaption } from './aiService';

const TEMPLATES_DIR = process.env.TEMPLATES_DIR || path.resolve(__dirname, '../../../templates');
const STORAGE_DIR = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');
const REPORTS_DIR = path.join(STORAGE_DIR, 'reports');
const TIMESHEETS_DIR = path.join(STORAGE_DIR, 'timesheets');

if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
if (!fs.existsSync(TIMESHEETS_DIR)) fs.mkdirSync(TIMESHEETS_DIR, { recursive: true });

export interface TimesheetDayRow {
  srNo?: string;
  inspectionDate: string;
  travelFrom: string;
  travelTo: string;
  inspectionHrs: string;
  reportingHrs: string;
  travelHrs: string;
  extraHrs: string;
  kmRoundTrip: string;
  remarks: string;
}

export interface TimesheetData {
  providedByKti: boolean;
  tsNumber: string;
  tsIssueDate: string;
  dayShift: boolean;
  nightShift: boolean;
  clientName: string;
  clientRfiNo: string;
  projectName: string;
  projectNumber: string;
  inspectionLocation: string;
  vendorName: string;
  vendorContactPerson: string;
  subVendorName: string;
  itemsInspected: string;
  country: string;
  repeatVisitRequired: boolean;
  inspectorName: string;
  irReferenceNo: string;
  ktiJobNo: string;
  clientToKtiPoNo: string;
  poDateToKti: string;
  ktiInvoiceNo: string;
  leaveDetailsBlank: boolean;
  detailsRows: TimesheetDayRow[];
  totalNormalManDays?: string;
  totalNormalHrs?: string;
  totalOffDaysWorked?: string;
  totalExtraHrs?: string;
  totalOffDaysHrs?: string;
  divisionManagerName?: string;
  clientApproverName?: string;
  supportedAttachments?: string;
  includePhotos?: boolean;
}

function stripInvalidXmlChars(text: string): string {
  return String(text || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
}

function escapeXml(unsafe: string): string {
  if (!unsafe) return '';
  return stripInvalidXmlChars(unsafe)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface ReportOptions {
  templateName?: string;
  reportDate?: string;
  filterDate?: string;
  onlyCompleted?: boolean;
}

export interface TemplateResolutionResult {
  requestedName: string;
  resolvedPath: string;
  resolvedName: string;
  resolutionMethod: 'EXACT_DOCX' | 'DOC_TO_DOCX_COUNTERPART' | 'NORMALIZED_MATCH' | 'INSPECTION_DOCUMENT' | 'PROJECT_DOCUMENT' | 'FALLBACK';
  fallbackUsed: boolean;
  fallbackReason?: string;
  fileSizeBytes: number;
}

export interface GenerationLogEntry {
  id: string;
  timestamp: string;
  inspectionId: string;
  reportNumber: string;
  projectName?: string;
  customerName?: string;
  requestedTemplate: string;
  resolvedTemplate: string;
  resolvedPath: string;
  resolutionMethod: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  outputFormat: 'docx' | 'pdf';
  outputPath?: string;
  outputFilename?: string;
  outputSizeBytes?: number;
  durationMs: number;
  itemsCount: number;
  activitiesCount: number;
  photosCount: number;
  isSuccess: boolean;
  errorMessage?: string;
}

const LOGS_FILE = path.join(REPORTS_DIR, 'generation_logs.json');

export class ReportService {
  private lastResolution: TemplateResolutionResult | null = null;
  private inMemoryLogs: GenerationLogEntry[] = [];

  getLastResolution(): TemplateResolutionResult | null {
    return this.lastResolution;
  }

  async recordGenerationLog(entry: GenerationLogEntry): Promise<void> {
    try {
      this.inMemoryLogs.unshift(entry);
      if (this.inMemoryLogs.length > 300) this.inMemoryLogs.pop();

      let diskLogs: GenerationLogEntry[] = [];
      if (fs.existsSync(LOGS_FILE)) {
        try {
          diskLogs = JSON.parse(fs.readFileSync(LOGS_FILE, 'utf8'));
        } catch {}
      }
      diskLogs.unshift(entry);
      if (diskLogs.length > 500) diskLogs = diskLogs.slice(0, 500);
      fs.writeFileSync(LOGS_FILE, JSON.stringify(diskLogs, null, 2), 'utf8');
    } catch (logErr) {
      console.warn('[ReportService] Could not persist generation log:', logErr);
    }
  }

  async getGenerationLogs(inspectionId?: string, limit = 100): Promise<GenerationLogEntry[]> {
    let combinedLogs: GenerationLogEntry[] = [...this.inMemoryLogs];
    if (fs.existsSync(LOGS_FILE)) {
      try {
        const diskLogs: GenerationLogEntry[] = JSON.parse(fs.readFileSync(LOGS_FILE, 'utf8'));
        const seenIds = new Set(combinedLogs.map(l => l.id));
        for (const dl of diskLogs) {
          if (!seenIds.has(dl.id)) {
            combinedLogs.push(dl);
            seenIds.add(dl.id);
          }
        }
      } catch {}
    }

    // Also supplement with ReportVersion history from DB if available
    try {
      const versions = await prisma.reportVersion.findMany({
        where: inspectionId ? { inspectionId } : undefined,
        orderBy: { generatedAt: 'desc' },
        take: 50,
        include: {
          inspection: {
            include: { project: true }
          }
        }
      });

      const seenTimestamps = new Set(combinedLogs.map(l => `${l.inspectionId}_${l.timestamp}`));
      for (const v of versions) {
        let snap: any = {};
        try { snap = JSON.parse(v.snapshotData || '{}'); } catch {}
        const ts = v.generatedAt.toISOString();
        const key = `${v.inspectionId}_${ts}`;
        if (!seenTimestamps.has(key)) {
          seenTimestamps.add(key);
          combinedLogs.push({
            id: `v-${v.id}`,
            timestamp: ts,
            inspectionId: v.inspectionId,
            reportNumber: v.inspection?.reportNumber || 'draft',
            projectName: v.inspection?.project?.projectName,
            customerName: v.inspection?.project?.customerName,
            requestedTemplate: snap.requestedTemplate || snap.template || 'master-template.docx',
            resolvedTemplate: snap.resolvedTemplate || snap.template || 'master-template.docx',
            resolvedPath: snap.resolvedPath || v.docxStorageKey || '',
            resolutionMethod: snap.resolutionMethod || (snap.fallbackUsed ? 'FALLBACK' : 'DATABASE_ARCHIVE'),
            fallbackUsed: !!snap.fallbackUsed,
            fallbackReason: snap.fallbackReason,
            outputFormat: v.pdfStorageKey ? 'pdf' : 'docx',
            outputPath: v.docxStorageKey || '',
            outputFilename: path.basename(v.docxStorageKey || ''),
            durationMs: snap.durationMs || 0,
            itemsCount: snap.items || 0,
            activitiesCount: snap.activities || 0,
            photosCount: snap.photos || 0,
            isSuccess: true,
          });
        }
      }
    } catch {}

    combinedLogs.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    if (inspectionId) {
      combinedLogs = combinedLogs.filter(l => l.inspectionId === inspectionId);
    }
    return combinedLogs.slice(0, limit);
  }

  private customTemplatesTableReady = false;

  private normalizeTemplateKey(name: string): string {
    return String(name || '')
      .toLowerCase()
      .replace(/\.docx?$/i, '')
      .replace(/[^a-z0-9]/g, '');
  }

  private async ensureCustomTemplateTable(): Promise<boolean> {
    if (this.customTemplatesTableReady) return true;
    if (typeof (prisma as any)?.$executeRawUnsafe !== 'function') return false;
    try {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS custom_template_blobs (
          name TEXT PRIMARY KEY,
          type TEXT NOT NULL DEFAULT 'IR',
          display_name TEXT,
          file_data TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      this.customTemplatesTableReady = true;
      return true;
    } catch (err: any) {
      console.warn('[ReportService] Could not initialize custom_template_blobs table:', err?.message || err);
      return false;
    }
  }

  public async saveTemplateBlobToDb(
    name: string,
    filePath: string,
    type: 'IR' | 'FR' | 'TS' = 'IR',
    displayName?: string
  ): Promise<void> {
    if (!filePath || !fs.existsSync(filePath)) return;
    if (!(await this.ensureCustomTemplateTable())) return;
    if (typeof (prisma as any)?.$executeRawUnsafe !== 'function') return;
    try {
      const fileData = fs.readFileSync(filePath).toString('base64');
      await prisma.$executeRawUnsafe(
        `
        INSERT INTO custom_template_blobs (name, type, display_name, file_data, updated_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (name) DO UPDATE SET
          type = EXCLUDED.type,
          display_name = COALESCE(EXCLUDED.display_name, custom_template_blobs.display_name),
          file_data = EXCLUDED.file_data,
          updated_at = NOW()
        `,
        name,
        type,
        displayName || null,
        fileData
      );
    } catch (err: any) {
      console.warn('[ReportService] Could not persist template blob to DB:', err?.message || err);
    }
  }

  private async loadTemplateBlobFromDb(
    targetName: string
  ): Promise<{ name: string; path: string; size: number; matchType: 'EXACT_DOCX' | 'NORMALIZED_MATCH' } | null> {
    if (!(await this.ensureCustomTemplateTable())) return null;
    if (typeof (prisma as any)?.$queryRawUnsafe !== 'function') return null;
    try {
      const rows = (await prisma.$queryRawUnsafe(
        `SELECT name, type, display_name, file_data FROM custom_template_blobs`
      )) as Array<{ name: string; type: string; display_name: string | null; file_data: string }>;
      if (!Array.isArray(rows) || rows.length === 0) return null;

      const docxTarget = targetName.replace(/\.doc$/i, '.docx');
      const normTarget = this.normalizeTemplateKey(targetName);

      let matched = rows.find(r => r.name === targetName || r.name === docxTarget);
      let exact = Boolean(matched);

      if (!matched) {
        matched = rows.find(
          r =>
            r.name.toLowerCase() === targetName.toLowerCase() ||
            r.name.toLowerCase() === docxTarget.toLowerCase()
        );
        exact = Boolean(matched);
      }
      if (!matched && normTarget) {
        matched = rows.find(r => this.normalizeTemplateKey(r.name) === normTarget);
      }
      if (!matched && normTarget.length >= 8) {
        matched = rows.find(r => {
          const fn = this.normalizeTemplateKey(r.name);
          return fn.length >= 8 && (fn.includes(normTarget) || normTarget.includes(fn));
        });
      }

      if (!matched || !matched.file_data) return null;

      if (!fs.existsSync(TEMPLATES_DIR)) fs.mkdirSync(TEMPLATES_DIR, { recursive: true });
      const buf = Buffer.from(matched.file_data, 'base64');
      if (buf.length < 100) return null;

      const destPath = path.join(TEMPLATES_DIR, matched.name);
      fs.writeFileSync(destPath, buf);

      const safeType: 'IR' | 'FR' | 'TS' =
        matched.type === 'FR' || matched.type === 'TS' ? matched.type : 'IR';
      await this.updateTemplateCategory(matched.name, safeType, true, matched.display_name || undefined);

      return {
        name: matched.name,
        path: destPath,
        size: buf.length,
        matchType: exact ? 'EXACT_DOCX' : 'NORMALIZED_MATCH',
      };
    } catch (err: any) {
      console.warn('[ReportService] Could not load template blob from DB:', err?.message || err);
      return null;
    }
  }

  public async hydrateTemplatesFromDb(): Promise<void> {
    if (!(await this.ensureCustomTemplateTable())) return;
    if (typeof (prisma as any)?.$queryRawUnsafe !== 'function') return;
    try {
      const metaRows = (await prisma.$queryRawUnsafe(
        `SELECT name, type, display_name FROM custom_template_blobs`
      )) as Array<{ name: string; type: string; display_name: string | null }>;
      if (!Array.isArray(metaRows) || metaRows.length === 0) return;

      if (!fs.existsSync(TEMPLATES_DIR)) fs.mkdirSync(TEMPLATES_DIR, { recursive: true });

      for (const row of metaRows) {
        const diskPath = path.join(TEMPLATES_DIR, row.name);
        const needsRestore = !fs.existsSync(diskPath) || fs.statSync(diskPath).size === 0;
        if (needsRestore) {
          const fullRows = (await prisma.$queryRawUnsafe(
            `SELECT file_data FROM custom_template_blobs WHERE name = $1 LIMIT 1`,
            row.name
          )) as Array<{ file_data: string }>;
          const b64 = fullRows?.[0]?.file_data;
          if (b64) {
            fs.writeFileSync(diskPath, Buffer.from(b64, 'base64'));
          }
        }
        const safeType: 'IR' | 'FR' | 'TS' =
          row.type === 'FR' || row.type === 'TS' ? row.type : 'IR';
        await this.updateTemplateCategory(row.name, safeType, true, row.display_name || undefined);
      }
    } catch (err: any) {
      console.warn('[ReportService] Template DB hydration skipped:', err?.message || err);
    }
  }

  public async finalizeAndPersistUploadedTemplate(
    uploadedPath: string,
    originalName: string,
    formatType: 'IR' | 'FR' | 'TS'
  ): Promise<{ name: string; path: string; size: number }> {
    let finalFileName = originalName;
    let finalPath = uploadedPath;

    if (originalName.toLowerCase().endsWith('.doc') || !(await this.isValidOpenXmlDocx(uploadedPath))) {
      const docxName = originalName.toLowerCase().endsWith('.doc')
        ? originalName.replace(/\.doc$/i, '.docx')
        : originalName;
      const docxPath = path.join(TEMPLATES_DIR, docxName);
      const converted = await this.convertDocToDocx(uploadedPath, docxPath);
      if (converted && fs.existsSync(converted) && (await this.isValidOpenXmlDocx(converted))) {
        if (uploadedPath !== converted && fs.existsSync(uploadedPath)) {
          try { fs.unlinkSync(uploadedPath); } catch {}
        }
        finalPath = converted;
        finalFileName = path.basename(converted);
      } else {
        try { if (fs.existsSync(uploadedPath)) fs.unlinkSync(uploadedPath); } catch {}
        throw new Error(
          `Legacy .doc file "${originalName}" could not be converted to .docx on this server. Please save it as ".docx" in Microsoft Word and upload again (or select the built-in Wood P5-DBN Official IR Format).`
        );
      }
    }

    await this.updateTemplateCategory(finalFileName, formatType, true);
    await this.saveTemplateBlobToDb(finalFileName, finalPath, formatType);

    return {
      name: finalFileName,
      path: finalPath,
      size: fs.statSync(finalPath).size,
    };
  }

  private selectFallbackTemplateName(requestedName: string, inspection?: any): string {
    const combined = [
      requestedName || '',
      inspection?.selectedTemplate || '',
      inspection?.reportNumber || '',
      inspection?.project?.poNumber || '',
      inspection?.project?.projectNumber || '',
      inspection?.project?.projectName || '',
    ].join(' ').toLowerCase();
    const isFR =
      inspection?.reportFormatType === 'FR' ||
      /(?:^|[\s._-])fr(?:$|[\s._-])|\b(fr|fir)\b|flash/i.test(combined);
    if (isFR) return 'NPCC-ADNOC-Flash-Report-Template.docx';

    if (/p5[\s._-]*dbn|po\.?\s*608200|ab[\s._-]*013|tbwes|triveni|habshan|ir[\s._-]*p5/.test(combined)) {
      if (fs.existsSync(path.join(TEMPLATES_DIR, 'P5-DBN-IR-Format.docx'))) {
        return 'P5-DBN-IR-Format.docx';
      }
      if (fs.existsSync(path.join(TEMPLATES_DIR, '( UPDATED ) P5-DBN-Vendor PO #- Vendor Name-IR-XXXX. (1).docx'))) {
        return '( UPDATED ) P5-DBN-Vendor PO #- Vendor Name-IR-XXXX. (1).docx';
      }
    }
    return 'master-template.docx';
  }

  private async isValidOpenXmlDocx(filePath: string): Promise<boolean> {
    try {
      if (!fs.existsSync(filePath)) return false;
      const buf = fs.readFileSync(filePath);
      if (buf.length < 100 || buf[0] !== 0x50 || buf[1] !== 0x4b) return false;
      const z = await JSZip.loadAsync(buf);
      return Boolean(z.file('word/document.xml'));
    } catch {
      return false;
    }
  }

  /**
   * Cross-platform legacy .doc -> OpenXML .docx converter:
   *  - Already-OpenXML files uploaded with .doc extension: copies cleanly
   *  - Windows: Microsoft Word COM via convert_doc.ps1
   *  - Linux (Render/Docker) or fallback: LibreOffice Writer headless (`soffice --headless --convert-to docx`)
   * Uses execFileSync with argv arrays so spaces and parentheses `(1) (1).doc` never break shell parsing.
   */
  public async convertDocToDocx(inputPath: string, outputPath?: string): Promise<string | null> {
    if (!inputPath || !fs.existsSync(inputPath)) return null;
    const targetDocx = outputPath || (inputPath.toLowerCase().endsWith('.docx') ? inputPath : inputPath.replace(/\.doc$/i, '.docx'));

    if (targetDocx !== inputPath && await this.isValidOpenXmlDocx(targetDocx)) {
      return targetDocx;
    }

    if (await this.isValidOpenXmlDocx(inputPath)) {
      if (targetDocx !== inputPath) {
        fs.copyFileSync(inputPath, targetDocx);
      }
      return targetDocx;
    }

    // 1. Windows Word COM conversion
    if (process.platform === 'win32') {
      const psScript = path.resolve(__dirname, '../../../convert_doc.ps1');
      if (fs.existsSync(psScript)) {
        try {
          execFileSync(
            'powershell',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, '-InputPath', inputPath, '-OutputPath', targetDocx],
            { timeout: 35000, stdio: 'pipe' }
          );
          if (await this.isValidOpenXmlDocx(targetDocx)) {
            return targetDocx;
          }
        } catch (err: any) {
          console.warn('[ReportService] Word COM .doc -> .docx conversion failed:', err?.message || err);
        }
      }
    }

    // 2. LibreOffice Writer headless conversion (Linux / Render / Docker / Windows with LibreOffice)
    const outDir = path.dirname(targetDocx);
    const loBins = process.platform === 'win32'
      ? ['soffice', 'C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe']
      : ['soffice', 'libreoffice', '/usr/bin/soffice', '/usr/bin/libreoffice'];

    for (const bin of loBins) {
      try {
        execFileSync(
          bin,
          ['--headless', '--norestore', '--invisible', '--convert-to', 'docx', '--outdir', outDir, inputPath],
          { timeout: 45000, stdio: 'pipe' }
        );
        const loProduced = path.join(outDir, `${path.basename(inputPath, path.extname(inputPath))}.docx`);
        if (loProduced !== targetDocx && fs.existsSync(loProduced)) {
          fs.copyFileSync(loProduced, targetDocx);
        }
        if (await this.isValidOpenXmlDocx(targetDocx)) {
          return targetDocx;
        }
      } catch {}
    }

    return null;
  }

  async resolveTemplateWithDiagnostics(name: string, inspection?: any): Promise<TemplateResolutionResult> {
    const fallbackTemplate = this.selectFallbackTemplateName(name, inspection);
    const rawTarget = (name || inspection?.selectedTemplate || '').trim();
    const effectiveTarget = rawTarget || fallbackTemplate;

    // 1. Direct .docx match if target was .doc
    const docxName = effectiveTarget.replace(/\.doc$/i, '.docx');
    if (docxName !== effectiveTarget && fs.existsSync(path.join(TEMPLATES_DIR, docxName))) {
      const p = path.join(TEMPLATES_DIR, docxName);
      return {
        requestedName: effectiveTarget,
        resolvedPath: p,
        resolvedName: docxName,
        resolutionMethod: 'DOC_TO_DOCX_COUNTERPART',
        fallbackUsed: false,
        fileSizeBytes: fs.statSync(p).size,
      };
    }

    // 2. Direct exact match in TEMPLATES_DIR
    const directPath = path.join(TEMPLATES_DIR, effectiveTarget);
    if (fs.existsSync(directPath)) {
      if (effectiveTarget.toLowerCase().endsWith('.doc')) {
        const counterpartDocx = effectiveTarget.replace(/\.doc$/i, '.docx');
        const counterpartPath = path.join(TEMPLATES_DIR, counterpartDocx);
        if (fs.existsSync(counterpartPath)) {
          return {
            requestedName: effectiveTarget,
            resolvedPath: counterpartPath,
            resolvedName: counterpartDocx,
            resolutionMethod: 'DOC_TO_DOCX_COUNTERPART',
            fallbackUsed: false,
            fileSizeBytes: fs.statSync(counterpartPath).size,
          };
        }
      }
      return {
        requestedName: effectiveTarget,
        resolvedPath: directPath,
        resolvedName: effectiveTarget,
        resolutionMethod: 'EXACT_DOCX',
        fallbackUsed: false,
        fileSizeBytes: fs.statSync(directPath).size,
      };
    }

    // 3. Absolute path or relative to cwd
    if (fs.existsSync(path.resolve(docxName))) {
      const p = path.resolve(docxName);
      return {
        requestedName: effectiveTarget,
        resolvedPath: p,
        resolvedName: path.basename(p),
        resolutionMethod: 'EXACT_DOCX',
        fallbackUsed: false,
        fileSizeBytes: fs.statSync(p).size,
      };
    }
    if (fs.existsSync(path.resolve(effectiveTarget))) {
      const p = path.resolve(effectiveTarget);
      return {
        requestedName: effectiveTarget,
        resolvedPath: p,
        resolvedName: path.basename(p),
        resolutionMethod: 'EXACT_DOCX',
        fallbackUsed: false,
        fileSizeBytes: fs.statSync(p).size,
      };
    }

    // 4. Normalized lookup in TEMPLATES_DIR
    if (fs.existsSync(TEMPLATES_DIR)) {
      const files = fs.readdirSync(TEMPLATES_DIR);
      const normTarget = effectiveTarget.toLowerCase().replace(/\.docx?$/i, '').replace(/[^a-z0-9]/g, '');
      const docxFiles = files.filter(f => f.toLowerCase().endsWith('.docx'));
      const exactNorm = docxFiles.find(f => f.toLowerCase().replace(/\.docx?$/i, '').replace(/[^a-z0-9]/g, '') === normTarget);
      if (exactNorm) {
        const p = path.join(TEMPLATES_DIR, exactNorm);
        return {
          requestedName: effectiveTarget,
          resolvedPath: p,
          resolvedName: exactNorm,
          resolutionMethod: 'NORMALIZED_MATCH',
          fallbackUsed: false,
          fileSizeBytes: fs.statSync(p).size,
        };
      }
      const partialNorm =
        normTarget.length >= 8
          ? docxFiles.find(f => {
              const fn = this.normalizeTemplateKey(f);
              return fn.length >= 8 && (fn.includes(normTarget) || normTarget.includes(fn));
            })
          : undefined;
      if (partialNorm) {
        const p = path.join(TEMPLATES_DIR, partialNorm);
        return {
          requestedName: effectiveTarget,
          resolvedPath: p,
          resolvedName: partialNorm,
          resolutionMethod: 'NORMALIZED_MATCH',
          fallbackUsed: false,
          fileSizeBytes: fs.statSync(p).size,
        };
      }
    }

    // 4.5. Check persistent Postgres custom_template_blobs (survives ephemeral container restarts/deploys)
    const dbRestored = await this.loadTemplateBlobFromDb(effectiveTarget);
    if (dbRestored) {
      return {
        requestedName: effectiveTarget,
        resolvedPath: dbRestored.path,
        resolvedName: dbRestored.name,
        resolutionMethod: dbRestored.matchType,
        fallbackUsed: false,
        fileSizeBytes: dbRestored.size,
      };
    }

    // 5. Look in inspection documents (if uploaded under Documents tab)
    if (inspection?.documents?.length > 0) {
      const norm = this.normalizeTemplateKey(effectiveTarget);
      const docMatch = inspection.documents.find((d: any) => {
        const orig = (d.originalFilename || '').toLowerCase();
        return orig === effectiveTarget.toLowerCase() ||
               orig === docxName.toLowerCase() ||
               this.normalizeTemplateKey(orig) === norm ||
               d.documentType === 'INSPECTION_REPORT';
      });
      if (docMatch && docMatch.storageKey) {
        let p = path.resolve(docMatch.storageKey);
        if (!fs.existsSync(p)) {
          p = path.join(STORAGE_DIR, docMatch.storageKey);
        }
        if (fs.existsSync(p)) {
          if (p.toLowerCase().endsWith('.doc') || !(await this.isValidOpenXmlDocx(p))) {
            const convTarget = path.join(TEMPLATES_DIR, docMatch.originalFilename.replace(/\.doc$/i, '.docx'));
            const converted = await this.convertDocToDocx(p, convTarget);
            if (converted && fs.existsSync(converted)) {
              p = converted;
            }
          }
          if (await this.isValidOpenXmlDocx(p)) {
            return {
              requestedName: effectiveTarget,
              resolvedPath: p,
              resolvedName: path.basename(p),
              resolutionMethod: 'INSPECTION_DOCUMENT',
              fallbackUsed: false,
              fileSizeBytes: fs.statSync(p).size,
            };
          }
        }
      }
    }

    // 6. Safe Fallback to standard master template
    const fbPath = path.join(TEMPLATES_DIR, fallbackTemplate);
    const fbSize = fs.existsSync(fbPath) ? fs.statSync(fbPath).size : 0;
    return {
      requestedName: effectiveTarget,
      resolvedPath: fbPath,
      resolvedName: fallbackTemplate,
      resolutionMethod: 'FALLBACK',
      fallbackUsed: true,
      fallbackReason: `Template file "${effectiveTarget}" was not found on server disk. Standard system template "${fallbackTemplate}" was automatically selected.`,
      fileSizeBytes: fbSize,
    };
  }

  async useDocumentAsTemplate(inspectionId: string, documentId: string): Promise<{ success: boolean; templateName: string; message: string }> {
    const doc = await prisma.document.findUnique({ where: { id: documentId } });
    if (!doc) throw new Error('Document not found');
    const ext = path.extname(doc.originalFilename).toLowerCase();
    if (ext !== '.docx' && ext !== '.doc') {
      throw new Error('Only .docx or .doc files can be used as report templates');
    }

    let sourcePath = path.resolve(doc.storageKey);
    if (!fs.existsSync(sourcePath)) {
      sourcePath = path.join(STORAGE_DIR, doc.storageKey);
    }
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Document file not found on disk: ${doc.storageKey}`);
    }

    let finalName = doc.originalFilename;
    const destPath = path.join(TEMPLATES_DIR, finalName);
    fs.copyFileSync(sourcePath, destPath);

    if (ext === '.doc' || !(await this.isValidOpenXmlDocx(destPath))) {
      const docxPath = destPath.toLowerCase().endsWith('.doc') ? destPath.replace(/\.doc$/i, '.docx') : destPath;
      const converted = await this.convertDocToDocx(destPath, docxPath);
      if (converted && (await this.isValidOpenXmlDocx(converted))) {
        if (destPath !== converted && fs.existsSync(destPath)) {
          try { fs.unlinkSync(destPath); } catch {}
        }
        finalName = path.basename(converted);
      } else {
        try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
        throw new Error(
          `Legacy .doc file "${doc.originalFilename}" could not be converted to .docx on this server. Please save it as .docx in Microsoft Word or select a built-in template (e.g., Wood P5-DBN Official IR Format).`
        );
      }
    }

    const tplType = /\b(fr|fir)\b|flash/i.test(finalName) ? 'FR' : 'IR';
    const finalDiskPath = path.join(TEMPLATES_DIR, finalName);
    await this.updateTemplateCategory(finalName, tplType, true);
    await this.saveTemplateBlobToDb(finalName, finalDiskPath, tplType);

    await prisma.inspection.update({
      where: { id: inspectionId },
      data: {
        selectedTemplate: finalName,
        reportFormatType: tplType,
      },
    });

    return {
      success: true,
      templateName: finalName,
      message: `Document "${doc.originalFilename}" is now set as the active format template!`,
    };
  }

  async getTemplates(): Promise<{ name: string; path: string; size: number; type: 'IR' | 'FR' | 'TS'; displayName: string; description?: string }[]> {
    await this.hydrateTemplatesFromDb();
    if (!fs.existsSync(TEMPLATES_DIR)) return [];
    const files = fs.readdirSync(TEMPLATES_DIR).filter(f => f.endsWith('.docx') || f.endsWith('.doc'));
    const metaPath = path.join(TEMPLATES_DIR, 'templates.json');
    let meta: any[] = [];
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {}
    }

    // Deduplicate: if both foo.docx and foo.doc exist, prefer foo.docx
    const seenBases = new Set<string>();
    const uniqueFiles: string[] = [];

    const sortedFiles = [...files].sort((a, b) => {
      if (a.endsWith('.docx') && !b.endsWith('.docx')) return -1;
      if (!a.endsWith('.docx') && b.endsWith('.docx')) return 1;
      return a.localeCompare(b);
    });

    for (const f of sortedFiles) {
      const base = f.replace(/\.docx?$/i, '').toLowerCase();
      if (!seenBases.has(base)) {
        seenBases.add(base);
        uniqueFiles.push(f);
      }
    }

    return uniqueFiles.map(f => {
      const baseName = f.replace(/\.docx?$/i, '').toLowerCase();
      const match = meta.find(m => m.name === f || m.name.replace(/\.docx?$/i, '').toLowerCase() === baseName);
      const isFR = /(?:^|[\s._-])fr(?:$|[\s._-])|22sept|final|\bfir\b|flash/i.test(f);
      const defaultType: 'IR' | 'FR' = isFR ? 'FR' : 'IR';
      return {
        name: f,
        path: path.join(TEMPLATES_DIR, f),
        size: fs.statSync(path.join(TEMPLATES_DIR, f)).size,
        type: match?.type || defaultType,
        displayName: match?.displayName || (f.replace(/\.docx?$/i, '') + (defaultType === 'FR' ? ' (FR)' : ' (IR)')),
        description: match?.description || (defaultType === 'FR' ? 'Final inspection report format' : 'Inspection report format'),
      };
    });
  }

  async updateTemplateCategory(
    name: string,
    type: 'IR' | 'FR' | 'TS',
    skipDbSync = false,
    overrideDisplayName?: string
  ): Promise<void> {
    const metaPath = path.join(TEMPLATES_DIR, 'templates.json');
    let meta: any[] = [];
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {}
    }
    const idx = meta.findIndex(m => m.name === name);
    if (idx !== -1) {
      meta[idx].type = type;
      if (overrideDisplayName) meta[idx].displayName = overrideDisplayName;
    } else {
      meta.push({
        name,
        type,
        displayName: overrideDisplayName || name.replace(/\.docx?$/i, '') + ` (${type})`,
        description: `${type === 'FR' ? 'Final' : type === 'TS' ? 'Timesheet' : 'Inspection'} report format`,
      });
    }
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    if (!skipDbSync && (await this.ensureCustomTemplateTable()) && typeof (prisma as any)?.$executeRawUnsafe === 'function') {
      try {
        await prisma.$executeRawUnsafe(
          `UPDATE custom_template_blobs SET type = $1, updated_at = NOW() WHERE name = $2`,
          type,
          name
        );
      } catch {}
    }
  }

  async uploadTemplate(filePath: string, name: string, type: 'IR' | 'FR' | 'TS' = 'IR'): Promise<string> {
    const dest = path.join(TEMPLATES_DIR, name);
    fs.copyFileSync(filePath, dest);
    await this.updateTemplateCategory(name, type, true);
    await this.saveTemplateBlobToDb(name, dest, type);
    return dest;
  }

  async deleteTemplate(name: string): Promise<void> {
    const filePath = path.join(TEMPLATES_DIR, name);
    if (fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch {}
    }
    const metaPath = path.join(TEMPLATES_DIR, 'templates.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const filtered = Array.isArray(meta) ? meta.filter((m: any) => m.name !== name) : [];
        fs.writeFileSync(metaPath, JSON.stringify(filtered, null, 2));
      } catch {}
    }
    if ((await this.ensureCustomTemplateTable()) && typeof (prisma as any)?.$executeRawUnsafe === 'function') {
      try {
        await prisma.$executeRawUnsafe(`DELETE FROM custom_template_blobs WHERE name = $1`, name);
      } catch {}
    }
  }

  async renameTemplate(name: string, newDisplayName: string, newFileName?: string): Promise<{ name: string; displayName: string }> {
    const metaPath = path.join(TEMPLATES_DIR, 'templates.json');
    let meta: any[] = [];
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {}
    }

    let finalName = name;
    if (newFileName && newFileName.trim() && newFileName.trim() !== name) {
      let sanitized = newFileName.trim();
      if (!sanitized.endsWith('.docx') && !sanitized.endsWith('.doc')) {
        sanitized += '.docx';
      }
      const oldPath = path.join(TEMPLATES_DIR, name);
      const newPath = path.join(TEMPLATES_DIR, sanitized);
      if (fs.existsSync(oldPath)) {
        try {
          fs.renameSync(oldPath, newPath);
          finalName = sanitized;
        } catch (renameErr) {
          console.warn('Could not rename template file on disk:', renameErr);
        }
      }
    }

    const idx = meta.findIndex(m => m.name === name || m.name === finalName);
    const detectedType: 'IR' | 'FR' | 'TS' =
      (idx !== -1 && (meta[idx].type === 'FR' || meta[idx].type === 'TS' ? meta[idx].type : 'IR')) ||
      (/\b(fr|fir)\b|flash/i.test(finalName) ? 'FR' : 'IR');

    if (idx !== -1) {
      meta[idx].name = finalName;
      meta[idx].displayName = newDisplayName.trim();
    } else {
      meta.push({
        name: finalName,
        displayName: newDisplayName.trim(),
        type: detectedType,
      });
    }

    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    // Also sync to DB ReportTemplate & custom_template_blobs
    try {
      await prisma.reportTemplate.upsert({
        where: { name: finalName },
        update: { displayName: newDisplayName.trim() },
        create: {
          name: finalName,
          displayName: newDisplayName.trim(),
          type: detectedType,
        },
      });
    } catch {}

    const finalDiskPath = path.join(TEMPLATES_DIR, finalName);
    if (fs.existsSync(finalDiskPath)) {
      if ((await this.ensureCustomTemplateTable()) && typeof (prisma as any)?.$executeRawUnsafe === 'function') {
        try {
          if (finalName !== name) {
            await prisma.$executeRawUnsafe(`DELETE FROM custom_template_blobs WHERE name = $1`, name);
          }
          await this.saveTemplateBlobToDb(finalName, finalDiskPath, detectedType, newDisplayName.trim());
        } catch {}
      }
    }

    return { name: finalName, displayName: newDisplayName.trim() };
  }

  async generateReport(inspectionId: string, templateName?: string, options?: ReportOptions): Promise<string> {
    // 1. Load inspection with ALL related data
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        project: true,
        inspector: true,
        items: true,
        activities: true,
        results: { include: { item: true, activity: true } },
        attendees: true,
        photos: {
          orderBy: { sortOrder: 'asc' },
          select: {
            id: true,
            inspectionId: true,
            itemId: true,
            activityId: true,
            resultId: true,
            storageKey: true,
            thumbnailKey: true,
            originalFilename: true,
            category: true,
            caption: true,
            sortOrder: true,
            uploadedAt: true,
          },
        },
        observations: true,
        instruments: true,
        rfiDocument: { include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } } },
        itpDocument: { include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } } },
        offerDocument: { include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } } },
        documents: {
          include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
          orderBy: { uploadedAt: 'desc' },
        },
      },
    });

    if (!inspection) throw new Error('Inspection not found');

    // Support both generateReport(id, templateName, options) and generateReport(id, options)
    let effectiveTplName = typeof templateName === 'string' ? templateName : '';
    let effectiveOptions = options;
    if (typeof templateName === 'object' && templateName !== null) {
      effectiveOptions = templateName as any;
      effectiveTplName = (effectiveOptions as any)?.templateName || '';
    }
    options = effectiveOptions;

    const generationStartTime = Date.now();

    // 2. Load DOCX template using robust diagnostics
    const tplName = effectiveTplName || options?.templateName || (inspection as any).selectedTemplate || 'master-template.docx';
    const fallbackTemplate = this.selectFallbackTemplateName(tplName, inspection);

    const resolution = await this.resolveTemplateWithDiagnostics(tplName, inspection);
    this.lastResolution = resolution;
    let tplPath = resolution.resolvedPath;
    const docXmlPath = 'word/document.xml';
    let zip: JSZip;

    try {
      const tplBuffer = fs.readFileSync(tplPath);
      zip = await JSZip.loadAsync(tplBuffer);
      if (!zip.file(docXmlPath)) {
        throw new Error(`Template file "${path.basename(tplPath)}" is not a valid OpenXML document (missing ${docXmlPath})`);
      }
    } catch (zipErr: any) {
      // On-the-fly .doc -> .docx auto-conversion if a legacy binary .doc was stored as template
      let recovered = false;
      const failedTplName = path.basename(tplPath);
      if (tplPath.toLowerCase().endsWith('.doc') && fs.existsSync(tplPath)) {
        const convertedPath = await this.convertDocToDocx(
          tplPath,
          path.dirname(tplPath) === TEMPLATES_DIR
            ? tplPath.replace(/\.doc$/i, '.docx')
            : path.join(TEMPLATES_DIR, `${path.basename(tplPath, path.extname(tplPath))}.docx`)
        );
        if (convertedPath && fs.existsSync(convertedPath)) {
          try {
            const convZip = await JSZip.loadAsync(fs.readFileSync(convertedPath));
            if (convZip.file(docXmlPath)) {
              zip = convZip;
              tplPath = convertedPath;
              resolution.resolvedPath = convertedPath;
              resolution.resolvedName = path.basename(convertedPath);
              resolution.resolutionMethod = 'DOC_TO_DOCX_COUNTERPART';
              resolution.fallbackUsed = false;
              resolution.fallbackReason = undefined;
              this.lastResolution = resolution;
              recovered = true;
            }
          } catch {}
        }
      }

      if (!recovered) {
        console.warn(`[ReportService] Failed to load template from "${tplPath}": ${zipErr?.message || zipErr}. Falling back to ${fallbackTemplate}`);
        tplPath = path.join(TEMPLATES_DIR, fallbackTemplate);
        const fallbackBuffer = fs.readFileSync(tplPath);
        zip = await JSZip.loadAsync(fallbackBuffer);
        resolution.resolvedPath = tplPath;
        resolution.resolvedName = fallbackTemplate;
        resolution.resolutionMethod = 'FALLBACK';
        resolution.fallbackUsed = true;
        resolution.fallbackReason = `Template file "${failedTplName}" could not be opened as OpenXML Word (.docx) document: ${zipErr?.message || zipErr}. Safely fell back to "${fallbackTemplate}".`;
        this.lastResolution = resolution;
      }
    }

    // 3. Parse Document AI extractions early (latest extraction per document + project-level fallback)
    const parseDocExt = (doc: any): any => {
      const rawExt = doc?.extractions?.[0]?.extractedData;
      if (!rawExt) return {};
      try {
        return typeof rawExt === 'string' ? JSON.parse(rawExt) : rawExt;
      } catch {
        return {};
      }
    };

    let rfiExtracted: any = parseDocExt(inspection.rfiDocument);
    let itpExtracted: any = parseDocExt(inspection.itpDocument);
    let offerExtracted: any = parseDocExt((inspection as any).offerDocument);
    const inspectionDocs: any[] = Array.isArray((inspection as any).documents) ? [...(inspection as any).documents] : [];

    // Fallback to project-level documents if inspection links are missing or lack items/clauses
    const needsProjRfi = Object.keys(rfiExtracted).length === 0;
    const needsProjItp = Object.keys(itpExtracted).length === 0 || (!itpExtracted.clauses?.length && !itpExtracted.activities?.length);
    const needsProjOffer = Object.keys(offerExtracted).length === 0 || (!offerExtracted.newItems?.length && !offerExtracted.items?.length);
    if (needsProjRfi || needsProjItp || needsProjOffer || inspectionDocs.length === 0) {
      const projectDocs = await prisma.document.findMany({
        where: { projectId: inspection.projectId },
        include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
        orderBy: { uploadedAt: 'desc' },
      });

      if (needsProjRfi) {
        const rfiCandidates = projectDocs.filter(d => d.documentType === 'RFI');
        const notifLower = String((inspection as any).notificationNo || inspection.reportNumber || '').toLowerCase();
        const bestRfi = (notifLower && rfiCandidates.find(d =>
          (d.originalFilename || '').toLowerCase().includes(notifLower) ||
          JSON.stringify(parseDocExt(d)).toLowerCase().includes(notifLower)
        )) || rfiCandidates.find(d => d.inspectionId === inspectionId) || rfiCandidates[0];
        if (bestRfi) {
          rfiExtracted = parseDocExt(bestRfi);
          if (!(inspection as any).rfiDocument) (inspection as any).rfiDocument = bestRfi;
        }
      }

      if (needsProjItp) {
        const itpCandidates = projectDocs.filter(d => d.documentType === 'ITP');
        const targetRef = String(inspection.itpNumber || rfiExtracted.itpReference || (inspection.project as any)?.itpNumber || '')
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '');
        const bestItp = (targetRef && itpCandidates.find(d => {
          const ext = parseDocExt(d);
          const hay = `${ext.itpNumber || ''} ${d.originalFilename || ''} ${d.title || ''}`.toLowerCase().replace(/[^a-z0-9]/g, '');
          return hay.includes(targetRef) || (ext.itpNumber && targetRef.includes(String(ext.itpNumber).toLowerCase().replace(/[^a-z0-9]/g, '')));
        })) || itpCandidates.find(d => d.inspectionId === inspectionId) || itpCandidates[0];
        if (bestItp) {
          itpExtracted = parseDocExt(bestItp);
          if (!(inspection as any).itpDocument) (inspection as any).itpDocument = bestItp;
        }
      }

      if (needsProjOffer) {
        const offerCandidates = projectDocs.filter(d => d.documentType === 'OFFER_LIST' || d.documentType === 'OFFER_LETTER');
        const bestOffer = offerCandidates.find(d => d.inspectionId === inspectionId) || offerCandidates[0];
        if (bestOffer) {
          offerExtracted = parseDocExt(bestOffer);
        }
      }

      if (inspectionDocs.length === 0) {
        const extraProjectDocs = projectDocs.filter(d =>
          d.documentType !== 'INSPECTION_REPORT' &&
          (d.inspectionId === inspectionId || !d.inspectionId)
        );
        inspectionDocs.push(...extraProjectDocs);
        (inspection as any).documents = inspectionDocs;
      }
    }

    // Collect supporting document extractions (test reports, MTCs, calibration certs, datasheets, GADs, offer docs)
    const supportingExtractions: Array<{ doc: any; data: any }> = inspectionDocs.map(d => ({
      doc: d,
      data: parseDocExt(d),
    }));
    if (!rfiExtracted.subVendor) {
      const suppSubVendor = supportingExtractions.find(s => s.data?.subVendor)?.data?.subVendor;
      if (suppSubVendor) rfiExtracted.subVendor = suppSubVendor;
    }
    const supportingFindings = supportingExtractions.flatMap(s => Array.isArray(s.data?.findings) ? s.data.findings : []).filter(Boolean);
    if (supportingFindings.length > 0 && !(inspection as any).supportingFindings) {
      (inspection as any).supportingFindings = supportingFindings;
    }

    // Merge fallback items from Offer List -> RFI -> Supporting Docs when inspection.items is blank or placeholder-only
    const normalizeRawItem = (raw: any, idx: number) => ({
      id: raw.id || `fallback-item-${idx + 1}`,
      poItemNo: String(raw.poItemNo || raw.itemNo || raw.itemNumber || `'${idx + 1}`),
      tagNumber: String(raw.tagNumber || raw.materialCode || raw.itemTag || raw.itemName || `Item-${idx + 1}`),
      serialNumber: String(raw.serialNumber || ''),
      jobNo: String(raw.jobNo || raw.heatNumber || ''),
      itemName: String(raw.itemName || raw.description || raw.itemDescription || raw.tagNumber || ''),
      description: String(raw.description || raw.itemDescription || raw.itemName || ''),
      sizeInch: String(raw.sizeInch || ''),
      rating: String(raw.rating || ''),
      bodyMaterial: String(raw.bodyMaterial || raw.materialGrade || ''),
      materialGrade: String(raw.materialGrade || raw.bodyMaterial || ''),
      heatNumber: String(raw.heatNumber || ''),
      orderedQty: Number(raw.orderedQty || raw.quantity || raw.presentedQty || 1) || 1,
      presentedQty: Number(raw.presentedQty || raw.quantity || raw.orderedQty || 1) || 1,
      acceptedThisVisit: Number(raw.acceptedThisVisit || raw.presentedQty || raw.quantity || 1) || 1,
      acceptedToDate: Number(raw.acceptedToDate || raw.presentedQty || raw.quantity || 1) || 1,
      itpStep: String(raw.itpStep || ''),
      isPlaceholder: Boolean(raw.isPlaceholder),
    });

    const rawOfferItems = [
      ...(Array.isArray(offerExtracted.newItems) ? offerExtracted.newItems : []),
      ...(Array.isArray(offerExtracted.items) ? offerExtracted.items : []),
    ].filter((i: any) => !i.isPlaceholder);

    const rawSupportingItems: any[] = [];
    for (const s of supportingExtractions) {
      const sItems = s.data?.newItems?.length ? s.data.newItems : s.data?.items;
      if (Array.isArray(sItems)) {
        rawSupportingItems.push(...sItems.filter((i: any) => !i.isPlaceholder));
      } else if (Array.isArray(s.data?.tagNumbers)) {
        for (const t of s.data.tagNumbers) {
          if (t && typeof t === 'string') {
            rawSupportingItems.push({ tagNumber: t, itemName: s.data?.materialDescription || s.doc?.title || t, presentedQty: 1 });
          }
        }
      }
    }

    const rawRfiItems = (Array.isArray(rfiExtracted.items) ? rfiExtracted.items : []).filter((i: any) => !i.isPlaceholder);
    const bestFallbackItems = (
      rawOfferItems.length > 0 ? rawOfferItems
      : rawSupportingItems.length > 0 ? rawSupportingItems
      : rawRfiItems
    ).map((it: any, idx: number) => normalizeRawItem(it, idx));

    const existingItems = Array.isArray(inspection.items) ? inspection.items : [];
    const hasOnlyPlaceholderItems = existingItems.length === 0 || existingItems.every((i: any) =>
      i.isPlaceholder || /ball\s*&\s*seat.*for\s*all|annexure\s*will\s*be\s*shared/i.test(`${i.tagNumber || ''} ${i.itemName || ''} ${i.remarks || ''}`)
    );

    if (hasOnlyPlaceholderItems && bestFallbackItems.length > 0) {
      (inspection as any).items = bestFallbackItems;
    } else if (existingItems.length > 0 && bestFallbackItems.length > 0) {
      (inspection as any).items = existingItems.map((ei: any) => {
        const match = bestFallbackItems.find((fi: any) =>
          (ei.tagNumber && fi.tagNumber && ei.tagNumber.toLowerCase() === fi.tagNumber.toLowerCase()) ||
          (ei.serialNumber && fi.serialNumber && ei.serialNumber.toLowerCase() === fi.serialNumber.toLowerCase())
        );
        if (!match) return ei;
        return {
          ...ei,
          itemName: (!ei.itemName || /pre-inspection\s*meeting/i.test(ei.itemName)) && match.itemName ? match.itemName : ei.itemName,
          sizeInch: ei.sizeInch || match.sizeInch,
          rating: ei.rating || match.rating,
          bodyMaterial: ei.bodyMaterial || match.bodyMaterial,
          serialNumber: ei.serialNumber || match.serialNumber,
          jobNo: ei.jobNo || match.jobNo,
        };
      });
    }

    // Fallback instruments from Calibration Certificates & supporting document extractions if inspection.instruments is empty
    if (!inspection.instruments || inspection.instruments.length === 0) {
      const seenInst = new Set<string>();
      const collectedInsts: any[] = [];
      for (const s of supportingExtractions) {
        const list = Array.isArray(s.data?.instruments) ? s.data.instruments : [];
        for (const item of list) {
          const name = String(item?.instrumentName || item?.name || '').trim();
          const serial = String(item?.serialNumber || item?.serialNo || item?.identificationNo || '').trim();
          const key = `${serial.toLowerCase()}|${name.toLowerCase()}`;
          if ((name || serial) && !seenInst.has(key)) {
            seenInst.add(key);
            const rawCert = String(item?.certificateNo || '').trim();
            const cleanCert = /^n\/?a$/i.test(rawCert) ? '' : rawCert;
            collectedInsts.push({
              id: `fallback-inst-${collectedInsts.length + 1}`,
              instrumentName: name || 'Calibrated Instrument',
              description: item?.description || (cleanCert ? `Cert No: ${cleanCert}` : ''),
              serialNumber: serial || cleanCert || '',
              certificateNo: cleanCert,
              expiryDate: item?.expiryDate || item?.calibrationDue || '',
              calibrationDue: item?.expiryDate || item?.calibrationDue || 'Valid',
            });
          }
        }
        if ((s.doc?.documentType === 'CALIBRATION_CERTIFICATE' || s.data?.certificateNumber || s.data?.instrumentName) && (s.data?.instrumentName || s.data?.certificateNumber)) {
          const name = String(s.data.instrumentName || s.doc?.originalFilename || 'Calibrated Instrument').trim();
          const serial = String(s.data.serialNumber || s.data.certificateNumber || '').trim();
          const key = `${serial.toLowerCase()}|${name.toLowerCase()}`;
          if (!seenInst.has(key)) {
            seenInst.add(key);
            const rawCert = String(s.data.certificateNumber || '').trim();
            const cleanCert = /^n\/?a$/i.test(rawCert) ? '' : rawCert;
            collectedInsts.push({
              id: `fallback-inst-${collectedInsts.length + 1}`,
              instrumentName: name,
              description: cleanCert ? `Cert No: ${cleanCert}` : (s.doc?.title || ''),
              serialNumber: serial,
              certificateNo: cleanCert,
              expiryDate: s.data.expiryDate || '',
              calibrationDue: s.data.expiryDate || 'Valid',
            });
          }
        }
      }
      if (collectedInsts.length > 0) {
        (inspection as any).instruments = collectedInsts;
      }
    }

    // Merge standards & drawings from ITP & supporting docs when missing on inspection
    const itpClausesList: any[] = Array.isArray(itpExtracted.clauses) && itpExtracted.clauses.length > 0
      ? itpExtracted.clauses
      : (Array.isArray(itpExtracted.activities) ? itpExtracted.activities : []);

    const supportingStandards = supportingExtractions.flatMap(s => Array.isArray(s.data?.standards) ? s.data.standards : []);
    const combinedStandards = [
      ...(Array.isArray(itpExtracted.standards) ? itpExtracted.standards : []),
      ...supportingStandards,
    ];
    if (!(inspection as any).applicableStandards && combinedStandards.length > 0) {
      const cleanedStds = combinedStandards.filter((s: any) => {
        const lbl = String(typeof s === 'string' ? s : (s?.docNo || s?.code || '')).trim();
        return lbl && !/^ASME\s+(?:Authorized|AI)$/i.test(lbl);
      });
      if (cleanedStds.length > 0) {
        (inspection as any).applicableStandards = JSON.stringify(cleanedStds);
      }
    }
    if (!(inspection as any).applicableDrawings && Array.isArray(itpExtracted.drawings) && itpExtracted.drawings.length > 0) {
      (inspection as any).applicableDrawings = JSON.stringify(itpExtracted.drawings);
    }

    // Active inspection date: prefer explicit inspectionDates from Inspection/RFI over startDate fallback
    const rawDates = (inspection as any).inspectionDates || rfiExtracted.inspectionDates || rfiExtracted.inspectionDate;
    const rawFallbackDate = inspection.startDate || (inspection as any).inspectionDate || Date.now();
    const parsedDate = options?.reportDate ? new Date(options.reportDate) : new Date(rawFallbackDate);
    const activeDate = !isNaN(parsedDate.getTime()) ? parsedDate : new Date();
    const dateFormatted = `${String(activeDate.getDate()).padStart(2, '0')}/${String(activeDate.getMonth() + 1).padStart(2, '0')}/${activeDate.getFullYear()}`;
    const dateStr = rawDates ? String(rawDates).trim() : dateFormatted;
    const dateLong = rawDates ? String(rawDates).trim() : activeDate.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

    // 4. Parse and modify document.xml
    const docXmlEntry = zip.file(docXmlPath);
    if (!docXmlEntry) {
      throw new Error(`Failed to load ${docXmlPath} from template "${tplPath}"`);
    }
    let docXml = stripInvalidXmlChars(await docXmlEntry.async('string'));
    if (XMLValidator.validate(docXml) !== true && resolution.resolvedName !== fallbackTemplate) {
      const brokenName = resolution.resolvedName;
      console.warn(`[ReportService] Template "${brokenName}" has invalid base XML. Falling back to "${fallbackTemplate}".`);
      const fbPath = path.join(TEMPLATES_DIR, fallbackTemplate);
      zip = await JSZip.loadAsync(fs.readFileSync(fbPath));
      const fbEntry = zip.file(docXmlPath);
      if (fbEntry) {
        docXml = stripInvalidXmlChars(await fbEntry.async('string'));
        resolution.resolvedPath = fbPath;
        resolution.resolvedName = fallbackTemplate;
        resolution.resolutionMethod = 'FALLBACK';
        resolution.fallbackUsed = true;
        resolution.fallbackReason = `Template file "${brokenName}" contained malformed base XML. Safely fell back to "${fallbackTemplate}".`;
        this.lastResolution = resolution;
      }
    }

    const project = inspection.project!;

    // Fallback activities from RFI -> ITP when inspection.activities is empty, and enrich from ITP clauses
    if (!inspection.activities || inspection.activities.length === 0) {
      const rfiActs = Array.isArray(rfiExtracted.activities) ? rfiExtracted.activities : [];
      if (rfiActs.length > 0) {
        (inspection as any).activities = rfiActs.map((a: any, idx: number) => ({
          id: `fallback-act-${idx + 1}`,
          clauseNumber: String(a.clauseNumber || a.clause || `Scope-${idx + 1}`),
          activityName: String(a.activityName || a.activityDescription || `Clause ${a.clauseNumber || idx + 1}`),
          acceptanceCriteria: a.acceptanceCriteria || 'Conform to approved ITP & project specifications',
          interventionTPIA: a.interventionTPIA || 'W',
          status: 'ACCEPTABLE',
          isMandatoryInRFI: true,
        }));
      } else if (itpClausesList.length > 0) {
        (inspection as any).activities = itpClausesList.map((c: any, idx: number) => ({
          id: `fallback-itp-act-${idx + 1}`,
          clauseNumber: String(c.clauseNumber || c.clause || `${idx + 1}`),
          activityName: String(c.activityName || c.activityDescription || `Clause ${c.clauseNumber || idx + 1}`),
          acceptanceCriteria: c.acceptanceCriteria || c.referenceDocument || 'Conform to approved ITP & project specifications',
          interventionTPIA: c.interventionTPIA || 'W',
          status: 'ACCEPTABLE',
          isMandatoryInRFI: false,
        }));
      }
    }

    // Enrich activities with matched ITP clause names & acceptance criteria and supporting test evidence
    if (itpClausesList.length > 0 && Array.isArray(inspection.activities)) {
      const normC = (s: any) => String(s || '').replace(/©/g, '(c)').replace(',', '.').replace(/\s+/g, '').trim();
      for (const act of inspection.activities) {
        const cNum = normC(act.clauseNumber);
        const cBase = cNum.replace(/\([^)]*\)/g, '');
        const match = itpClausesList.find((c: any) => normC(c.clauseNumber || c.clause) === cNum) ||
          (cBase ? itpClausesList.find((c: any) => normC(c.clauseNumber || c.clause).replace(/\([^)]*\)/g, '') === cBase) : undefined);
        if (match) {
          const itpDesc = String(match.activityDescription || match.activityName || '').trim();
          if ((/^clause\s+/i.test(act.activityName || '') || !act.activityName) && itpDesc) {
            act.activityName = itpDesc;
          }
          if ((!act.acceptanceCriteria || act.acceptanceCriteria.startsWith('Conform to approved ITP')) && (match.acceptanceCriteria || match.referenceDocument)) {
            act.acceptanceCriteria = match.acceptanceCriteria || match.referenceDocument;
          }
          if (!act.interventionTPIA && match.interventionTPIA) {
            act.interventionTPIA = match.interventionTPIA;
          }
        }
      }
    }

    let attendedActivities = (inspection.activities || []).filter((act: any) => {
      const result = inspection.results?.find((r: any) => r.activityId === act.id);
      const st = (act.status || '').toUpperCase();
      return st === 'ACCEPTABLE' || st === 'ACCEPTED' || st === 'SATISFACTORY' ||
             st === 'PASSED' || st === 'COMPLETED' || st === 'NOT_ACCEPTABLE' ||
             st === 'ON_HOLD' || (result && result.status !== 'PENDING');
    });
    if (attendedActivities.length === 0 && (inspection.activities || []).length > 0) {
      attendedActivities = inspection.activities || [];
    }

    const isOcaFlashReport =
      docXml.includes('Inspection Notification No:') &&
      docXml.includes('Delivery Impact:') &&
      docXml.includes('FORMCHECKBOX');

    if (isOcaFlashReport) {
      docXml = await this.populateOcaFlashReport(
        zip,
        docXml,
        inspection,
        project,
        rfiExtracted,
        itpExtracted,
        attendedActivities,
        dateStr,
        dateFormatted
      );

      docXml = stripInvalidXmlChars(docXml);
      const xmlValidation = XMLValidator.validate(docXml);
      if (xmlValidation !== true) {
        console.error('XML Validation Error in OCA Flash Report:', xmlValidation.err);
        throw new Error(`Generated document XML is invalid: ${xmlValidation.err.msg} at line ${xmlValidation.err.line}, col ${xmlValidation.err.col}`);
      }
      zip.file(docXmlPath, docXml);
    } else {
    // === 1. METADATA REPLACEMENTS ===
    // Strip template sample text and replace strictly with actual project/inspection metadata
    const replacements: [RegExp | string, string][] = [
      [/ADNOC Onshore/g, escapeXml(project.customerName || '')],
      [/P\.O\. Box 270, Abu Dhabi, UAE/g, escapeXml(project.customerAddress || '')],
      [/KSB MIL CONTROLS LIMITED/gi, escapeXml(project.supplierName || '')],
      [/Mr\.\s*Alex\s*Davis\s*\(KSB\s*MIL\s*Contract\s*Management\)/gi, escapeXml((project as any).contactPerson || rfiExtracted.contactPerson || project.supplierName || '')],
      [/P30339B-RFI-INST-008-ARC-INT-KSB-010\s*9/g, escapeXml(inspection.reportNumber || '')],
      [/15\s*\/\s*0\s*9\s*\/\s*2026/g, dateStr],
      [/04108-PM-INST-008/g, escapeXml(project.poNumber || '')],
      [/EPC for SE AiP5 Project \(On plot\) - ASAB\/SAHIL \(Package 1\)/g, escapeXml(project.projectName || '')],
      [/Meladoor\s*,\s*Annamanada\s*-\s*680741,\s*Kerala,\s*India\./g, escapeXml(inspection.location || project.supplierAddress || '')],
      [/Report No:\s*001/g, `Report No: ${escapeXml(inspection.reportNumber || '')}`],
      [/15 Sept 2026/g, dateLong],
      [/15\s*\/0\s*9\s*\/2026/g, dateStr],
      [/<w:t>po<\/w:t>/g, `<w:t>${escapeXml(project.poNumber || '')}</w:t>`],
    ];

    for (const [pattern, replacement] of replacements) {
      docXml = docXml.replace(pattern, replacement);
    }

    // === 2. DYNAMIC ITP & MATERIAL EXTRACTION ===

    const pickNonGenericItp = (...vals: any[]): string => {
      for (const v of vals) {
        const s = String(v || '').trim();
        if (s && !/^(ITP|NA|N\/A|As\s*per\s*ITP|Inspection\s*&\s*Test\s*Plan)$/i.test(s)) return s;
      }
      return '';
    };
    const itpNo = pickNonGenericItp(
      inspection.itpNumber,
      itpExtracted.itpNumber,
      rfiExtracted.itpReference,
      (project as any).itpNumber,
      (inspection as any).itpDocument?.title
    ) || String(inspection.itpNumber || '').trim();
    if (itpNo && /^(ITP|NA)$/i.test(String(inspection.itpNumber || '').trim())) {
      (inspection as any).itpNumber = itpNo;
    }
    const itpRevRaw = String(inspection.itpRevision || itpExtracted.itpRevision || itpExtracted.revision || rfiExtracted.itpRevision || (project as any).itpRevision || '').trim();
    const itpRev = itpRevRaw.replace(/^Rev\.?\s*/i, '').trim();
    let itpFullRef = itpNo;
    if (itpNo && itpRev && !new RegExp(`Rev\\.?\\s*${itpRev.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(itpNo) && !itpNo.includes(itpRev)) {
      itpFullRef = `${itpNo} Rev ${itpRev}`;
    }

    const itemsSummaryFallback = (inspection.items || [])
      .map((i: any) => i.itemName || i.description || i.tagNumber)
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
    let materialSummary = inspection.materialDescription || rfiExtracted.materialDescription || itpExtracted.materialDescription || itemsSummaryFallback || '';
    if (/Certification 3\.2/i.test(materialSummary)) {
      materialSummary = itemsSummaryFallback || '';
    }
    const effectiveProjectName = project.projectName || rfiExtracted.projectName || itpExtracted.projectName || '';

    const inspInputClient = String((inspection as any).clientName || (inspection as any).customerName || '').trim();
    const baseClient = String(project.customerName || '').replace(/^Not\s*specified$/i, '').trim();
    const rfiClient = String(rfiExtracted.clientName || rfiExtracted.customerName || '').trim();
    const itpClient = String(itpExtracted.clientName || itpExtracted.customerName || '').trim();
    const resolveClient = (): string => {
      if (inspInputClient) return inspInputClient;
      if (rfiClient) {
        if (baseClient && baseClient.toLowerCase().startsWith(rfiClient.toLowerCase()) && baseClient.length > rfiClient.length) {
          return baseClient; // User input refined the doc client (e.g. "ADNOC GAS" vs "ADNOC")
        }
        return rfiClient; // Pull per-call Client directly from Notification when present
      }
      return baseClient || itpClient || '';
    };
    const effectiveClient = resolveClient();
    if (effectiveClient && effectiveClient !== project.customerName) {
      (project as any).customerName = effectiveClient;
    }

    const rfiFileNotif = String((inspection as any).rfiDocument?.originalFilename || '')
      .replace(/\.[^.]+$/, '')
      .replace(/^(?:NOI|RFI|Notification)\s*[-_:.\s]+/i, '')
      .trim();
    if (!(inspection as any).notificationNo) {
      const autoNotif = (inspection as any).noiNumber ||
        (inspection as any).rfiReference ||
        (inspection as any).rfiNumber ||
        rfiExtracted.notificationNo ||
        rfiExtracted.rfiNumber ||
        (rfiFileNotif.length >= 6 ? rfiFileNotif : '') ||
        (/P5[-.]?DBN|RFI|NOI/i.test(inspection.reportNumber || '') ? String(inspection.reportNumber).replace(/^IR[-.\s]+/i, '').trim() : '');
      if (autoNotif) (inspection as any).notificationNo = autoNotif;
    }

    const isFlashReport = (tplName || '').toLowerCase().includes('flash') ||
      docXml.includes('Items Inspected / Activities / Results') ||
      docXml.includes('Flash Report No');

    const isWoodTemplate = (tplName || '').toLowerCase().includes('p5') ||
      (tplName || '').toLowerCase().includes('wood') ||
      docXml.includes('P5-DBN') ||
      docXml.includes('RESULTS OF TESTS AND INSPECTION') ||
      docXml.includes('13- PHOTOS') ||
      docXml.includes('13. PHOTOS');

    const reportNoHdrIdx = this.findHeaderIndex(docXml, ['REPORT NO.', 'ASK REPORT']);
    const reportNoTblStart = reportNoHdrIdx !== -1 ? this.findPrecedingTableStart(docXml, reportNoHdrIdx) : -1;
    const reportNoTblEnd = reportNoTblStart !== -1 ? this.findMatchingTableEnd(docXml, reportNoTblStart) : -1;
    const reportNoDirectRows = (reportNoTblStart !== -1 && reportNoTblEnd !== -1)
      ? this.extractDirectChildRows(docXml.substring(reportNoTblStart, reportNoTblEnd))
      : [];

    const isUnifiedIrFormat =
      docXml.includes('ASK REPORT') ||
      docXml.includes('ASK CONTRACT') ||
      (isWoodTemplate && reportNoDirectRows.length >= 15);

    // === 2.1 PAGE 1 FORM FIELD UPDATES (Non-Wood / KTI & Custom Templates Only — avoids leaking into Wood NCR/Vendor rows) ===
    const offeredItems = (inspection.items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
    const listToRender = offeredItems.length > 0 ? offeredItems : (inspection.items || []);
    const supplierJobs = listToRender.map((i: any) => i.jobNo).filter(Boolean).join(', ');
    const effectiveLocation = inspection.location || project.supplierAddress || rfiExtracted.inspectionLocation || '';

    if (!isWoodTemplate) {
      // PO Number
      docXml = this.setCellValueAfterLabel(docXml, 'P.O. No:', project.poNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'PO No:', project.poNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'P.O. No.:', project.poNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'PO No.:', project.poNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'Purchase Order No:', project.poNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'Purchase Order No.:', project.poNumber || '');

      // Requisition & Report No
      docXml = this.setCellValueAfterLabel(docXml, 'Requisition No:', inspection.reportNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'Requisition No.:', inspection.reportNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'Report No:', inspection.reportNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'Report No.:', inspection.reportNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'Inspection Report No:', inspection.reportNumber || '');
      docXml = this.setCellValueAfterLabel(docXml, 'Inspection Report No.:', inspection.reportNumber || '');

      // Dates
      docXml = this.setCellValueAfterLabel(docXml, 'Date of Order:', rfiExtracted.orderDate || dateLong);
      docXml = this.setCellValueAfterLabel(docXml, 'Date(s) of Visit(s):', dateStr);
      docXml = this.setCellValueAfterLabel(docXml, 'Date of Visit:', dateStr);
      docXml = this.setCellValueAfterLabel(docXml, 'Inspection Date:', dateStr);
      docXml = this.setCellValueAfterLabel(docXml, 'Date of Previous Visit:', inspection.previousVisitDate ? new Date(inspection.previousVisitDate).toLocaleDateString('en-GB') : 'NA');
      docXml = this.setCellValueAfterLabel(docXml, 'Date of Next Scheduled Visit:', inspection.nextVisitDate ? new Date(inspection.nextVisitDate).toLocaleDateString('en-GB') : 'NA');

      // Supplier Job No & Project Name
      docXml = this.setCellValueAfterLabel(docXml, 'Supplier Job No:', supplierJobs);
      docXml = this.setCellValueAfterLabel(docXml, 'Job No:', supplierJobs);
      docXml = this.setCellValueAfterLabel(docXml, 'Project Name:', effectiveProjectName);
      docXml = this.setCellValueAfterLabel(docXml, 'Project:', effectiveProjectName);

      // Supplier & Location
      const supplierFull = [project.supplierName, project.supplierAddress].filter(Boolean).join('\n') || project.supplierName || rfiExtracted.supplierName || '';
      docXml = this.setCellValueAfterLabel(docXml, 'Supplier:', supplierFull);
      docXml = this.setCellValueAfterLabel(docXml, 'Vendor:', supplierFull);
      docXml = this.setCellValueAfterLabel(docXml, 'Manufacturer:', supplierFull);
      docXml = this.setCellValueAfterLabel(docXml, 'Location:', effectiveLocation);
      docXml = this.setCellValueAfterLabel(docXml, 'Place of Inspection:', effectiveLocation);

      // Customer
      if (project.customerName) {
        docXml = this.setCellValueAfterLabel(docXml, 'Customer:', project.customerName);
        docXml = this.setCellValueAfterLabel(docXml, 'Client:', project.customerName);
        docXml = this.setCellValueAfterLabel(docXml, 'Customer Name:', project.customerName);
        docXml = this.setCellValueAfterLabel(docXml, 'Client Name:', project.customerName);
      }
      if (project.customerAddress) {
        docXml = this.setCellValueAfterLabel(docXml, 'Address:', project.customerAddress);
      }
    }

    // Filter attended activities (or fall back to all inspection activities if none are graded yet)

    // Resolve effective header values with fallback hierarchy (Inspection model -> Project model -> AI Extracted -> defaults)
    const effectiveNotificationNo = (inspection as any).notificationNo ||
      (inspection as any).noiNumber ||
      rfiExtracted.notificationNo ||
      rfiExtracted.rfiNumber ||
      (inspection.reportNumber && inspection.reportNumber !== '001' ? inspection.reportNumber : '') ||
      '';

    const effectiveReportNo = (inspection.reportNumber && inspection.reportNumber !== '001')
      ? inspection.reportNumber
      : (effectiveNotificationNo || '001');

    const effectiveInspectionDate = dateStr;

    const effectiveClientName = project.customerName ||
      rfiExtracted.clientName ||
      rfiExtracted.customerName ||
      itpExtracted.clientName ||
      itpExtracted.customerName ||
      '';

    const effectiveContractor = project.epcContractor ||
      rfiExtracted.contractorName ||
      itpExtracted.contractorName ||
      '';

    const effectiveVendor = project.supplierName ||
      rfiExtracted.vendorName ||
      rfiExtracted.supplierName ||
      itpExtracted.supplier ||
      itpExtracted.supplierName ||
      '';

    const effectiveContactPerson = (project as any).contactPerson ||
      rfiExtracted.contactPerson ||
      '';

    const inspectorName = inspection.inspector?.fullName || (inspection as any).inspectorName || rfiExtracted.inspectorName || '';

    // Wood Template Table 1 / Unified Top Header Population
    if (isWoodTemplate) {
      if (isUnifiedIrFormat) {
        docXml = this.populateWoodUnifiedHeader(docXml, inspection, project, dateStr, rfiExtracted, itpExtracted, attendedActivities);
      } else {
        docXml = this.populateWoodTable1(docXml, inspection, project, dateStr, rfiExtracted, itpExtracted, attendedActivities);
      }
    }

    // Flash Report Table 1 & Table 2 Header Fields
    if (isFlashReport) {
      // KTI Flash Report (FIR) Header Fields
      docXml = this.setCellValueInNextCell(docXml, ['FIR № ►', 'FIR №', 'FIR No ►', 'FIR No'], effectiveReportNo);
      docXml = this.setCellValueInNextCell(docXml, ['FIR Rev. № ►', 'FIR Rev. №', 'FIR Rev No', 'FIR Rev. No'], (inspection as any).revisionNumber || rfiExtracted.poRevision || '0');
      docXml = this.setCellValueInNextCell(docXml, ['VISIT DATE/PERIOD ►', 'VISIT DATE/PERIOD'], effectiveInspectionDate);
      docXml = this.setCellValueInNextCell(docXml, ['RFI (NOI) № ►', 'RFI (NOI) №', 'RFI (NOI) No'], effectiveNotificationNo);
      docXml = this.setCellValueInNextCell(docXml, ['RFI (NOI) Rev. № ►', 'RFI (NOI) Rev. №', 'RFI (NOI) Rev'], (inspection as any).rfiRevision || rfiExtracted.rfiRevision || '');
      docXml = this.setCellValueInNextCell(docXml, ['ITP № ►', 'ITP №', 'ITP No'], itpNo);
      // ITP Activity entry: Must provide ITP SL. No. / Clause No. and activity name
      const actEntries = attendedActivities.map((a: any) => {
        const rawClause = (a.clauseNumber || '').trim();
        const cl = rawClause ? rawClause.replace(/^sl\s*(?:no\.?)?\s*/i, '').replace(/^clause\s*/i, '').replace(/^itp\s*/i, '').trim() : '';
        const cleanName = (a.activityName || '')
          .split('\t')[0]
          .replace(/^P\.O\.\s*item\(s\):?\s*/i, '')
          .replace(/^(?:ITP\s*)?(?:SL\.?\s*NO\.?|Clause)\s*[\d.]+\s*[-–:]\s*/i, '')
          .trim();
        if (cl && cleanName) {
          return `ITP SL. NO. ${cl} - ${cleanName}`;
        } else if (cl) {
          return `ITP SL. NO. ${cl}`;
        } else {
          return cleanName;
        }
      }).filter(Boolean);
      const itpActName = actEntries.join(', ');
      docXml = this.setCellValueInNextCell(docXml, ['ITP ACTIVIY № ►', 'ITP ACTIVITY № ►', 'ITP ACTIVIY №', 'ITP ACTIVITY №'], itpActName);
      docXml = this.setCellValueInNextCell(docXml, ['PROJECT NAME ►'], effectiveProjectName);
      docXml = this.setCellValueInNextCell(docXml, ['PROJECT № ►', 'PROJECT №', 'PROJECT NO'], project.projectNumber || rfiExtracted.projectNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['CLIENT (EPC) NAME ►', 'CLIENT (EPC) NAME'], effectiveContractor || effectiveClientName);
      docXml = this.setCellValueInNextCell(docXml, ['END USER NAME ►', 'END USER NAME'], effectiveClientName);
      docXml = this.setCellValueInNextCell(docXml, ['VENDOR NAME ►', 'VENDOR NAME'], effectiveVendor);
      docXml = this.setCellValueInNextCell(docXml, ['SUBVENDOR NAME ►', 'SUBVENDOR NAME'], (project as any).subvendorName || rfiExtracted.subVendor || '-');
      docXml = this.setCellValueInNextCell(docXml, ['INSPECTION LOCATION ►', 'INSPECTION LOCATION'], effectiveLocation);
      docXml = this.setCellValueInNextCell(docXml, ['COUNTRY ►', 'COUNTRY'], (inspection as any).country || rfiExtracted.country || '');
      docXml = this.setCellValueInNextCell(docXml, ['KTI Inspector Name ►', 'KTI Inspector Name'], inspectorName);
      docXml = this.setCellValueInNextCell(docXml, ['CLIENT VENDOR PO/WO № ►', 'CLIENT VENDOR PO/WO №'], project.poNumber || rfiExtracted.poNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['PO/WO № DATE ►', 'PO/WO № DATE'], rfiExtracted.orderDate || dateStr);

      docXml = this.setCellValueInNextCell(docXml, ['Flash Report No', 'Flash  Report  No'], effectiveReportNo);
      docXml = this.setCellValueInNextCell(docXml, ['Rev #', 'Rev#'], (inspection as any).revisionNumber || rfiExtracted.poRevision || '0');
      docXml = this.setCellValueInNextCell(docXml, ['Date:'], effectiveInspectionDate);
      docXml = this.setCellValueInNextCell(docXml, ['PROJECT NAME'], effectiveProjectName);
      docXml = this.setCellValueInNextCell(docXml, ['CLIENT/ COMPANY', 'CLIENT / COMPANY', 'CLIENT/COMPANY'], effectiveClientName);
      docXml = this.setCellValueInNextCell(docXml, ['CONTRACTOR', 'CONTRACTOR '], effectiveContractor);
      docXml = this.setCellValueInNextCell(docXml, ['Material Description', 'Material  Description'], materialSummary);
      docXml = this.setCellValueInNextCell(docXml, ['Contractor PO No:', 'Contractor PO No'], project.poNumber || rfiExtracted.poNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['Rev.'], (project as any).poRevision || (inspection as any).poRevision || rfiExtracted.poRevision || '0');
      docXml = this.setCellValueInNextCell(docXml, ['Vendor / Supplier', 'Vendor/Supplier', 'VENDOR / SUPPLIER'], effectiveVendor);
      docXml = this.setCellValueInNextCell(docXml, ['Contact Person'], effectiveContactPerson);
      docXml = this.setCellValueInNextCell(docXml, [
        'Inspection Notification No / Rev.',
        'Inspection Notification No / Rev',
        'Inspection Notification No',
        'Inspection Notification No.',
        'Notification No:',
        'Notification No.:',
        'RFI No:',
        'RFI No.:',
        'RFI Number:',
      ], effectiveNotificationNo);
      docXml = this.setCellValueInNextCell(docXml, ['Inspection Date'], effectiveInspectionDate);

      // Check appropriate inspection stage checkbox in Table 2 based on inspectionType
      const stageCheckboxLabel = /final/i.test(inspection.inspectionType || '') ? 'Final'
        : /pre/i.test(inspection.inspectionType || '') ? 'PIM'
        : 'During Mfg.';
      const stageIdx = docXml.indexOf(stageCheckboxLabel);
      if (stageIdx !== -1) {
        const prevCheckBox = docXml.lastIndexOf('<w:checkBox>', stageIdx);
        const nextCheckBoxEnd = docXml.indexOf('</w:checkBox>', prevCheckBox);
        if (prevCheckBox !== -1 && nextCheckBoxEnd !== -1 && nextCheckBoxEnd < stageIdx) {
          const checkedBoxXml = '<w:checkBox><w:sizeAuto/><w:default w:val="1"/><w:checked/></w:checkBox>';
          docXml = docXml.substring(0, prevCheckBox) + checkedBoxXml + docXml.substring(nextCheckBoxEnd + 13);
        }
      }
    } else if (!isWoodTemplate) {
      docXml = this.setCellValueInNextCell(docXml, ['Flash Report No', 'Flash  Report  No'], inspection.reportNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['Date:'], dateStr);
      docXml = this.setCellValueInNextCell(docXml, ['PROJECT NAME'], effectiveProjectName);
      docXml = this.setCellValueInNextCell(docXml, ['CLIENT/ COMPANY', 'CLIENT / COMPANY', 'CLIENT/COMPANY'], effectiveClientName);
      docXml = this.setCellValueInNextCell(docXml, ['CONTRACTOR', 'CONTRACTOR '], effectiveContractor);
      docXml = this.setCellValueInNextCell(docXml, ['Vendor / Supplier', 'Vendor/Supplier', 'VENDOR / SUPPLIER'], effectiveVendor);
      docXml = this.setCellValueInNextCell(docXml, ['Contact Person'], effectiveContactPerson);
      docXml = this.setCellValueInNextCell(docXml, ['Contractor PO No:', 'Contractor PO No'], project.poNumber || rfiExtracted.poNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['Contractor  Project #', 'Contractor Project #'], project.projectNumber || rfiExtracted.projectNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['Inspector'], inspectorName);
      docXml = this.setCellValueInNextCell(docXml, ['Inspection Agency'], inspection.inspector?.organization || (inspection as any).inspectionAgency || '');
      docXml = this.setCellValueInNextCell(docXml, ['Inspection Location'], effectiveLocation);
      docXml = this.setCellValueInNextCell(docXml, ['Ins pection Date & Time', 'Inspection Date & Time'], effectiveInspectionDate);
      docXml = this.setCellValueInNextCell(docXml, ['Material Description', 'Material  Description'], materialSummary);
    }

    // Template Token Placeholders (if template uses {{TAG}} syntax)
    const tokenReplacements: [RegExp, string][] = [
      [/\{\{\s*CUSTOMER_NAME\s*\}\}/gi, escapeXml(project.customerName || '')],
      [/\{\{\s*CUSTOMER_ADDRESS\s*\}\}/gi, escapeXml(project.customerAddress || '')],
      [/\{\{\s*SUPPLIER_NAME\s*\}\}/gi, escapeXml(project.supplierName || '')],
      [/\{\{\s*SUPPLIER_ADDRESS\s*\}\}/gi, escapeXml(project.supplierAddress || '')],
      [/\{\{\s*PO_NUMBER\s*\}\}/gi, escapeXml(project.poNumber || '')],
      [/\{\{\s*PO_NO\s*\}\}/gi, escapeXml(project.poNumber || '')],
      [/\{\{\s*PROJECT_NAME\s*\}\}/gi, escapeXml(effectiveProjectName)],
      [/\{\{\s*REPORT_NUMBER\s*\}\}/gi, escapeXml(inspection.reportNumber || '')],
      [/\{\{\s*REPORT_NO\s*\}\}/gi, escapeXml(inspection.reportNumber || '')],
      [/\{\{\s*INSPECTION_DATE\s*\}\}/gi, dateStr],
      [/\{\{\s*LOCATION\s*\}\}/gi, escapeXml(inspection.location || project.supplierAddress || '')],
      [/\{\{\s*ITP_NUMBER\s*\}\}/gi, escapeXml(itpFullRef)],
      [/\{\{\s*MATERIAL_DESCRIPTION\s*\}\}/gi, escapeXml(materialSummary)],
    ];
    for (const [tokenPat, tokenVal] of tokenReplacements) {
      docXml = docXml.replace(tokenPat, tokenVal);
    }

    // Update Materials/Items Inspected on Page 1 (lives inside the same cell in template)
    const matLabelIdx = this.findHeaderIndex(docXml, ['Materials/Items Inspected:', 'Materials/Items Inspected', 'Material Description:']);
    if (matLabelIdx !== -1) {
      const tcStart = this.findPrecedingTagStart(docXml, matLabelIdx, 'tc');
      const tcClosePos = tcStart !== -1 ? this.findMatchingCellEnd(docXml, tcStart) : -1;
      const tcEnd = tcClosePos !== -1 ? tcClosePos + 7 : -1;
      if (tcStart !== -1 && tcEnd > tcStart) {
        const cellXml = docXml.substring(tcStart, tcEnd);
        const p1Start = cellXml.search(/<w:p[\s>]/);
        const p1End = p1Start !== -1 ? cellXml.indexOf('</w:p>', p1Start) + 6 : -1;
        if (p1Start !== -1 && p1End > p1Start) {
          const newMaterialP = `<w:p><w:pPr><w:contextualSpacing/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(materialSummary)}</w:t></w:r></w:p>`;
          const updatedCell = cellXml.substring(0, p1End) + newMaterialP + '</w:tc>';
          const candidate = docXml.substring(0, tcStart) + updatedCell + docXml.substring(tcEnd);
          if (this.hasBalancedWordStructure(candidate)) {
            docXml = candidate;
          }
        }
      }
    }
    docXml = this.setCellValueAfterLabel(docXml, 'RECOMMENDED ACTION:', inspection.recommendedAction || 'NA');

    // Yellow highlights: Inspector Name & Signature Date
    docXml = docXml.replace(/<w:highlight w:val="yellow"\/>\s*<w:t>XXXXXXX<\/w:t>/g, () => `<w:t>${escapeXml(inspectorName)}</w:t>`);
    docXml = docXml.replace(/<w:t>XXXXXXX<\/w:t>/g, () => `<w:t>${escapeXml(inspectorName)}</w:t>`);
    docXml = docXml.replace(/<w:highlight w:val="yellow"\/>\s*<w:t>XXXXXXXX<\/w:t>/g, () => `<w:t>${escapeXml(dateLong)}</w:t>`);
    docXml = docXml.replace(/<w:t>XXXXXXXX<\/w:t>/g, () => `<w:t>${escapeXml(dateLong)}</w:t>`);

    // Flash Report Inspector Name and Stamp/Sign
    docXml = docXml.replace(/<w:t[^>]*>\s*Inspector Name:\s*<\/w:t>/g, () => `<w:t>Inspector Name: ${escapeXml(inspectorName)}</w:t>`);
    docXml = docXml.replace(/<w:t>Inspector Name:<\/w:t>/g, () => `<w:t>Inspector Name: ${escapeXml(inspectorName)}</w:t>`);

    // === 2.2 SUMMARY NARRATIVE (Page 1 / Table 3 for standard reports) ===
    if (!isFlashReport) {
      // Cleanly replace Row 2 containing the summary text and conclusion to avoid fragmented template leftover text
      const summaryHeaderIdx = this.findHeaderIndex(docXml, [
        'INSPECTION SUMMARY (Including Area of Concern)',
        'INSPECTION SUMMARY (Including Area of Concern',
        'INSPECTION SUMMARY AND CONCLUSION:',
        'INSPECTION SUMMARY AND CONCLUSION'
      ]);
      if (summaryHeaderIdx !== -1) {
        const row1End = docXml.indexOf('</w:tr>', summaryHeaderIdx) + 7;
        const row2Start = docXml.indexOf('<w:tr', row1End);
        const row2End = docXml.indexOf('</w:tr>', row2Start) + 7;
        if (row2Start !== -1 && row2End !== -1 && row2End > row2Start) {
          const isTable3Format = docXml.substring(summaryHeaderIdx, row1End).toLowerCase().includes('area of concern');
          if (isTable3Format) {
            const summaryText = this.resolveSummaryNarrative(inspection, project, itpFullRef, attendedActivities);
            const paras = summaryText.split(/\r?\n/).filter(p => p.trim().length > 0);
            const pXml = paras.map(p =>
              `<w:p><w:pPr><w:ind w:left="720" w:right="72"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="16"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="16"/></w:rPr><w:t>${escapeXml(p)}</w:t></w:r></w:p>`
            ).join('');
            const table3Row = `<w:tr w:rsidR="00841EA4" w:rsidTr="00B92D01">
  <w:tc>
    <w:tcPr><w:tcW w:w="10260" w:type="dxa"/></w:tcPr>
    ${pXml}
  </w:tc>
</w:tr>`;
            docXml = docXml.substring(0, row2Start) + table3Row + docXml.substring(row2End);
          } else {
            let summaryBody = '';
            const resolvedSummary = this.resolveSummaryNarrative(inspection, project, itpFullRef, attendedActivities);
            const hasCustomSummary = inspection.summaryNarrative && inspection.summaryNarrative.trim().length > 15 && !/^conducted\s+below\b/i.test(inspection.summaryNarrative.trim());
            if (hasCustomSummary) {
              summaryBody = resolvedSummary.replace(/\s*Result\s*:\s*(Acceptable|Nonconformance|Hold)[^\r\n]*/gi, '').trim();
            } else {
              const clausesList = attendedActivities
                .map((a: any) => a.clauseNumber).filter(Boolean).join(', ');
              summaryBody = `The inspection was conducted in accordance with ITP No. ${itpFullRef}, covering the inspection of ${materialSummary}.${clausesList ? ` All inspection activities were carried out as per ITP Clause Nos ${clausesList}.` : ''}`;
            }

            const disp = inspection.disposition || 'Acceptable';
            const newSummaryRow = `<w:tr w:rsidR="00844A3C" w:rsidRPr="007863FA" w:rsidTr="00ED04AD">
  <w:trPr><w:trHeight w:val="1153"/><w:jc w:val="center"/></w:trPr>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="10926" w:type="dxa"/>
      <w:gridSpan w:val="24"/>
      <w:tcBorders>
        <w:left w:val="single" w:sz="18" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="18" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="18" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p>
      <w:pPr>
        <w:spacing w:line="360" w:lineRule="auto"/>
        <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="19"/></w:rPr>
      </w:pPr>
      <w:r>
        <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="19"/></w:rPr>
        <w:t>${escapeXml(summaryBody)}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:pPr>
        <w:spacing w:line="360" w:lineRule="auto"/>
        <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="19"/></w:rPr>
      </w:pPr>
      <w:r>
        <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="19"/></w:rPr>
        <w:t>Result: ${escapeXml(disp)}</w:t>
      </w:r>
    </w:p>
  </w:tc>
</w:tr>`;
            docXml = docXml.substring(0, row2Start) + newSummaryRow + docXml.substring(row2End);
          }
        }
      }
    }

    // Flash Report Summary Paragraph
    const flashSummaryIdx = this.findHeaderIndex(docXml, ['Summary of the Inspection:', 'Summary of the Inspection', 'Items Inspected / Activities / Results']);
    if (flashSummaryIdx !== -1) {
      const pEnd = docXml.indexOf('</w:p>', flashSummaryIdx) + 6;
      if (pEnd !== -1) {
        const summaryText = this.resolveSummaryNarrative(inspection, project, itpFullRef, attendedActivities);

        const lines = summaryText.split(/\r?\n/).filter(l => l.trim().length > 0);
        const summaryP = lines.map(line => {
          const isBold = /^itp\s*step/i.test(line.trim());
          const boldTag = isBold ? '<w:b/><w:bCs/>' : '';
          return `<w:p><w:pPr><w:ind w:left="720" w:right="72"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="16"/><w:szCs w:val="16"/>${boldTag}</w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="16"/><w:szCs w:val="16"/>${boldTag}</w:rPr><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`;
        }).join('');

        const tcEnd = docXml.indexOf('</w:tc>', pEnd);
        const nextTr = docXml.indexOf('<w:tr', pEnd);
        if (tcEnd !== -1 && (nextTr === -1 || tcEnd < nextTr)) {
          docXml = docXml.substring(0, pEnd) + summaryP + docXml.substring(tcEnd);
        } else {
          const nextTblStart = docXml.indexOf('<w:tbl', pEnd);
          if (nextTblStart !== -1) {
            const nextPStart = docXml.indexOf('<w:p', pEnd);
            if (nextPStart !== -1 && nextPStart < nextTblStart) {
              const nextPEnd = docXml.lastIndexOf('</w:p>', nextTblStart) + 6;
              docXml = docXml.substring(0, nextPStart) + summaryP + docXml.substring(nextPEnd);
            } else {
              docXml = docXml.substring(0, pEnd) + summaryP + docXml.substring(pEnd);
            }
          }
        }
      }
    }

    // Wood P5-DBN Report Summary Table: "REPORT SUMMARY:" -> "INSPECTION AND TESTS WITNESSED:"
    const p5SummaryIdx = this.findHeaderIndex(docXml, ['REPORT SUMMARY:', 'REPORT SUMMARY']);
    if (p5SummaryIdx !== -1) {
      const witnessedIdx = docXml.indexOf('INSPECTION AND TESTS WITNESSED:', p5SummaryIdx);
      if (witnessedIdx !== -1) {
        const summaryText = this.resolveSummaryNarrative(inspection, project, itpFullRef, attendedActivities);
        const paras = summaryText.split(/\r?\n/).filter(p => p.trim().length > 0);
        const summaryPs = (paras.length > 0 ? paras : [summaryText]).map(p => {
          const trimmed = p.trim();
          const isHeader = /^conducted below/i.test(trimmed);
          const isEquip = /^\d+\.\s+/i.test(trimmed);
          const isBullet = /^[•\-\*]/.test(trimmed);
          const boldTag = (isHeader || isEquip || isBullet) ? '<w:b/><w:bCs/>' : '';
          const indTag = isEquip ? '<w:ind w:left="720"/>' : isBullet ? '<w:ind w:left="180"/>' : (!isHeader ? '<w:ind w:left="360"/>' : '');
          return `<w:p><w:pPr>${indTag}<w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:jc w:val="both"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/>${boldTag}</w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/>${boldTag}</w:rPr><w:t xml:space="preserve">${escapeXml(p)}</w:t></w:r></w:p>`;
        }).join('');

        const wTcStart = this.findPrecedingTagStart(docXml, witnessedIdx, 'tc');
        const wTcEnd = wTcStart !== -1 ? this.findMatchingCellEnd(docXml, wTcStart) : -1;
        const wHeadingPEnd = docXml.indexOf('</w:p>', witnessedIdx);
        if (wTcStart !== -1 && wTcEnd !== -1 && wHeadingPEnd !== -1 && wHeadingPEnd + 6 <= wTcEnd) {
          const insertFrom = wHeadingPEnd + 6;
          const nestedTblInCell = docXml.indexOf('<w:tbl', insertFrom);
          const insertTo = (nestedTblInCell !== -1 && nestedTblInCell < wTcEnd) ? nestedTblInCell : wTcEnd;
          const removedSlice = docXml.substring(insertFrom, insertTo);
          if (this.hasBalancedWordStructure(removedSlice)) {
            docXml = docXml.substring(0, insertFrom) + summaryPs + docXml.substring(insertTo);
          }
        }
        // Clear any leftover template narrative in intermediate rows between INSPECTION AND TESTS WITNESSED: and CONCLUSIONS:
        const curSummaryIdx = this.findHeaderIndex(docXml, ['REPORT SUMMARY:', 'REPORT SUMMARY']);
        const sumTblStart = curSummaryIdx !== -1 ? this.findPrecedingTableStart(docXml, curSummaryIdx) : -1;
        const sumTblEnd = sumTblStart !== -1 ? this.findMatchingTableEnd(docXml, sumTblStart) : -1;
        if (sumTblStart !== -1 && sumTblEnd !== -1) {
          const sumTblXml = docXml.substring(sumTblStart, sumTblEnd);
          const sumRows = this.extractDirectChildRows(sumTblXml);
          const wRowIdx = sumRows.findIndex(r => r.xml.includes('INSPECTION AND TESTS WITNESSED:'));
          const cRowIdx = sumRows.findIndex((r, idx) => idx > wRowIdx && /CONCLUSION/i.test(r.xml));
          if (wRowIdx !== -1 && cRowIdx > wRowIdx + 1) {
            let rebuiltSum = '';
            let sCur = 0;
            for (let ri = 0; ri < sumRows.length; ri++) {
              rebuiltSum += sumTblXml.substring(sCur, sumRows[ri].start);
              if (ri > wRowIdx && ri < cRowIdx && !sumRows[ri].xml.includes('<w:tbl')) {
                const emptied = this.replaceCellParagraphsPreservingTcPr(sumRows[ri].xml, '<w:p/>');
                rebuiltSum += emptied;
              } else {
                rebuiltSum += sumRows[ri].xml;
              }
              sCur = sumRows[ri].end;
            }
            rebuiltSum += sumTblXml.substring(sCur);
            if (this.hasBalancedWordStructure(rebuiltSum)) {
              docXml = docXml.substring(0, sumTblStart) + rebuiltSum + docXml.substring(sumTblEnd);
            }
          }
        }
      }

      // Check appropriate CONCLUSIONS checkboxes based on inspection type, disposition, and activity/observation status
      const p5TblStart = this.findPrecedingTableStart(docXml, p5SummaryIdx);
      const p5TblEnd = p5TblStart !== -1 ? this.findMatchingTableEnd(docXml, p5TblStart) : -1;
      const ncBoundIdx = docXml.indexOf('NON-CONFORMANCE', p5SummaryIdx);
      const concSearchStart = Math.max(p5SummaryIdx, docXml.indexOf('CONCLUSION', p5SummaryIdx));
      const conclusionsBound = ncBoundIdx !== -1 && ncBoundIdx > concSearchStart
        ? ncBoundIdx
        : (p5TblEnd > concSearchStart ? p5TblEnd : docXml.length);

      // Clear any pre-existing checked marks in CONCLUSIONS when reusing a completed report as template
      if (concSearchStart !== -1 && conclusionsBound > concSearchStart) {
        const concRegion = docXml.substring(concSearchStart, conclusionsBound)
          .replace(/w:char="F0FE"/g, 'w:char="F06F"')
          .replace(/<w:checkBox><w:sizeAuto\/><w:default w:val="1"\/><w:checked\/><\/w:checkBox>/g, '<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox>');
        if (concRegion.length > 0 && this.hasBalancedWordStructure(concRegion) === this.hasBalancedWordStructure(docXml.substring(concSearchStart, conclusionsBound))) {
          docXml = docXml.substring(0, concSearchStart) + concRegion + docXml.substring(conclusionsBound);
        }
      }

      const dispLower = (inspection.disposition || '').toLowerCase();
      const hasNonAcceptable = attendedActivities.some((a: any) => {
        const res = inspection.results?.find((r: any) => r.activityId === a.id);
        const st = ((res?.status || a.status) || '').toUpperCase();
        return st === 'NOT_ACCEPTABLE' || st === 'ON_HOLD' || st === 'REJECTED';
      });
      const isNotReleased = hasNonAcceptable || /reject|not\s*accept|hold|ncr/.test(dispLower);
      const isFinalInspection = /final/i.test(inspection.inspectionType || '') ||
        (inspection.reportFormatType || '').toUpperCase() === 'FR' ||
        attendedActivities.some((a: any) => /release\s*note|before\s*shipment|final\s*inspection|final\s*release|dispatch|shipment/i.test(a.activityName || ''));
      const hasObservations = (inspection.observations || []).length > 0;

      const checkRowBox = (targetText: string, afterText?: string) => {
        const curNc = docXml.indexOf('NON-CONFORMANCE', p5SummaryIdx);
        const curStart = Math.max(p5SummaryIdx, docXml.indexOf('CONCLUSION', p5SummaryIdx));
        const curTblEnd = p5TblStart !== -1 ? this.findMatchingTableEnd(docXml, p5TblStart) : -1;
        const curBound = curNc !== -1 && curNc > curStart ? curNc : (curTblEnd > curStart ? curTblEnd : docXml.length);

        let searchFrom = curStart;
        if (afterText) {
          const afterIdx = docXml.indexOf(afterText, curStart);
          if (afterIdx !== -1 && afterIdx < curBound) {
            searchFrom = afterIdx + afterText.length;
          }
        }
        const idx = docXml.indexOf(targetText, searchFrom);
        if (idx === -1 || idx >= curBound) return;

        // 1. Word formField checkbox inside the same row (e.g. ( UPDATED ) P5-DBN)
        const prevTr = this.findPrecedingTagStart(docXml, idx, 'tr');
        const nextTrEnd = prevTr !== -1 ? docXml.indexOf('</w:tr>', idx) : -1;
        const checkIdx = prevTr !== -1 ? docXml.indexOf('<w:checkBox>', prevTr) : -1;
        const checkEnd = checkIdx !== -1 ? docXml.indexOf('</w:checkBox>', checkIdx) : -1;
        if (checkIdx !== -1 && checkEnd !== -1 && nextTrEnd !== -1 && checkEnd < nextTrEnd) {
          const checkedXml = '<w:checkBox><w:sizeAuto/><w:default w:val="1"/><w:checked/></w:checkBox>';
          const candidate = docXml.substring(0, checkIdx) + checkedXml + docXml.substring(checkEnd + 13);
          if (this.hasBalancedWordStructure(candidate)) docXml = candidate;
          return;
        }

        // 2. Wingdings symbol checkbox inside a standalone <w:p> paragraph (avoid matching <w:pPr>/<w:proofErr>)
        let prevP = idx;
        while (prevP >= 0) {
          prevP = docXml.lastIndexOf('<w:p', prevP - 1);
          if (prevP === -1) break;
          const ch = docXml.charAt(prevP + 4);
          if (ch === ' ' || ch === '>') break;
        }
        const symSearchStart = prevP !== -1 ? prevP : Math.max(curStart, idx - 500);
        const pSlice = docXml.substring(symSearchStart, idx);
        if (pSlice.includes('w:char="F06F"')) {
          const symPos = pSlice.lastIndexOf('w:char="F06F"');
          docXml = docXml.substring(0, symSearchStart + symPos) + 'w:char="F0FE"' + docXml.substring(symSearchStart + symPos + 'w:char="F06F"'.length);
          return;
        }

        // 3. Empty square left cell inside ARE RELEASED / ARE NOT RELEASED 2-col mini-table (IR_format.doc)
        if (prevTr !== -1 && nextTrEnd !== -1 && nextTrEnd > prevTr) {
          const rowSlice = docXml.substring(prevTr, nextTrEnd + 7);
          const directTcs = this.extractDirectChildCells(rowSlice);
          if (directTcs.length >= 2 && /w:w="284"/.test(directTcs[0].xml)) {
            const updatedBox = this.fillCellPreservingStyle(directTcs[0].xml, 'X')
              .replace('<w:pPr>', '<w:pPr><w:jc w:val="center"/>');
            const newRow = rowSlice.substring(0, directTcs[0].start) + updatedBox + rowSlice.substring(directTcs[0].end);
            if (this.hasBalancedWordStructure(newRow)) {
              docXml = docXml.substring(0, prevTr) + newRow + docXml.substring(nextTrEnd + 7);
            }
          }
        }
      };

      if (isNotReleased) {
        checkRowBox('ARE NOT RELEASED');
        if (hasObservations) {
          checkRowBox('critical concerns/issues');
        }
      } else {
        checkRowBox('ARE RELEASED');
        if (isFinalInspection) {
          checkRowBox('shipment');
        } else if (hasObservations) {
          checkRowBox('subject to completion of the works listed in sect. 8');
        } else {
          checkRowBox('further fabrication stages', 'listed in sect. 8');
        }
      }
    }

    // KTI Flash Report Summary Table: "INSPECTION SUMMARY THIS VISIT"
    const ktiSummaryIdx = this.findHeaderIndex(docXml, ['INSPECTION SUMMARY THIS VISIT']);
    if (ktiSummaryIdx !== -1) {
      const row0End = docXml.indexOf('</w:tr>', ktiSummaryIdx) + 7;
      const tblEnd = docXml.indexOf('</w:tbl>', row0End);
      if (row0End !== -1 && tblEnd !== -1 && tblEnd > row0End) {
        const summaryText = this.resolveSummaryNarrative(inspection, project, itpFullRef, attendedActivities);
        const paras = summaryText.split(/\r?\n/).filter(p => p.trim().length > 0);
        const pXml = paras.map(p => {
          const trimmed = p.trim();
          const isHeader = /^conducted below/i.test(trimmed);
          const isEquip = /^\d+\.\s+/i.test(trimmed);
          const isBullet = /^[•\-\*]/.test(trimmed);
          let boldTag = '';
          let leftInd = '0';
          if (isHeader) {
            boldTag = '<w:b/><w:bCs/>';
          } else if (isEquip) {
            boldTag = '<w:b/><w:bCs/>';
            leftInd = '1080';
          } else if (isBullet) {
            boldTag = '<w:b/><w:bCs/>';
            leftInd = '360';
          } else {
            leftInd = '540';
          }
          return `<w:p><w:pPr><w:ind w:left="${leftInd}"/><w:spacing w:after="80" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/>${boldTag}</w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/>${boldTag}</w:rPr><w:t xml:space="preserve">${escapeXml(p)}</w:t></w:r></w:p>`;
        }).join('');
        const row1Xml = `<w:tr><w:trPr><w:jc w:val="center"/></w:trPr><w:tc><w:tcPr><w:tcW w:w="5000" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr>${pXml}</w:tc></w:tr>`;
        docXml = docXml.substring(0, row0End) + row1Xml + docXml.substring(tblEnd);
      }
    }

    // KTI Major Concerns Table: "MAJOR CONCERNS / FINDINGS THIS VISIT"
    const ktiConcernsIdx = this.findHeaderIndex(docXml, ['MAJOR CONCERNS / FINDINGS THIS VISIT']);
    if (ktiConcernsIdx !== -1) {
      const row0End = docXml.indexOf('</w:tr>', ktiConcernsIdx) + 7;
      const tblEnd = docXml.indexOf('</w:tbl>', row0End);
      if (row0End !== -1 && tblEnd !== -1 && tblEnd > row0End) {
        const obs = (inspection.observations || []).map((o: any) => o.description).filter(Boolean).join('\n');
        const concernsText = obs || (inspection as any).concerns || 'NA';
        const row1Xml = `<w:tr><w:trPr><w:jc w:val="center"/></w:trPr><w:tc><w:tcPr><w:tcW w:w="5000" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(concernsText)}</w:t></w:r></w:p></w:tc></w:tr>`;
        docXml = docXml.substring(0, row0End) + row1Xml + docXml.substring(tblEnd);
      }
    }

    if (!isFlashReport) {
      // === 2.4 GENERIC MATERIALS TABLE (Table 6) ===
      // Wipe old template sample generic materials and populate ONLY offered items
      const gmHeaderIdx = this.findHeaderIndex(docXml, ['TAG / EQPT NO.', 'TAG/EQPT NO', 'TAG NO.', 'TAG NO', 'EQUIPMENT NO', 'TAG / ITEM']);
      if (gmHeaderIdx !== -1) {
        const headerTrEnd = docXml.indexOf('</w:tr>', gmHeaderIdx) + 7;
        const innerTblEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
        if (headerTrEnd !== -1 && innerTblEnd !== -1 && innerTblEnd > headerTrEnd) {
          const gmRows = this.buildGenericMaterialRowsXml(inspection.items || []);
          docXml = docXml.substring(0, headerTrEnd) + gmRows + docXml.substring(innerTblEnd);
        }
      }

      // === 2.5 MATERIALS / EQUIPMENT INSPECTED TABLE (Table 7) ===
      // Wipe old template sample materials and populate ONLY offered inspection items
      const matHeaderIdx = this.findHeaderIndex(docXml, ['PRODUCT / MATERIAL', 'PRODUCT/MATERIAL', 'MATERIALS INSPECTED', 'ITEM NAME']);
      if (matHeaderIdx !== -1) {
        const headerTrEnd = docXml.indexOf('</w:tr>', matHeaderIdx) + 7;
        const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
        if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
          const materialRows = this.buildMaterialRowsXml(inspection.items || []);
          docXml = docXml.substring(0, headerTrEnd) + materialRows + docXml.substring(innerTableEnd);
        }
      }

      // === 2.6 5-COLUMN MATERIALS OFFERED TABLE (Strictly clone template rows to preserve format!) ===
      const fiveColIdx = this.findHeaderIndex(docXml, [
        'Tag Number /  Material Code',
        'Tag Number / Material Code',
        'ITP Step #',
        'ITP Step No'
      ]);
      if (fiveColIdx !== -1) {
        const offeredItems = (inspection.items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
        const listToRender = offeredItems.length > 0 ? offeredItems : (inspection.items || []);
        const clauseNums = Array.from(new Set(
          (attendedActivities.length > 0 ? attendedActivities : (inspection.activities || [])).map((a: any) => {
            const raw = (a.clauseNumber || '').trim();
            return raw ? raw.replace(/^sl\s*(?:no\.?)?\s*/i, '').replace(/^clause\s*/i, '').replace(/^itp\s*/i, '').trim() : '';
          }).filter(Boolean)
        ));
        const fallbackStep = clauseNums.length > 0 ? `ITP SL. NO. ${clauseNums.join(', ')}` : '';
        const matDataRows: string[][] = listToRender.map((item: any, idx: number) => {
          const itemNo = item.poItemNo || String(idx + 1);
          const tag = item.tagNumber || item.materialCode || '';
          const desc = item.itemName || item.itemDescription || '';
          const qty = String(item.presentedQty || item.orderedQty || 1);
          let itemStep = item.itpStep;
          if (!itemStep || /visual\s*(?:and|&)?\s*dimension/i.test(itemStep)) {
            if (item.results && item.results.length > 0) {
              const cls = (item.results as any[]).map((r: any) => r.activity?.clauseNumber).filter(Boolean).map((c: string) => c.replace(/^sl\s*(?:no\.?)?\s*/i, '').replace(/^clause\s*/i, '').trim());
              if (cls.length > 0) itemStep = `ITP SL. NO. ${Array.from(new Set(cls)).join(', ')}`;
            }
          }
          const finalStep = (itemStep && !/visual\s*(?:and|&)?\s*dimension/i.test(itemStep))
            ? (itemStep.startsWith('ITP') || itemStep.startsWith('Clause') ? itemStep : `ITP SL. NO. ${itemStep}`)
            : fallbackStep;
          return [String(itemNo), String(tag), String(desc), qty, finalStep];
        });
        if (isWoodTemplate) {
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, fiveColIdx, matDataRows, {
            minDataRows: 1,
            stopAtRowRegex: /P\.O\.\s*ITEMS\s*NOTIFIED|REPORT\s*SUMMARY/i,
          });
        } else {
          const headerTrEnd = docXml.indexOf('</w:tr>', fiveColIdx) + 7;
          const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
          if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
            const materialRows = this.buildFiveColumnMaterialRowsXml(inspection.items || [], undefined, inspection);
            docXml = docXml.substring(0, headerTrEnd) + materialRows + docXml.substring(innerTableEnd);
          }
        }
      }

      // === 2.6b 2.1 P.O. ITEMS NOTIFIED BUT NOT READY FOR INSPECTION (4-Column Table) ===
      if (isWoodTemplate) {
        const notReadyIdx = this.findHeaderIndex(docXml, [
          'P.O. ITEMS NOTIFIED BUT NOT READY FOR INSPECTION',
          'NOTIFIED BUT NOT READY FOR INSPECTION',
        ]);
        if (notReadyIdx !== -1) {
          const sliceAfter = docXml.substring(notReadyIdx, notReadyIdx + 8000);
          const poColRel = this.findHeaderIndex(sliceAfter, ['PO Item No.', 'PO Item No', 'PO Item', 'Tag Number']);
          if (poColRel !== -1) {
            const unofferedItems = (inspection.items || []).filter((i: any) => i.presentedQty === 0);
            const notReadyRows: string[][] = unofferedItems.length > 0
              ? unofferedItems.map((item: any, idx: number) => [
                  String(item.poItemNo || idx + 1),
                  String(item.tagNumber || item.materialCode || ''),
                  String(item.itemName || item.itemDescription || ''),
                  String(item.orderedQty || 1),
                ])
              : [['NA', '', '', '']];
            docXml = this.replaceTableDataRowsPreservingTemplate(docXml, notReadyIdx + poColRel, notReadyRows, {
              minDataRows: 1,
              stopAtRowRegex: /REPORT\s*SUMMARY/i,
            });
          }
        }
      }

      // === 2.7 APPLICABLE STANDARDS TABLE (Table 4 / Section 3 — Clone template rows verbatim!) ===
      const standardsIdx = this.findHeaderIndex(docXml, [
        'Revision (Date)',
        'APPLICABLE STANDARDS',
        'CODES & STANDARDS',
        'REFERENCE STANDARDS'
      ]);
      if (standardsIdx !== -1) {
        let stdList: any[] = [];
        if ((inspection as any).applicableStandards) {
          try {
            const parsed = typeof (inspection as any).applicableStandards === 'string'
              ? JSON.parse((inspection as any).applicableStandards)
              : (inspection as any).applicableStandards;
            if (Array.isArray(parsed) && parsed.length > 0) stdList = parsed;
          } catch {}
        }
        if (stdList.length === 0 && itpExtracted.standards && Array.isArray(itpExtracted.standards) && itpExtracted.standards.length > 0) {
          stdList = itpExtracted.standards.filter((s: any) => !/^ASME\s+(?:Authorized|AI)$/i.test(String(typeof s === 'string' ? s : (s?.docNo || s?.code || '')).trim()));
        }
        if (stdList.length === 0 && itpExtracted.applicableDocuments && Array.isArray(itpExtracted.applicableDocuments)) {
          stdList = itpExtracted.applicableDocuments.filter((d: any) => {
            const str = typeof d === 'string' ? d : (d.docNo || d.code || '');
            return /ASME|API|ISO|ASTM|MSS|NACE|BS|EN/i.test(str) && !/^ASME\s+(?:Authorized|AI)$/i.test(str.trim());
          });
        }
        if (stdList.length === 0) {
          stdList = (inspection as any).standards || (project as any).standards || [];
        }
        if (isWoodTemplate) {
          const stdRowsData = stdList.map((s: any) => typeof s === 'string'
            ? [s, '', '']
            : [String(s.docNo || s.code || ''), String(s.rev || s.revision || ''), String(s.description || '')]
          );
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, standardsIdx, stdRowsData, { minDataRows: 1 });
        } else {
          const headerTrEnd = docXml.indexOf('</w:tr>', standardsIdx) + 7;
          const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
          if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
            const standardsRows = this.buildStandardsRowsXml(stdList);
            docXml = docXml.substring(0, headerTrEnd) + standardsRows + docXml.substring(innerTableEnd);
          }
        }
      }

      // === 2.8 APPLICABLE DRAWINGS / VENDOR DOCUMENTS TABLE (Section 3.1 — Clone template rows verbatim!) ===
      const drawingsIdx = this.findHeaderIndex(docXml, [
        'Approval Status (NMDC)',
        'Approval Status (Company)',
        'Approval Status'
      ]);
      if (drawingsIdx !== -1) {
        let headerTrStart = drawingsIdx;
        while (headerTrStart >= 0) {
          headerTrStart = docXml.lastIndexOf('<w:tr', headerTrStart - 1);
          if (headerTrStart === -1) break;
          const ch = docXml.charAt(headerTrStart + 5);
          if (ch === ' ' || ch === '>') break;
        }
        const headerTrEnd = docXml.indexOf('</w:tr>', drawingsIdx) + 7;
        const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
        if (headerTrStart !== -1 && headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
          const headerRowXml = docXml.substring(headerTrStart, headerTrEnd);
          const colCount = (headerRowXml.match(/<w:tc[\s>]/g) || []).length;
          const isFourCol = colCount === 4;
          let dwgList: any[] = [];
          if ((inspection as any).applicableDrawings) {
            try {
              const parsed = typeof (inspection as any).applicableDrawings === 'string'
                ? JSON.parse((inspection as any).applicableDrawings)
                : (inspection as any).applicableDrawings;
              if (Array.isArray(parsed) && parsed.length > 0) dwgList = parsed;
            } catch {}
          }
          if (dwgList.length === 0 && itpExtracted.drawings && Array.isArray(itpExtracted.drawings) && itpExtracted.drawings.length > 0) {
            dwgList = itpExtracted.drawings;
          }
          if (dwgList.length === 0 && Array.isArray(rfiExtracted.applicableDocuments) && rfiExtracted.applicableDocuments.length > 0) {
            dwgList = rfiExtracted.applicableDocuments;
          }
          if (dwgList.length === 0) {
            dwgList = (inspection as any).drawings || (project as any).drawings || [];
          }
          if (isWoodTemplate) {
            const effList = dwgList.length > 0 ? dwgList : (itpNo ? [{ docNo: itpNo, revision: itpRev || '', approvalStatus: 'Code-2', description: 'ITP' }] : []);
            const dwgRowsData = effList.map((d: any) => typeof d === 'string'
              ? (isFourCol ? [d, '', '', ''] : [d, '', '', '', ''])
              : (isFourCol
                ? [String(d.docNo || d.no || ''), String(d.rev || d.revision || ''), String(d.approvalStatus || [d.statusNmdc, d.statusCompany].filter(Boolean).join(' / ') || ''), String(d.description || d.title || '')]
                : [String(d.docNo || d.no || ''), String(d.rev || d.revision || ''), String(d.statusNmdc || d.approvalStatus || ''), String(d.statusCompany || d.approvalStatus || ''), String(d.description || d.title || '')])
            );
            docXml = this.replaceTableDataRowsPreservingTemplate(docXml, drawingsIdx, dwgRowsData, { minDataRows: 1 });
          } else {
            const drawingsRows = this.buildDrawingsRowsXml(dwgList, itpNo, itpRev, isFourCol);
            docXml = docXml.substring(0, headerTrEnd) + drawingsRows + docXml.substring(innerTableEnd);
          }
        }
      }

      // === 2.9 ITP STAGES & RESULTS TABLE (Section 4 — Clone template rows verbatim!) ===
      const itpStageIdx = this.findHeaderIndex(docXml, [
        'ITP No. with Rev.',
        'ITP No. with Rev'
      ]);
      if (itpStageIdx !== -1) {
        let stageList: any[] = [];
        if ((inspection as any).stages && Array.isArray((inspection as any).stages) && (inspection as any).stages.length > 0) {
          stageList = (inspection as any).stages;
        } else if (attendedActivities.length > 0) {
          stageList = attendedActivities.map((act: any) => {
            const matched = (inspection.results || []).filter((r: any) => r.activityId === act.id);
            const resultText = matched.length > 0
              ? (matched.length === 1 ? (matched[0]?.remarks || 'Acceptable') : `Acceptable (${matched.length} test reports verified; see Sect. 4.1)`)
              : (act.status === 'ACCEPTABLE' || !act.status ? 'Acceptable' : act.status);
            return {
              itpRef: itpFullRef,
              stage: act.clauseNumber || '',
              description: act.activityName || '',
              results: resultText,
            };
          });
        }
        if (isWoodTemplate) {
          const stageRowsData = (stageList.length > 0 ? stageList : (itpFullRef ? [{ itpRef: itpFullRef, stage: '', description: '', results: '' }] : []))
            .map((st: any) => typeof st === 'string'
              ? [itpFullRef, '', st, 'Acceptable']
              : [String(st.itpRef || itpFullRef || ''), String(st.stage || ''), String(st.description || ''), String(st.results || '')]
            );
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, itpStageIdx, stageRowsData, { minDataRows: 1 });
        } else {
          const headerTrEnd = docXml.indexOf('</w:tr>', itpStageIdx) + 7;
          const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
          if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
            const itpStageRows = this.buildItpStageRowsXml(itpFullRef, stageList);
            docXml = docXml.substring(0, headerTrEnd) + itpStageRows + docXml.substring(innerTableEnd);
          }
        }
      }

      // === 2.10 3-COLUMN MEASURING AND TEST EQUIPMENT TABLE (Section 6 — Clone template rows verbatim!) ===
      const threeColInstIdx = this.findHeaderIndex(docXml, [
        'Calibration Due Date',
        'Calibration Due'
      ]);
      if (threeColInstIdx !== -1) {
        const instList = inspection.instruments || [];
        if (isWoodTemplate) {
          const instRowsData = (instList.length > 0 ? instList : []).map((inst: any) => {
            const idVal = inst.serialNumber || inst.identificationNo || inst.instrumentName || inst.name || '';
            const rawDesc = String(inst.description || '').trim();
            const cleanDesc = rawDesc && !/^Cert(?:\s*No)?:\s*N\/?A$/i.test(rawDesc) && rawDesc !== inst.serialNumber ? rawDesc : '';
            const rawCert = String(inst.certificateNo || '').trim();
            const cleanCert = rawCert && !/^N\/?A$/i.test(rawCert) ? `Cert: ${rawCert}` : '';
            const descParts = [
              inst.instrumentName || inst.name || '',
              cleanDesc,
              cleanCert,
            ].filter(Boolean);
            let due = '';
            if (inst.expiryDate) {
              const d = new Date(inst.expiryDate);
              due = !isNaN(d.getTime())
                ? `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`
                : String(inst.expiryDate);
            } else {
              due = inst.calibrationDue || 'NA';
            }
            return [String(idVal), descParts.join(' - ') || 'Calibrated Instrument', due];
          });
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, threeColInstIdx, instRowsData, { minDataRows: 1 });
        } else {
          const headerTrEnd = docXml.indexOf('</w:tr>', threeColInstIdx) + 7;
          const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
          if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
            const instRows = this.buildThreeColInstrumentRowsXml(instList);
            docXml = docXml.substring(0, headerTrEnd) + instRows + docXml.substring(innerTableEnd);
          }
        }
      }

      // === 2.10b SECTIONS 7.1, 7.2, 8.1, 8.2 & 11 (Wood P5-DBN NA / Observations / Delivery % Cleanup) ===
      if (isWoodTemplate) {
        const obsList = (inspection.observations || []) as any[];
        const sec7MinIdx = Math.max(0, docXml.indexOf('Deviation Against') - 600);

        const ncrTblIdx = docXml.indexOf('Deviation Against');
        if (ncrTblIdx !== -1) {
          const ncrObs = obsList.filter(o => /ncr|critical|non.?conform|major/i.test(`${o.category || ''} ${o.severity || ''}`));
          const ncrRows: string[][] = ncrObs.length > 0
            ? ncrObs.map((o, i) => [String(o.ncrNo || `NCR-${i + 1}`), String(o.description || o.comments || ''), String(o.clauseNumber || o.deviation || 'ITP'), String(o.status || 'OPEN')])
            : [['NA', '', '', '']];
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, ncrTblIdx, ncrRows, {
            minDataRows: 1,
            stopAtRowRegex: /7\.2\s*REJECTION|REJECTION\s+R?\s*EASON/i,
          });
        }

        const rejSearchBase = Math.max(sec7MinIdx, docXml.indexOf('7.2'));
        const rejSlice = docXml.substring(rejSearchBase, rejSearchBase + 8000);
        const rejRel = this.findHeaderIndex(rejSlice, ['REJECTION EASON', 'REJECTION REASON']);
        if (rejRel !== -1) {
          const rejectedItems = (inspection.items || []).filter((i: any) => /reject|not.?accept/i.test(`${i.result || ''} ${i.status || ''}`));
          const rejRows: string[][] = rejectedItems.length > 0
            ? rejectedItems.map((i: any) => [String(i.tagNumber || i.poItemNo || ''), String(i.itemName || ''), String(i.remarks || 'Failed inspection'), 'Rejected'])
            : [['NA', '', '', '']];
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, rejSearchBase + rejRel, rejRows, { minDataRows: 1 });
        }

        const outIdx = docXml.indexOf('Outstanding matters / Action');
        if (outIdx !== -1) {
          const openObs = obsList.filter(o => !/ncr|reject/i.test(o.category || ''));
          const outRows: string[][] = openObs.length > 0
            ? openObs.map((o, i) => [String(i + 1), String(o.description || o.comments || ''), String(o.actionBy || 'Vendor'), dateStr, String(o.status || 'OPEN')])
            : [['NA', '', '', '', '']];
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, outIdx, outRows, { minDataRows: 1 });
        }

        const implIdx = docXml.indexOf('IMPLEMENTATION');
        if (implIdx !== -1) {
          const recText = (inspection as any).recommendedAction && !/^na$/i.test(String((inspection as any).recommendedAction).trim())
            ? String((inspection as any).recommendedAction).trim()
            : '';
          const recRows: string[][] = recText
            ? [['1', recText, 'Vendor', dateStr, 'Pending']]
            : [['NA', '', '', '', '']];
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, implIdx, recRows, { minDataRows: 1 });
        }

        const delivIdx = this.findHeaderIndex(docXml, ['Actual % Completed:', 'Actual % Completed']);
        if (delivIdx !== -1) {
          const pctCompleted = (inspection as any).actualPercentCompleted || '100%';
          const poDelivDate = (inspection as any).poDeliveryDate || '';
          const promisedDelivDate = (inspection as any).promisedDeliveryDate || '';
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, delivIdx, [[String(pctCompleted), String(poDelivDate), String(promisedDelivDate)]], { minDataRows: 1 });
        }
      }

      // === 2.11 RESULTS OF TESTS AND INSPECTION & CERTIFICATION REVIEWED (Boxed Table OR Standalone Paragraphs) ===
      let t11Start = -1;
      let t11End = -1;
      let searchPos = Math.max(0, docXml.indexOf('APPLICABLE VENDOR DOCUMENTS'));
      while ((searchPos = docXml.indexOf('RESULTS OF TESTS', searchPos)) !== -1) {
        const tblStart = this.findPrecedingTableStart(docXml, searchPos);
        if (tblStart !== -1) {
          const tblEnd = this.findMatchingTableEnd(docXml, tblStart);
          if (tblEnd !== -1 && tblEnd > searchPos) {
            const tblXml = docXml.substring(tblStart, tblEnd);
            if (tblXml.includes('4.1') && tblXml.includes('CERTIFICATION REVIEWED') && this.extractDirectChildRows(tblXml).length <= 8) {
              t11Start = tblStart;
              t11End = tblEnd;
              break;
            }
          }
        }
        searchPos += 16;
      }

      if (t11Start !== -1 && t11End !== -1) {
        const tblXml = docXml.substring(t11Start, t11End);
        const rows = this.extractDirectChildRows(tblXml);
        if (rows.length >= 4) {
          const testParasXml = this.buildTestResultsParagraphsXml(attendedActivities, inspection.items || [], inspection.results || [], (inspection as any).supportingFindings);
          const certParasXml = this.buildCertificationReviewedParagraphsXml((inspection as any).certificationNotes, inspection);
          const updatedRow1 = this.replaceCellParagraphsPreservingTcPr(rows[1].xml, testParasXml);
          const updatedRow3 = this.replaceCellParagraphsPreservingTcPr(rows[3].xml, certParasXml);
          const newTblXml =
            tblXml.substring(0, rows[1].start) +
            updatedRow1 +
            tblXml.substring(rows[1].end, rows[3].start) +
            updatedRow3 +
            tblXml.substring(rows[3].end);
          docXml = docXml.substring(0, t11Start) + newTblXml + docXml.substring(t11End);
        }
      } else if (isWoodTemplate) {
        // Standalone paragraph sections in official IR_format.doc (P5-DBN-IR-Format.docx)
        // Start scanning AFTER Section 3.1 ("APPLICABLE VENDOR DOCUMENTS") to skip Page 1 REPORT CHECK LIST!
        const sec4MinIdx = Math.max(0, docXml.indexOf('APPLICABLE VENDOR DOCUMENTS'));
        const testParasXml = this.buildTestResultsParagraphsXml(attendedActivities, inspection.items || [], inspection.results || [], (inspection as any).supportingFindings);
        const certParasXml = this.buildCertificationReviewedParagraphsXml((inspection as any).certificationNotes, inspection);
        docXml = this.insertParagraphsBetweenHeadings(docXml, /RESULTS\s+OF\s+TESTS\s+AND\s+INSPECTION/i, /CERTIFICATION\s+REVIEWED/i, testParasXml, sec4MinIdx);
        docXml = this.insertParagraphsBetweenHeadings(docXml, /CERTIFICATION\s+REVIEWED/i, /6\.\s*MEASURING\s*&|MEASURING\s*&(?:amp;)?\s*TEST\s*EQUIPMENT\s*CALIBRATION/i, certParasXml, sec4MinIdx);
      }

      // === 2.12 WOOD P5-DBN BOTTOM SECTIONS: 9-TPI, 10-ATTACHMENTS, 11-DELIVERY, 12-HSSE, MAN-HOURS ===
      const allAttachedDocs = [
        ...((inspection as any).attachmentsList || []),
        ...((inspection as any).documents || []),
        (inspection as any).rfiDocument,
        (inspection as any).itpDocument,
        (inspection as any).offerListDocument,
      ].filter(Boolean);
      const docNames = Array.from(new Set(
        allAttachedDocs
          .filter((d: any) => d?.documentType !== 'INSPECTION_REPORT')
          .map((d: any) => (typeof d === 'string' ? d : (d.title || d.originalFilename || ''))?.trim())
          .filter(Boolean)
      ));
      const attText = docNames.length > 0
        ? docNames.join(', ')
        : 'ITP, Notification, Calibration certificates, Test Report';
      const isHydroScope = attendedActivities.some((a: any) => /hydro|pressure|leak/i.test(a.activityName || '')) ||
        /hydro|pressure/i.test(inspection.summaryNarrative || '');
      const hsseText = (inspection as any).hsseNotes ||
        (isHydroScope
          ? 'Found satisfactory. Tool Box Talk (TBT) and HSSE briefing conducted prior to inspection; mandatory PPE (safety helmet, safety shoes, safety glasses, and high-visibility vest) worn by all personnel; hydrostatic test barricade and safe pressure-testing exclusion zone verified with zero HSSE incidents.'
          : 'Found satisfactory. Tool Box Talk (TBT) and HSSE briefing conducted prior to inspection; mandatory PPE (safety helmet, safety shoes, safety glasses, and high-visibility vest) worn by all personnel; work area safety, lifting/handling clearances, and safe access verified with zero HSSE incidents.');

      // Clear stale template NCR placeholders (e.g., "//" or "Time: 20 HOURS") safely inside <w:t> runs across NCR -> Sec 3
      if ((inspection.observations || []).length === 0) {
        const ncrIdx = docXml.indexOf('NON-CONFORMANCE STATUS');
        if (ncrIdx !== -1) {
          const nextSec3 = docXml.indexOf('APPLICABLE REFERENCE', ncrIdx);
          const ncrEnd = nextSec3 !== -1 && nextSec3 < ncrIdx + 16000
            ? nextSec3
            : Math.min(docXml.length, ncrIdx + 12000);
          if (ncrEnd > ncrIdx) {
            const ncrSlice = docXml.substring(ncrIdx, ncrEnd)
              .replace(/<w:t([^>]*)>\s*\/\/\s*<\/w:t>/g, '<w:t$1></w:t>')
              .replace(/(<w:t[^>]*>[^<]*?\bTime:\s*)\d+\s*HOURS?([^<]*<\/w:t>)/gi, '$1$2')
              .replace(/(<w:t[^>]*>\s*Time:\s*<\/w:t>[\s\S]{0,400}<w:t[^>]*>)\s*\d+\s*HOURS?\s*(<\/w:t>)/gi, '$1$2');
            docXml = docXml.substring(0, ncrIdx) + ncrSlice + docXml.substring(ncrEnd);
          }
        }
      }

      const attHeaderIdx = this.findHeaderIndex(docXml, ['10- ATTACHMENTS', '10-ATTACHMENTS']);
      if (attHeaderIdx !== -1) {
        const attTblStart = this.findPrecedingTableStart(docXml, attHeaderIdx);
        const attTblEnd = attTblStart !== -1 ? this.findMatchingTableEnd(docXml, attTblStart) : -1;
        if (attTblStart !== -1 && attTblEnd !== -1) {
          const tblXml = docXml.substring(attTblStart, attTblEnd);
          const rows = [...tblXml.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)].map(m => m[0]);
          if (rows.length >= 2) {
            const updatedRow1 = this.fillCellParagraph(rows[1], attText, 0, false);
            docXml = docXml.substring(0, attTblStart) + tblXml.replace(rows[1], () => updatedRow1) + docXml.substring(attTblEnd);
          }
        }
      } else if (isUnifiedIrFormat) {
        const sec9MinIdx = Math.max(0, docXml.indexOf('OUTSTANDING MATTERS'), docXml.indexOf('AREAS OF CRITICAL CONCERN'));
        const hsseHeadingIdx = docXml.indexOf('HEALTH, SAFETY, SECURITY', sec9MinIdx);
        const hsseHeadingEnd = hsseHeadingIdx !== -1 ? docXml.indexOf('</w:p>', hsseHeadingIdx) : -1;
        const hsseHeadingPara = (hsseHeadingIdx !== -1 && hsseHeadingEnd !== -1)
          ? docXml.substring(hsseHeadingIdx, hsseHeadingEnd)
          : '';
        const hsseParaText = /Found\s+satisfactory/i.test(hsseHeadingPara.replace(/<[^>]+>/g, ' '))
          ? hsseText.replace(/^Found\s+satisfactory\.?\s*/i, '')
          : hsseText;
        const resolvedAgency = String(
          (inspection as any).inspectionAgency ||
          rfiExtracted.inspectionAgency ||
          itpExtracted.inspectionAgency ||
          inspection.inspector?.organization ||
          ''
        ).trim();
        const defaultTpi = resolvedAgency ? `NA (Inspected by ${resolvedAgency})` : 'NA';
        const tpiPara = `<w:p><w:pPr><w:ind w:left="567"/><w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml((inspection as any).tpiAuthority || defaultTpi)}</w:t></w:r></w:p>`;
        const attPara = `<w:p><w:pPr><w:ind w:left="567"/><w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(attText)}</w:t></w:r></w:p>`;
        const hssePara = `<w:p><w:pPr><w:ind w:left="567"/><w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(hsseParaText)}</w:t></w:r></w:p>`;
        docXml = this.insertParagraphsBetweenHeadings(docXml, /T\.P\.I\.\s+OR\s+STATUTORY/i, /ATTACHMENTS/i, tpiPara, sec9MinIdx);
        docXml = this.insertParagraphsBetweenHeadings(docXml, /signed\s+ITP,\s*etc\.\)/i, /PRESENT\s+DELIVERY/i, attPara, sec9MinIdx);
        docXml = this.insertParagraphsBetweenHeadings(docXml, /HEALTH,\s*SAFETY,\s*SECURITY/i, /PHOTOS/i, hssePara, sec9MinIdx);
      }

      const hsseLastIdx = docXml.lastIndexOf('HEALTH, SAFETY, SECURITY AND ENVIRONMENTAL (HSSE) TOPICS');
      const hsseIdx = hsseLastIdx > docXml.length * 0.30
        ? hsseLastIdx
        : this.findHeaderIndex(docXml, ['HEALTH, SAFETY, SECURITY AND ENVIRONMENTAL (HSSE) TOPICS']);
      if (hsseIdx !== -1 && !isUnifiedIrFormat) {
        const hTblStart = this.findPrecedingTableStart(docXml, hsseIdx);
        const hTblEnd = hTblStart !== -1 ? this.findMatchingTableEnd(docXml, hTblStart) : -1;
        if (hTblStart !== -1 && hTblEnd !== -1) {
          const tblXml = docXml.substring(hTblStart, hTblEnd);
          const rows = [...tblXml.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)].map(m => m[0]);
          if (rows.length >= 2) {
            const updatedRow1 = this.fillCellParagraph(rows[1], hsseText, 0, false);
            docXml = docXml.substring(0, hTblStart) + tblXml.replace(rows[1], () => updatedRow1) + docXml.substring(hTblEnd);
          }
        }
      }

      const mhIdx = docXml.indexOf('MAN-HOURS');
      if (mhIdx !== -1) {
        const mTblStart = this.findPrecedingTableStart(docXml, mhIdx);
        const mTblEnd = mTblStart !== -1 ? this.findMatchingTableEnd(docXml, mTblStart) : -1;
        if (mTblStart !== -1 && mTblEnd !== -1) {
          const tblXml = docXml.substring(mTblStart, mTblEnd);
          const directMhRows = this.extractDirectChildRows(tblXml);
          if (directMhRows.length >= 2) {
            const r1Cells = this.extractDirectChildCells(directMhRows[1].xml);
            const hoursVal = (inspection as any).durationHours ? String((inspection as any).durationHours) : '8';
            const mhRowVals = r1Cells.length >= 3
              ? ['INSPECTION', `${hoursVal} HRS`, `HOURS: ${hoursVal} Hrs.`]
              : ['INSPECTION', `${hoursVal} HRS`];
            docXml = this.replaceTableDataRowsPreservingTemplate(docXml, mhIdx, [mhRowVals], { minDataRows: 1 });
          }
        }
      }
    }

    // KTI Flash Report Items Table: "DETAILS OF INSPECTED ITEMS THIS VISIT"
    const ktiItemsIdx = this.findHeaderIndex(docXml, ['DETAILS OF INSPECTED ITEMS THIS VISIT', 'Item Unique Identification']);
    if (ktiItemsIdx !== -1) {
      const bannerTrEnd = docXml.indexOf('</w:tr>', ktiItemsIdx) + 7;
      const row1End = docXml.indexOf('</w:tr>', bannerTrEnd) + 7;
      const innerTableEnd = docXml.indexOf('</w:tbl>', row1End);
      if (row1End !== -1 && innerTableEnd !== -1 && innerTableEnd > row1End) {
        const ktiRows = this.buildKtiInspectedItemsRows(inspection.items || []);
        docXml = docXml.substring(0, row1End) + ktiRows + docXml.substring(innerTableEnd);
      }
    }

    // === 3.1 FLASH REPORT ACTIVITIES & RESULTS (Table 4) ===
    const itemHeaderIdx = this.findHeaderIndex(docXml, ['Tag Nº', 'Tag No', 'PO Item No', 'Item No']);
    const actCodeIdx = this.findHeaderIndex(docXml, ['Activity Code', 'Activity  Code']);
    if (itemHeaderIdx !== -1 && actCodeIdx !== -1 && actCodeIdx > itemHeaderIdx) {
      const headerTrEnd = docXml.indexOf('</w:tr>', itemHeaderIdx) + 7;
      let actCodeTrStart = docXml.lastIndexOf('<w:tr ', actCodeIdx);
      if (actCodeTrStart === -1) actCodeTrStart = docXml.lastIndexOf('<w:tr>', actCodeIdx);

      if (headerTrEnd !== -1 && actCodeTrStart > headerTrEnd) {
        const headerRowXml = docXml.substring(docXml.lastIndexOf('<w:tr', itemHeaderIdx), headerTrEnd);
        const is7Col = headerRowXml.includes('Tag Nº') || headerRowXml.includes('Tag N') || !headerRowXml.includes('PO Item No');

        const actRows = is7Col
          ? this.buildFlash7ColTableRows(inspection.items || [], attendedActivities)
          : this.buildFlashActivitiesTableRows(inspection.items || [], attendedActivities);

        docXml = docXml.substring(0, headerTrEnd) + actRows + docXml.substring(actCodeTrStart);
      }
    } else {
    const flashActHeaderIdx = this.findHeaderIndex(docXml, ['Items Inspected / Activities / Results', 'PO Item No']);
    if (flashActHeaderIdx !== -1) {
      const poItemIdx = docXml.indexOf('PO Item No', flashActHeaderIdx);
      const row2End = (poItemIdx !== -1) ? (docXml.indexOf('</w:tr>', poItemIdx) + 7) : (docXml.indexOf('</w:tr>', flashActHeaderIdx) + 7);
      const actCodeIdx = docXml.indexOf('Activity Code', row2End);
      if (actCodeIdx !== -1) {
        let actCodeTrStart = docXml.lastIndexOf('<w:tr ', actCodeIdx);
        if (actCodeTrStart === -1) actCodeTrStart = docXml.lastIndexOf('<w:tr>', actCodeIdx);
        if (actCodeTrStart !== -1 && actCodeTrStart > row2End) {
          const actRows = this.buildFlashActivitiesTableRows(inspection.items || [], attendedActivities);
          docXml = docXml.substring(0, row2End) + actRows + docXml.substring(actCodeTrStart);
        }
      }

      // Populate NOTES
      const notesLabelIdx = docXml.indexOf('NOTES:');
      if (notesLabelIdx !== -1) {
        const notesTrEnd = docXml.indexOf('</w:tr>', notesLabelIdx) + 7;
        const notesValTrStart = docXml.indexOf('<w:tr', notesTrEnd);
        const notesValTrEnd = docXml.indexOf('</w:tr>', notesValTrStart) + 7;
        if (notesValTrStart !== -1 && notesValTrEnd > notesValTrStart) {
          const acts = (attendedActivities || [])
            .map((a: any) => (a.activityName || '').split('\t')[0].replace(/^P\.O\.\s*item\(s\):?\s*/i, '').trim())
            .filter((n: string) => n.length > 2 && !n.toLowerCase().includes('p.o. item'));
          const uniqueActs = Array.from(new Set(acts));
          const actsStr = uniqueActs.length > 0 ? uniqueActs.join(', ') : 'Inspection and testing';
          const notesText = `${actsStr} was conducted on the offered ${materialSummary}. The test results were found to be acceptable and in compliance with the specified requirements.`;
          const notesRow = `<w:tr w:rsidR="000068D4" w:rsidTr="003815F0"><w:trPr><w:cantSplit/><w:trHeight w:val="852"/><w:jc w:val="center"/></w:trPr><w:tc><w:tcPr><w:tcW w:w="10172" w:type="dxa"/><w:gridSpan w:val="9"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:ind w:left="360" w:right="72"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(notesText)}</w:t></w:r></w:p></w:tc></w:tr>`;
          docXml = docXml.substring(0, notesValTrStart) + notesRow + docXml.substring(notesValTrEnd);
        }
      }

      // Populate CONCERNS
      const concernsLabelIdx = docXml.indexOf('CONCERNS:');
      if (concernsLabelIdx !== -1) {
        const concernsTrEnd = docXml.indexOf('</w:tr>', concernsLabelIdx) + 7;
        const concernsValTrStart = docXml.indexOf('<w:tr', concernsTrEnd);
        const concernsValTrEnd = docXml.indexOf('</w:tr>', concernsValTrStart) + 7;
        if (concernsValTrStart !== -1 && concernsValTrEnd > concernsValTrStart) {
          const concernsText = (inspection.observations || []).length > 0 ? (inspection.observations || []).map((o: any) => o.comments).join('; ') : 'NA';
          const concernsRow = `<w:tr w:rsidR="002903ED" w:rsidTr="003815F0"><w:trPr><w:cantSplit/><w:trHeight w:val="852"/><w:jc w:val="center"/></w:trPr><w:tc><w:tcPr><w:tcW w:w="10172" w:type="dxa"/><w:gridSpan w:val="9"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:ind w:left="360" w:right="72"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(concernsText)}</w:t></w:r></w:p></w:tc></w:tr>`;
          docXml = docXml.substring(0, concernsValTrStart) + concernsRow + docXml.substring(concernsValTrEnd);
        }
      }
    }
    }

    if (!isFlashReport && !isWoodTemplate) {
      // === 4. DYNAMIC SCOPE OF INSPECTION TABLE (Table 9) ===
      const itpHeaderIdx = this.findHeaderIndex(docXml, ['ITP LINE NO.', 'ITP CLAUSE NO.', 'SCOPE OF INSPECTION']);
      if (itpHeaderIdx !== -1) {
        const headerTrEnd = docXml.indexOf('</w:tr>', itpHeaderIdx) + 7;
        const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
        if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
          const dynamicRows = this.buildScopeRowsXml(inspection, attendedActivities);
          docXml = docXml.substring(0, headerTrEnd) + dynamicRows + docXml.substring(innerTableEnd);
        }
      }

      // === 5. EQUIPMENT AND INSTRUMENTATION (Table 10) ===
      const eqIdx = this.findHeaderIndex(docXml, ['EQUIPMENT AND INSTRUMENTATION', 'EQUIPMENT / INSTRUMENTATION', 'CALIBRATION INSTRUMENTS', 'MEASURING INSTRUMENTS']);
      if (eqIdx !== -1) {
        const tblStart = docXml.indexOf('<w:tbl', eqIdx);
        if (tblStart !== -1) {
          const tblEnd = this.findMatchingTableEnd(docXml, tblStart);
          if (tblEnd !== -1 && tblEnd > tblStart) {
            const equipmentTableXml = this.buildEquipmentTableXml(inspection.instruments || []);
            docXml = docXml.substring(0, tblStart) + equipmentTableXml + docXml.substring(tblEnd);
          }
        }
      }

      // === 5.5 INSPECTION DETAILS (Section 6.0) ===
      const inspDetIdx = this.findHeaderIndex(docXml, ['INSPECTION DETAILS', 'DETAILS OF INSPECTION', 'INSPECTION ACTIVITIES DETAILS']);
      if (inspDetIdx !== -1) {
        const tblStart = docXml.indexOf('<w:tbl', inspDetIdx);
        if (tblStart !== -1) {
          const tcStart = docXml.indexOf('<w:tc', tblStart);
          if (tcStart !== -1) {
            const tcTagEnd = docXml.indexOf('>', tcStart);
            let contentStart = tcTagEnd !== -1 ? tcTagEnd + 1 : tcStart + 5;
            const tcPrIdx = docXml.indexOf('<w:tcPr', tcStart);
            if (tcPrIdx !== -1 && tcPrIdx < contentStart + 20) {
              const tcPrEnd = docXml.indexOf('</w:tcPr>', tcPrIdx);
              if (tcPrEnd !== -1) {
                contentStart = tcPrEnd + 9;
              }
            }
            const tcEnd = this.findMatchingCellEnd(docXml, tcStart);
            if (contentStart !== -1 && tcEnd !== -1 && tcEnd > contentStart) {
              const detailsXml = this.buildInspectionDetailsXml(inspection, project, attendedActivities, dateLong, dateStr, itpFullRef);
              docXml = docXml.substring(0, contentStart) + detailsXml + docXml.substring(tcEnd);
            }
          }
        }
      }

      // === 6. DOCUMENTS USED (Table 8) ===
      // Clean old documents and replace with actual RFI & ITP
      const docIdx = this.findHeaderIndex(docXml, ['DOCUMENTS USED', 'REFERENCE DOCUMENTS', 'APPLICABLE DOCUMENTS']);
      if (docIdx !== -1) {
        const tblStart = docXml.indexOf('<w:tbl', docIdx);
        if (tblStart !== -1) {
          const tblEnd = this.findMatchingTableEnd(docXml, tblStart);
          if (tblEnd !== -1 && tblEnd > tblStart) {
            const cleanDocsTable = this.buildDocumentsTableXml(inspection, project, itpNo, itpRev);
            docXml = docXml.substring(0, tblStart) + cleanDocsTable + docXml.substring(tblEnd);
          }
        }
      }
    }

    // === 7. ATTENDEES TABLE ===
    const ktiAttIdx = this.findHeaderIndex(docXml, ['SHOWEN DATE', 'SHOWEN  DATE', 'INSPECTION ATTENDEES']);
    if (ktiAttIdx !== -1) {
      const bannerTrEnd = docXml.indexOf('</w:tr>', ktiAttIdx) + 7;
      const row1End = docXml.indexOf('</w:tr>', bannerTrEnd) + 7;
      const innerTableEnd = docXml.indexOf('</w:tbl>', row1End);
      if (row1End !== -1 && innerTableEnd !== -1 && innerTableEnd > row1End) {
        const attendeeRows = this.buildKtiAttendeesRows(inspection.attendees || [], dateStr);
        docXml = docXml.substring(0, row1End) + attendeeRows + docXml.substring(innerTableEnd);
      }
    } else {
      const flashAttIdx = this.findHeaderIndex(docXml, ['Attendee Name', 'Organization  Name', 'Organization Name', 'Contact Details']);
      if (flashAttIdx !== -1) {
        if (isWoodTemplate) {
          const attRowsData = (inspection.attendees || []).map((a: any) => {
            const nameVal = String(a.name || a.fullName || '');
            const titleVal = String(a.title || a.roleTitle || '');
            const compVal = String(a.company || a.companyName || '');
            const org = compVal ? (a.representedOrg ? `${compVal} (OBO ${a.representedOrg})` : compVal) : String(a.representedOrg || '');
            const contact = [a.email, a.phone].filter(Boolean).join(' / ') || 'NA';
            return [nameVal, titleVal, org, contact];
          }).filter((row: string[]) => row.some(c => c.trim().length > 0));
          if (attRowsData.length === 0 && inspection.inspector?.fullName) {
            const fallbackOrg = String(
              (inspection as any).inspectionAgency ||
              rfiExtracted.inspectionAgency ||
              itpExtracted.inspectionAgency ||
              inspection.inspector.organization ||
              ''
            ).trim();
            attRowsData.push([
              String(inspection.inspector.fullName),
              'Inspection Engineer',
              fallbackOrg || 'NA',
              String((inspection.inspector as any).phone || (inspection.inspector as any).email || 'NA'),
            ]);
          }
          docXml = this.replaceTableDataRowsPreservingTemplate(docXml, flashAttIdx, attRowsData, {
            minDataRows: 1,
            stopAtRowRegex: /MATERIAL\s+READY\s+FOR\s+TEST/i,
          });
        } else {
          const headerTrEnd = docXml.indexOf('</w:tr>', flashAttIdx) + 7;
          const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
          if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
            const attendeeRows = this.buildFlashAttendeesXml(inspection.attendees || [], inspection.inspector, project);
            docXml = docXml.substring(0, headerTrEnd) + attendeeRows + docXml.substring(innerTableEnd);
          }
        }
      } else {
        const attendeeHeaderIdx = this.findHeaderIndex(docXml, ['COMPANY REPRESENTED', 'PERSONS ATTENDING', 'ATTENDEES', 'ATTENDANCE LIST']);
        if (attendeeHeaderIdx !== -1) {
          const headerTrEnd = docXml.indexOf('</w:tr>', attendeeHeaderIdx) + 7;
          const innerTableEnd = docXml.indexOf('</w:tbl>', headerTrEnd);
          if (headerTrEnd !== -1 && innerTableEnd !== -1 && innerTableEnd > headerTrEnd) {
            const attendeeRows = this.buildAttendeesXml(inspection.attendees || []);
            docXml = docXml.substring(0, headerTrEnd) + attendeeRows + docXml.substring(innerTableEnd);
          }
        }
      }
    }

    // === 8. REPAIR & POPULATE PHOTO SECTION ===
    const photos = inspection.photos || [];
    const possiblePhotoHeaders = [
      '13- PHOTOS',
      '13-PHOTOS',
      '13.0 PHOTOGRAPHS',
      '13.0 PHOTOS',
      '13. PHOTOGRAPHS',
      '13. PHOTOS',
      '14. PHOTOS',
      '14. PHOTOGRAPHS',
      '14- PHOTOS',
      '12. PHOTOS',
      '12. PHOTOGRAPHS',
      '12- PHOTOS',
      '15. PHOTOS',
      '15- PHOTOS',
      'DIGITAL PHOTOS this visit',
      'DIGITAL PHOTOS THIS VISIT',
      'DIGITAL PHOTOS',
      'Inspection Photos.',
      'Inspection Photos',
      'INSPECTION PHOTOS',
      'PHOTOGRAPHS',
      'PHOTO SHEET',
      'PHOTOS:',
      'PHOTOS',
      'PHOTO LOG',
      'PHOTO REPORT',
      'PHOTOGRAPHIC RECORD',
      'PHOTOGRAPHIC EVIDENCE',
      'ATTACHMENTS: PHOTOS',
      'ATTACHMENTS - PHOTOS',
      'ATTACHMENT: PHOTOS',
      'PHOTO',
      'PICTURES',
    ];

    let photoHeaderIdx = -1;
    for (const h of possiblePhotoHeaders) {
      let idx = this.findHeaderIndex(docXml, [h]);
      if (idx !== -1) {
        // Ignore matches inside Page 1 Table-of-Contents / Report Checklist (< 30% of doc) if a later section exists
        if (idx < docXml.length * 0.30) {
          const laterIdx = docXml.lastIndexOf(h);
          if (laterIdx > docXml.length * 0.30) {
            idx = laterIdx;
          } else {
            continue;
          }
        }
        photoHeaderIdx = idx;
        break;
      }
    }

    if (photoHeaderIdx !== -1) {
      const containingTblStart = this.findPrecedingTableStart(docXml, photoHeaderIdx);
      let isInsideTable = false;
      let tblStart = -1;
      let tblEnd = -1;

      if (containingTblStart !== -1) {
        const containingTblEnd = this.findMatchingTableEnd(docXml, containingTblStart);
        if (containingTblEnd !== -1 && containingTblEnd > photoHeaderIdx) {
          isInsideTable = true;
          tblStart = containingTblStart;
          tblEnd = containingTblEnd;
        }
      }

      // Check if containing table is merely a 1-row section header banner (e.g. KTI Table 7 or P5-DBN PHOTOS banner)
      let isBannerTable = false;
      if (isInsideTable) {
        const trCount = (docXml.substring(tblStart, tblEnd).match(/<w:tr[\s>]/g) || []).length;
        if (trCount <= 1) {
          isBannerTable = true;
        }
      }

      // For standalone Wood sections (`isUnifiedIrFormat`), when there are 0 photos preserve the template's empty 2x2 photo box untouched
      if (isWoodTemplate && photos.length === 0 && !isInsideTable) {
        // Leave original 13. PHOTOS grid untouched without disturbing MAN-HOURS below it
      } else if (isInsideTable && !isBannerTable) {
        // Multi-row table (e.g. Table 13 in master-template): use direct child rows so nested tables never misalign </w:tr>
        const photoResult = await this.embedUploadedPhotos(zip, photos);
        const tblXml = docXml.substring(tblStart, tblEnd);
        const directRows = this.extractDirectChildRows(tblXml);
        const relPhotoIdx = photoHeaderIdx - tblStart;
        const hdrRowIdx = directRows.findIndex(r => relPhotoIdx >= r.start && relPhotoIdx < r.end);
        const absRow0End = hdrRowIdx !== -1 ? tblStart + directRows[hdrRowIdx].end : (docXml.indexOf('</w:tr>', photoHeaderIdx) + 7);
        const removedSlice = absRow0End > photoHeaderIdx && absRow0End <= tblEnd - 8
          ? docXml.substring(absRow0End, tblEnd - 8)
          : '';
        if (absRow0End > photoHeaderIdx && absRow0End <= tblEnd - 8 && this.hasBalancedWordStructure(removedSlice)) {
          // Ensure outer multi-row table keeps explicit visible black grid borders
          const borderBlock = `<w:tblBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/></w:tblBorders>`;
          let prefixXml = docXml.substring(0, absRow0End);
          const tblPrStart = prefixXml.indexOf('<w:tblPr', tblStart);
          const tblPrEnd = tblPrStart !== -1 ? prefixXml.indexOf('</w:tblPr>', tblPrStart) : -1;
          if (tblPrStart !== -1 && tblPrEnd !== -1 && !prefixXml.substring(tblPrStart, tblPrEnd).includes('<w:tblBorders')) {
            prefixXml = prefixXml.substring(0, tblPrEnd) + borderBlock + prefixXml.substring(tblPrEnd);
          }
          docXml = prefixXml + photoResult.rowsXml + docXml.substring(tblEnd - 8);
        }
      } else {
        const photoResult = await this.embedUploadedPhotos(zip, photos);
        // Standalone photo section (after a 1-row banner table or after a paragraph header like in 03 Appendix03)
        let replaceStart = -1;
        if (isBannerTable) {
          replaceStart = tblEnd;
        } else {
          // Paragraph header: replace starts immediately after this header paragraph
          const pEnd = docXml.indexOf('</w:p>', photoHeaderIdx);
          replaceStart = pEnd !== -1 ? pEnd + 6 : photoHeaderIdx;
        }

        // If replaceStart sits inside an enclosing table cell (e.g. 1-row banner table nested inside an outer cell),
        // clamp replaceEnd strictly inside that cell's closing </w:tc>.
        const enclosingTcStart = this.findPrecedingTagStart(docXml, replaceStart, 'tc');
        const enclosingTcEnd = enclosingTcStart !== -1 ? this.findMatchingCellEnd(docXml, enclosingTcStart) : -1;

        // Determine where photo content ends: look for subsequent major section markers
        const nextMarkers = [
          'MAN-HOURS',
          'Inspection results',
          'KTI Middle East Inspector',
          'Inspector Name',
          'Stamp & Sign',
          'SIGNATURES',
          'CLIENT / COMPANY',
          'Distribution List',
        ];

        let nextSectionStart = -1;
        for (const marker of nextMarkers) {
          const markerIdx = docXml.indexOf(marker, replaceStart);
          if (markerIdx !== -1) {
            const markerTblStart = this.findPrecedingTableStart(docXml, markerIdx);
            let pOpen = markerIdx;
            while (pOpen >= 0) {
              pOpen = docXml.lastIndexOf('<w:p', pOpen - 1);
              if (pOpen === -1) break;
              const ch = docXml.charAt(pOpen + 4);
              if (ch === ' ' || ch === '>') break;
            }
            const candidateStart = (markerTblStart !== -1 && markerTblStart >= replaceStart)
              ? markerTblStart
              : pOpen;
            if (candidateStart !== -1 && candidateStart >= replaceStart) {
              if (nextSectionStart === -1 || candidateStart < nextSectionStart) {
                nextSectionStart = candidateStart;
              }
            }
          }
        }

        // Wood templates (0080/0086) often place old photos at rows 0..N inside the SAME <w:tbl> whose bottom rows hold MAN-HOURS!
        // Strip those leading old photo/caption/spacer rows inside that MAN-HOURS table before inserting our clean bordered photo table.
        if (nextSectionStart !== -1 && docXml.startsWith('<w:tbl', nextSectionStart) && enclosingTcEnd === -1) {
          const mhTblEnd = this.findMatchingTableEnd(docXml, nextSectionStart);
          if (mhTblEnd !== -1) {
            const mhTblXml = docXml.substring(nextSectionStart, mhTblEnd);
            const mhRows = this.extractDirectChildRows(mhTblXml);
            const mhRowIdx = mhRows.findIndex(r =>
              /MAN-HOURS|Inspection results|KTI Middle East Inspector|SIGNATURES/i.test(
                r.xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
              )
            );
            if (mhRowIdx > 0) {
              const leadingXml = mhRows.slice(0, mhRowIdx).map(r => r.xml).join('');
              if (/<w:drawing|<w:pict|Clause|Photo/i.test(leadingXml) || leadingXml.replace(/<[^>]+>/g, '').trim() === '') {
                const keptHeader = mhTblXml.substring(0, mhRows[0].start);
                const keptRows = mhTblXml.substring(mhRows[mhRowIdx].start);
                docXml = docXml.substring(0, nextSectionStart) + keptHeader + keptRows + docXml.substring(mhTblEnd);
              }
            }
          }
        }

        // If no subsequent section marker is found, replace up to enclosing cell end (if any), final <w:sectPr, or </w:body>
        let replaceEnd = nextSectionStart;
        if (enclosingTcEnd !== -1 && enclosingTcEnd >= replaceStart && (replaceEnd === -1 || replaceEnd > enclosingTcEnd)) {
          replaceEnd = enclosingTcEnd;
        }
        if (replaceEnd === -1) {
          const lastSectPr = docXml.lastIndexOf('<w:sectPr');
          if (lastSectPr > replaceStart) {
            replaceEnd = lastSectPr;
          } else {
            const bodyClose = docXml.lastIndexOf('</w:body>');
            replaceEnd = bodyClose !== -1 ? bodyClose : docXml.length;
          }
        }

        // Replace only if the removed slice is structurally balanced (never leave an unclosed <w:tc>/<w:tr>/<w:tbl>)
        if (replaceStart !== -1 && replaceEnd >= replaceStart) {
          const removedSlice = docXml.substring(replaceStart, replaceEnd);
          if (this.hasBalancedWordStructure(removedSlice)) {
            const spacerPara = (replaceEnd < docXml.length && docXml.startsWith('<w:tbl', replaceEnd) && photoResult.hasPhotos)
              ? `<w:p><w:pPr><w:spacing w:before="80" w:after="40"/></w:pPr></w:p>`
              : '';
            docXml = docXml.substring(0, replaceStart) + photoResult.tableXml + spacerPara + docXml.substring(replaceEnd);
          }
        }
      }

      // Ensure DrawingML namespaces are present on <w:document>
      const docTagStart = docXml.indexOf('<w:document');
      if (docTagStart !== -1) {
        const docTagEnd = docXml.indexOf('>', docTagStart);
        let docTag = docXml.substring(docTagStart, docTagEnd);
        if (!docTag.includes('xmlns:a=')) {
          docTag += ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
        }
        if (!docTag.includes('xmlns:pic=')) {
          docTag += ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
        }
        if (!docTag.includes('xmlns:wp=')) {
          docTag += ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';
        }
        if (!docTag.includes('xmlns:r=')) {
          docTag += ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
        }
        docXml = docXml.substring(0, docTagStart) + docTag + docXml.substring(docTagEnd);
      }
    }

    // Strip Wood template author instruction note tables ("REPORTING - GUIDELINES", "INSPECTION GUIDELINE TO TPI INSPECTOR" -> "#This is just guildline")
    if (isWoodTemplate) {
      for (const marker of ['REPORTING - GUIDELINES', 'INSPECTION GUIDELINE TO TPI INSPECTOR']) {
        const gIdx = docXml.indexOf(marker);
        if (gIdx !== -1) {
          const gTblStart = this.findPrecedingTableStart(docXml, gIdx);
          const gTblEnd = gTblStart !== -1 ? this.findMatchingTableEnd(docXml, gTblStart) : -1;
          if (gTblStart !== -1 && gTblEnd !== -1) {
            const gBlock = docXml.substring(gTblStart, gTblEnd);
            if (gBlock.includes('guildline') || gBlock.includes('REPORTING - GUIDELINES') || gBlock.includes('INSPECTION GUIDELINE TO TPI INSPECTOR')) {
              // Also remove immediately preceding trailing empty/page-break paragraphs so no blank last page remains
              let trimStart = gTblStart;
              const prefix = docXml.substring(Math.max(0, gTblStart - 600), gTblStart);
              const trailingEmptyParas = prefix.match(/(?:<w:p\b[^>]*>(?:(?!(?:<w:t\b|<w:drawing\b|<w:pict\b|<\/w:p>))[\s\S])*?<\/w:p>\s*)+$/);
              if (trailingEmptyParas && /<w:br\s+w:type="page"/.test(trailingEmptyParas[0])) {
                trimStart -= trailingEmptyParas[0].length;
              }
              docXml = docXml.substring(0, trimStart) + docXml.substring(gTblEnd);
            }
          }
        }
      }
      docXml = docXml.replace(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?#This is just guildline[\s\S]*?<\/w:p>/g, '');
      // Strip any stray trailing empty/page-break paragraph right before </w:body> or final <w:sectPr>
      docXml = docXml.replace(/(?:<w:p\b[^>]*>(?:(?!(?:<w:t\b|<w:drawing\b|<w:pict\b|<\/w:p>))[\s\S])*?<w:br\s+w:type="page"\s*\/>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>\s*)+(?=<w:sectPr)/g, '');
    }

    // KTI Results & Signature (Table 9 — KTI Flash Report only; never mutate Wood P5-DBN Attendee Name / NCR Date!)
    if (!isWoodTemplate) {
      const ktiResultsIdx = this.findHeaderIndex(docXml, ['Inspection results', 'KTI Middle East Inspector']);
      if (ktiResultsIdx !== -1) {
        docXml = this.setCellValueAfterLabel(docXml, 'Name', inspectorName);
        docXml = this.setCellValueAfterLabel(docXml, 'Date', dateStr);
      }
    }

    // Strip any illegal XML 1.0 control characters copied from source documents before saving
    docXml = stripInvalidXmlChars(docXml);

    // Validate XML integrity to ensure generated document is not corrupted
    const xmlValidation = XMLValidator.validate(docXml);
    if (xmlValidation !== true) {
      console.error('XML Validation Error in generated report:', xmlValidation.err);
      throw new Error(`Generated document XML is invalid: ${xmlValidation.err.msg} at line ${xmlValidation.err.line}, col ${xmlValidation.err.col}`);
    }

    // Save modified document.xml
    zip.file(docXmlPath, docXml);

    // Clean orphaned template sample photos and unreferenced relationships
    await this.cleanOrphanedMedia(zip, docXml);

    // === 9. UPDATE HEADERS & FOOTERS ===
    await this.updateHeadersAndFooters(zip, inspection, project, dateLong, dateStr);
    }

    // 10. Generate output file (.docx is the modern standard Word format supported across all devices)
    const outputFilename = `IR-${inspection.reportNumber}-${Date.now()}.docx`;
    const outputPath = path.join(REPORTS_DIR, outputFilename);
    const outputBuffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    fs.writeFileSync(outputPath, outputBuffer);

    const durationMs = Date.now() - generationStartTime;

    // 11. Archive report version & record generation log entry
    try {
      const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
      const versionCount = await prisma.reportVersion.count({ where: { inspectionId } });
      const snapshotObj = {
        generatedAt: new Date().toISOString(),
        template: tplName,
        requestedTemplate: resolution.requestedName,
        resolvedTemplate: resolution.resolvedName,
        resolvedPath: resolution.resolvedPath,
        resolutionMethod: resolution.resolutionMethod,
        fallbackUsed: resolution.fallbackUsed,
        fallbackReason: resolution.fallbackReason,
        durationMs,
        items: inspection.items?.length || 0,
        activities: attendedActivities.length,
        photos: inspection.photos?.length || 0,
      };

      await prisma.reportVersion.create({
        data: {
          inspectionId,
          versionNumber: versionCount + 1,
          docxStorageKey: outputPath,
          snapshotData: JSON.stringify(snapshotObj),
          generatedById: adminUser?.id || inspection.inspectorId,
        },
      });

      const logEntry: GenerationLogEntry = {
        id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        inspectionId,
        reportNumber: inspection.reportNumber || 'draft',
        projectName: inspection.project?.projectName,
        customerName: inspection.project?.customerName,
        requestedTemplate: resolution.requestedName,
        resolvedTemplate: resolution.resolvedName,
        resolvedPath: resolution.resolvedPath,
        resolutionMethod: resolution.resolutionMethod,
        fallbackUsed: resolution.fallbackUsed,
        fallbackReason: resolution.fallbackReason,
        outputFormat: 'docx',
        outputPath,
        outputFilename,
        outputSizeBytes: outputBuffer.length,
        durationMs,
        itemsCount: inspection.items?.length || 0,
        activitiesCount: attendedActivities.length,
        photosCount: inspection.photos?.length || 0,
        isSuccess: true,
      };
      await this.recordGenerationLog(logEntry);
    } catch { /* non-critical */ }

    return outputPath;
  }

  /**
   * Find table header index with XML-tag tolerance and alternative naming variations
   */
  private findHeaderIndex(docXml: string, possibleHeaders: string[]): number {
    for (const h of possibleHeaders) {
      // 1. Direct index
      let idx = docXml.indexOf(h);
      if (idx !== -1) return idx;

      // 2. Case-insensitive
      const lowerXml = docXml.toLowerCase();
      const lowerH = h.toLowerCase();
      idx = lowerXml.indexOf(lowerH);
      if (idx !== -1) return idx;

      // 3. XML-tag tolerant search (when Word splits letters across runs)
      try {
        const pattern = lowerH
          .split('')
          .map(c => (/\s/.test(c) ? '(?:<[^>]+>|\\s)+' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:<[^>]+>)*'))
          .join('');
        const rx = new RegExp(pattern, 'i');
        const match = rx.exec(docXml);
        if (match) return match.index;
      } catch {}
    }
    return -1;
  }

  /**
   * Set text value in a cell immediately following a label cell, or within the label cell if blank line
   */
  private setCellValueAfterLabel(docXml: string, label: string, newText: string): string {
    if (!newText && newText !== '0') return docXml;
    let labelIdx = docXml.indexOf(label);
    if (labelIdx === -1) {
      const cleanLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
      const match = new RegExp(cleanLabel, 'i').exec(docXml);
      if (match) labelIdx = match.index;
      else {
        try {
          const pattern = label
            .toLowerCase()
            .split('')
            .map(c => (/\s/.test(c) ? '(?:<[^>]+>|\\s)+' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:<[^>]+>)*'))
            .join('');
          const m = new RegExp(pattern, 'i').exec(docXml);
          if (m) labelIdx = m.index;
          else return docXml;
        } catch {
          return docXml;
        }
      }
    }

    const labelTcStart = this.findPrecedingTagStart(docXml, labelIdx, 'tc');
    const labelTcEnd = labelTcStart !== -1 ? this.findMatchingCellEnd(docXml, labelTcStart) : docXml.indexOf('</w:tc>', labelIdx);
    const nextTrEnd = docXml.indexOf('</w:tr>', labelTcEnd !== -1 ? labelTcEnd : labelIdx);
    if (labelTcEnd === -1) return docXml;

    // 1. Check if the cell containing the label has a subsequent paragraph (<w:p>) for the value (like P.O. No)
    const labelPEnd = docXml.indexOf('</w:p>', labelIdx);
    if (labelPEnd !== -1 && labelPEnd < labelTcEnd) {
      const remainingInCell = docXml.substring(labelPEnd + 6, labelTcEnd);
      if (remainingInCell.includes('<w:p') && !remainingInCell.includes('<w:tbl')) {
        const lines = String(newText || '').split(/\r?\n/).filter(l => l.trim().length > 0);
        const paragraphs = lines.length > 0 ? lines.map(line =>
          `<w:p><w:pPr><w:contextualSpacing/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(line)}</w:t></w:r></w:p>`
        ).join('') : `<w:p><w:pPr><w:contextualSpacing/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:t></w:t></w:r></w:p>`;
        const candidate = docXml.substring(0, labelPEnd + 6) + paragraphs + docXml.substring(labelTcEnd);
        return this.hasBalancedWordStructure(candidate) ? candidate : docXml;
      }
    }

    const valTcStart = docXml.indexOf('<w:tc', labelTcEnd + 7);
    const valTcEnd = valTcStart !== -1 ? this.findMatchingCellEnd(docXml, valTcStart) : -1;

    // If next cell is on the SAME row
    if (valTcStart !== -1 && valTcEnd !== -1 && (nextTrEnd === -1 || valTcStart < nextTrEnd)) {
      const valCellXml = docXml.substring(valTcStart, valTcEnd);
      // Ensure the next cell is NOT another label (e.g. "Change No:", "Requisition No:", "P.O. Status:")
      const isAnotherLabel = /<w:t[^>]*>\s*(Change No:|Requisition No:|P\.O\. Status:|Phone:|Date|E-Mail|Primary Contact)/i.test(valCellXml);
      if (!isAnotherLabel && !valCellXml.includes('<w:tbl')) {
        const pStart = valCellXml.search(/<w:p[\s>]/);
        const pEnd = valCellXml.lastIndexOf('</w:p>') + 6;
        if (pStart !== -1 && pEnd > pStart) {
          const lines = String(newText || '').split(/\r?\n/).filter(l => l.trim().length > 0);
          const paragraphs = lines.length > 0 ? lines.map(line =>
            `<w:p><w:pPr><w:contextualSpacing/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(line)}</w:t></w:r></w:p>`
          ).join('') : `<w:p><w:pPr><w:contextualSpacing/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:t></w:t></w:r></w:p>`;

          const updatedCellXml = valCellXml.substring(0, pStart) + paragraphs + valCellXml.substring(pEnd);
          const candidate = docXml.substring(0, valTcStart) + updatedCellXml + docXml.substring(valTcEnd);
          return this.hasBalancedWordStructure(candidate) ? candidate : docXml;
        }
      } else if (isAnotherLabel) {
        // Next cell is another label; insert the value as a new paragraph inside the current cell
        const newPara = `<w:p><w:pPr><w:contextualSpacing/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(newText)}</w:t></w:r></w:p>`;
        const candidate = docXml.substring(0, labelTcEnd) + newPara + docXml.substring(labelTcEnd);
        return this.hasBalancedWordStructure(candidate) ? candidate : docXml;
      }
    } else {
      // In-cell label & value (same cell): append value to the cell's last paragraph
      const cellStart = labelTcStart;
      if (cellStart !== -1 && labelTcEnd > cellStart) {
        const cellXml = docXml.substring(cellStart, labelTcEnd);
        const lastP = cellXml.lastIndexOf('</w:p>');
        if (lastP !== -1) {
          const insertRun = `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve"> ${escapeXml(String(newText || ''))}</w:t></w:r>`;
          const updatedCell = cellXml.substring(0, lastP) + insertRun + cellXml.substring(lastP);
          const candidate = docXml.substring(0, cellStart) + updatedCell + docXml.substring(labelTcEnd);
          return this.hasBalancedWordStructure(candidate) ? candidate : docXml;
        }
      }
    }

    return docXml;
  }

  /**
   * Find the truly enclosing <w:tbl, <w:tr, or <w:tc opening tag start preceding `pos` (tracking nested open/close depth).
   * Returns -1 if `pos` is outside all such elements.
   */
  private findPrecedingTagStart(docXml: string, pos: number, tagName: 'tbl' | 'tr' | 'tc'): number {
    const openRe = tagName === 'tbl' ? /<w:tbl[\s>]/g : tagName === 'tr' ? /<w:tr[\s>]/g : /<w:tc[\s>]/g;
    const closeRe = tagName === 'tbl' ? /<\/w:tbl>/g : tagName === 'tr' ? /<\/w:tr>/g : /<\/w:tc>/g;
    const events: { index: number; isOpen: boolean }[] = [];
    let m;
    while ((m = openRe.exec(docXml)) !== null) {
      if (m.index >= pos) break;
      events.push({ index: m.index, isOpen: true });
    }
    while ((m = closeRe.exec(docXml)) !== null) {
      if (m.index >= pos) break;
      events.push({ index: m.index, isOpen: false });
    }
    events.sort((a, b) => a.index - b.index);
    const stack: number[] = [];
    for (const ev of events) {
      if (ev.isOpen) stack.push(ev.index);
      else if (stack.length > 0) stack.pop();
    }
    return stack.length > 0 ? stack[stack.length - 1] : -1;
  }

  private hasBalancedWordStructure(slice: string): boolean {
    const tokenRe = /<(\/)?w:(tbl|tr|tc)([\s>])/g;
    const stack: ('tbl' | 'tr' | 'tc')[] = [];
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(slice)) !== null) {
      const isClose = m[1] === '/';
      const tag = m[2] as 'tbl' | 'tr' | 'tc';
      if (!isClose) {
        stack.push(tag);
      } else {
        if (stack.length === 0 || stack[stack.length - 1] !== tag) {
          return false;
        }
        stack.pop();
      }
    }
    return stack.length === 0;
  }

  /**
   * Find enclosing table start <w:tbl containing a given character position (respecting nested tables)
   */
  private findPrecedingTableStart(docXml: string, pos: number): number {
    return this.findPrecedingTagStart(docXml, pos, 'tbl');
  }

  /**
   * Find matching closing </w:tbl> tag for a table starting at tblStart, taking nested tables into account
   */
  private findMatchingTableEnd(docXml: string, tblStart: number): number {
    let depth = 1;
    let pos = tblStart + 6;
    const tblRegex = /<(\/)?w:tbl([\s>])/g;
    tblRegex.lastIndex = pos;

    let match;
    while ((match = tblRegex.exec(docXml)) !== null) {
      const isClose = match[1] === '/';
      if (isClose) {
        depth--;
        if (depth === 0) {
          return match.index + match[0].length;
        }
      } else {
        depth++;
      }
    }
    return -1;
  }

  /**
   * Find matching closing </w:tc> tag for a table cell starting at tcStart, taking nested tables/cells into account.
   * Returns the index where </w:tc> begins.
   */
  private findMatchingCellEnd(docXml: string, tcStart: number): number {
    let depth = 1;
    let pos = tcStart + 5;
    const tcRegex = /<(\/)?w:tc([\s>])/g;
    tcRegex.lastIndex = pos;

    let match;
    while ((match = tcRegex.exec(docXml)) !== null) {
      const isClose = match[1] === '/';
      if (isClose) {
        depth--;
        if (depth === 0) {
          return match.index;
        }
      } else {
        depth++;
      }
    }
    return -1;
  }

  /**
   * Set text value in the cell immediately following a label cell in a table
   */
  private setCellValueInNextCell(docXml: string, possibleHeaders: string[], newText: string): string {
    if (!newText && newText !== '0') return docXml;
    const labelIdx = this.findHeaderIndex(docXml, possibleHeaders);
    if (labelIdx === -1) return docXml;

    const labelTcStart = this.findPrecedingTagStart(docXml, labelIdx, 'tc');
    const labelTcEnd = labelTcStart !== -1 ? this.findMatchingCellEnd(docXml, labelTcStart) : docXml.indexOf('</w:tc>', labelIdx);
    if (labelTcEnd === -1) return docXml;

    const nextTcStart = docXml.indexOf('<w:tc', labelTcEnd + 7);
    const nextTcEnd = nextTcStart !== -1 ? this.findMatchingCellEnd(docXml, nextTcStart) : -1;
    if (nextTcStart === -1 || nextTcEnd === -1) return docXml;

    const cellXml = docXml.substring(nextTcStart, nextTcEnd);
    const tcOpenMatch = cellXml.match(/^<w:tc(?:\s[^>]*)?>/);
    const tcOpen = tcOpenMatch ? tcOpenMatch[0] : '<w:tc>';
    const tcPrEnd = cellXml.indexOf('</w:tcPr>');
    const tcPr = tcPrEnd !== -1 ? cellXml.substring(0, tcPrEnd + 9) : `${tcOpen}<w:tcPr><w:vAlign w:val="center"/></w:tcPr>`;

    const lines = String(newText || '').split(/\r?\n/).filter(l => l.trim().length > 0);
    const newParas = (lines.length > 0 ? lines : ['']).map(line =>
      `<w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(line)}</w:t></w:r></w:p>`
    ).join('');

    const updatedCell = tcPr + newParas;
    const candidate = docXml.substring(0, nextTcStart) + updatedCell + docXml.substring(nextTcEnd);
    return this.hasBalancedWordStructure(candidate) ? candidate : docXml;
  }

  /**
   * Check whether a summary narrative was a basic deterministic boilerplate draft
   * (so AI-enriched narratives with specific report numbers, pressures, or gauges are preserved).
   */
  public isAutoSynthesizedSummary(text?: string | null): boolean {
    if (!text) return false;
    const t = text.trim();
    if (!/^conducted\s+below\b/i.test(t)) return false;
    const hasRichEvidence = /\b(?:report\s*no|bar\s*g|kg\/cm|cal(?:ibration)?\s*due|gauge|s\/n|holding\s*(?:time|duration)|psig|mpa)\b/i.test(t);
    return !hasRichEvidence;
  }

  /**
   * Resolve summary narrative for report generation.
   * Respects manually authored custom narratives, but refreshes stale auto-generated
   * narratives (e.g. legacy 3.11/3.13/3.14 placeholders or unselected ITP clauses).
   */
  private resolveSummaryNarrative(
    inspection: any,
    project: any,
    itpFullRef?: string,
    attendedActivities?: any[]
  ): string {
    const raw = (inspection?.summaryNarrative || '').trim();
    if (raw.length <= 10) {
      return this.synthesizeInspectionSummary(inspection, project, itpFullRef);
    }

    if (/^conducted\s+below\b/i.test(raw)) {
      const normalizeClause = (c: string) =>
        (c || '').trim().replace(/^sl\s*(?:no\.?)?\s*/i, '').replace(/^clause\s*/i, '').toLowerCase();

      const narrativeClauses = [...raw.matchAll(/ITP\s+SL\s+No\s+([^\s–-]+)/gi)].map(m => normalizeClause(m[1]));
      const activeList = (attendedActivities && attendedActivities.length > 0)
        ? attendedActivities
        : (inspection?.activities || []);
      const activeClauses = activeList
        .map((a: any) => normalizeClause(a.clauseNumber || ''))
        .filter(Boolean);

      if (activeClauses.length > 0) {
        const activeSet = new Set(activeClauses);
        const narrativeSet = new Set(narrativeClauses);
        const hasUnselectedClause = narrativeClauses.some(c => !activeSet.has(c));
        const missingSelectedClause = activeClauses.some(c => !narrativeSet.has(c));
        if (narrativeClauses.length === 0 || hasUnselectedClause || missingSelectedClause) {
          return this.synthesizeInspectionSummary(inspection, project, itpFullRef);
        }
      } else if (narrativeClauses.some(c => c === '3.11' || c === '3.13' || c === '3.14')) {
        return this.synthesizeInspectionSummary(inspection, project, itpFullRef);
      }
    }

    return raw;
  }

  /**
   * Synthesize rich engineering narrative for report summary.
   * Format:
   * Conducted below activities as per the ITP
   *                 1. <Equipment/System Name>
   * •	ITP  SL No <Clause> – <Activity Name>
   *  <Detailed technical verification citing standards and acceptance criteria>
   */
  public synthesizeInspectionSummary(inspection: any, project: any, itpFullRef?: string): string {
    // 1. Determine equipment / system description
    let equipName = '';
    const mainItem = (inspection?.items || []).find((i: any) => i.itemName || i.description || i.tagNumber);
    if (mainItem) {
      equipName = mainItem.itemName || mainItem.description || mainItem.tagNumber || '';
    }
    if (!equipName && inspection?.materialDescription) {
      equipName = String(inspection.materialDescription)
        .replace(/^FAT\s+for\s+/i, '')
        .replace(/^Inspection\s+of\s+/i, '')
        .replace(/\s*\(Package\s*\d+\)/i, '')
        .trim();
    }
    if (!equipName && project?.projectName) {
      equipName = project.projectName;
    }
    if (!equipName) {
      equipName = 'Inspected Equipment / Materials';
    }

    // 2. Attended / witnessed activities (prefer selected/evaluated activities, fallback only to this inspection's offered activities)
    let acts = (inspection?.activities || []).filter((a: any) => {
      const result = (inspection?.results || []).find((r: any) => r.activityId === a.id);
      const st = (a.status || '').toUpperCase();
      return st === 'ACCEPTABLE' || st === 'ACCEPTED' || st === 'SATISFACTORY' ||
             st === 'PASSED' || st === 'COMPLETED' || st === 'NOT_ACCEPTABLE' ||
             st === 'ON_HOLD' || (result && result.status !== 'PENDING');
    });
    if (acts.length === 0) {
      acts = (inspection?.activities || []).filter((a: any) => a.activityName && a.activityName.trim().length > 1);
    }

    if (acts.length === 0) {
      const inspTypeLabel = (inspection?.inspectionType || 'Inspection').trim();
      return [
        'Conducted below activities as per the ITP',
        `                1. ${equipName}`,
        ` ${inspTypeLabel} was conducted for ${equipName} in accordance with the approved ITP${itpFullRef ? ` (${itpFullRef})` : ''} and project specifications.`,
      ].join('\n');
    }

    const lines: string[] = [
      'Conducted below activities as per the ITP',
      `                1. ${equipName}`,
    ];

    for (const a of acts) {
      const rawClause = (a.clauseNumber || '').trim().replace(/^sl\s*(?:no\.?)?\s*/i, '').replace(/^clause\s*/i, '');
      const clauseStr = rawClause || 'ITP Clause';
      const cleanName = (a.activityName || '')
        .split('\t')[0]
        .replace(/^P\.O\.\s*item\(s\):?\s*/i, '')
        .trim();
      const result = (inspection?.results || []).find((r: any) => r.activityId === a.id);
      const effectiveStatus = (result?.status || a.status || 'ACCEPTABLE').toUpperCase();
      const bulletTitle = `•\tITP  SL No ${clauseStr} – ${cleanName}`;

      let narrative = '';
      if (result?.remarks && result.remarks.trim().length > 3) {
        narrative = result.remarks.trim();
        const extraParams: string[] = [];
        if (result.testMedium && !narrative.toLowerCase().includes(String(result.testMedium).toLowerCase())) {
          extraParams.push(`Test Medium: ${result.testMedium}`);
        }
        if (result.testPressure != null && !narrative.includes(String(result.testPressure))) {
          extraParams.push(`Test Pressure: ${result.testPressure} ${result.pressureUnit || 'kg/cm²'}`);
        }
        if (extraParams.length > 0) {
          narrative = `${narrative} (${extraParams.join(', ')}).`;
        }
      } else {
        narrative = this.generateActivityNarrative(cleanName, clauseStr, equipName, effectiveStatus);
      }

      lines.push(bulletTitle);
      lines.push(` ${narrative}`);
    }

    // Append concise bullets for items notified but not offered during this visit (presentedQty === 0)
    const omittedItems = (inspection?.items || []).filter((i: any) => i.presentedQty === 0);
    if (omittedItems.length > 0) {
      const seenTags = new Set<string>();
      for (const item of omittedItems) {
        const tag = String(item.tagNumber || item.materialCode || item.itemName || '').trim();
        const serial = String(item.serialNumber || item.serialNo || item.heatNumber || '').trim();
        const label = serial && !tag.toLowerCase().includes(serial.toLowerCase())
          ? `${tag}, Heat no ${serial}`
          : tag;
        if (label && !seenTags.has(label.toLowerCase())) {
          seenTags.add(label.toLowerCase());
          lines.push(`•\tTag:- ${label}:- Not offered`);
        }
      }
    }

    return lines.join('\n');
  }

  /**
   * Generate technical verification narrative for an inspection activity citing ASME/API/ISO standards
   */
  private generateActivityNarrative(activityName: string, clauseNumber: string, equipmentName: string, status: string = 'ACCEPTABLE'): string {
    const actLower = (activityName || '').toLowerCase();
    const stUpper = (status || 'ACCEPTABLE').toUpperCase();
    const isRejected = stUpper === 'NOT_ACCEPTABLE' || stUpper === 'REJECTED';
    const isOnHold = stUpper === 'ON_HOLD';
    const outcomeText = isRejected
      ? 'found not acceptable (refer to non-conformance / observations).'
      : isOnHold
      ? 'placed on hold pending resolution.'
      : 'found acceptable.';

    // Loose ship items / spares / special tools
    if (actLower.includes('loose ship') || actLower.includes('spare') || actLower.includes('special tool')) {
      return `Verification of ${activityName} was carried out against the approved packing list, Bill of Materials (BOM), and PO/ITP requirements. Quantities, part numbers, preservation, and tagging were checked and ${outcomeText}`;
    }

    // Release note / final release before shipment
    if (actLower.includes('release note') || actLower.includes('before shipment') || actLower.includes('final release') || actLower.includes('dispatch')) {
      return `Final inspection and review of quality dossier, fabrication/test records, and release documentation for ${activityName} were completed in accordance with approved ITP clause ${clauseNumber || 'requirements'} and client/project release requirements, and ${outcomeText}`;
    }

    // Visual Testing / Inspection
    if (actLower.includes('visual') || actLower.includes('vt') || actLower.includes('appearance')) {
      const subject = actLower.includes('pipe') ? 'interconnecting pipes' : (equipmentName ? `${equipmentName.toLowerCase()} and interconnecting piping` : 'interconnecting pipes');
      return `Visual inspection of ${subject} was completed. The inspection report was reviewed, and the results were found acceptable in accordance with ASME B31.3, the applicable project specification, approved documents, and the applicable material requisition requirements.`;
    }

    // Cleanliness Inspection
    if (actLower.includes('cleanliness') || actLower.includes('cleaning') || actLower.includes('flushing')) {
      return `The cleanliness inspection was completed before piping assembly. The inspected pipe interiors and components were found free from foreign materials, corrosion products, and mill scale in accordance with the applicable project specification.`;
    }

    // Positive Material Identification (PMI)
    if (actLower.includes('pmi') || actLower.includes('positive material')) {
      return `Positive Material Identification (PMI) was performed on the applicable pipes, flanges, fittings, plates, tubing, and weld joints. The results were verified against the specified material grades and applicable PMI requirements, and found acceptable.`;
    }

    // Dynamic Balancing / Impeller Balancing
    if (actLower.includes('balanc')) {
      return `Dynamic balancing of the rotating / impeller assembly was witnessed. Vibration amplitudes and unbalance levels were recorded and verified to be within the allowable residual unbalance tolerances in accordance with applicable project standards, and ${outcomeText}`;
    }

    // Hydrostatic / Pressure Testing
    if (actLower.includes('hydro') || actLower.includes('leak') || actLower.includes('pressure test')) {
      return `Hydrostatic / pressure test was witnessed at the specified test pressure and held for the required duration. No evidence of leakage, pressure drop, or permanent deformation was observed, and results were ${outcomeText}`;
    }

    // Performance Test
    if (actLower.includes('performance')) {
      return `Equipment performance testing was witnessed. Operating parameters were verified against the approved data sheets and test procedure, and ${outcomeText}`;
    }

    // Vibration Test
    if (actLower.includes('vibration')) {
      return `Vibration testing and FFT spectrum measurements were witnessed during mechanical running. Vibration amplitudes and overall velocities across all measurement axes were verified within allowable limits and found acceptable.`;
    }

    // Noise / Sound Test
    if (actLower.includes('noise') || actLower.includes('sound')) {
      return `Noise level measurements were conducted during continuous operation. Sound pressure levels recorded at the specified measurement perimeter complied with project limits and were found acceptable.`;
    }

    // NPSH Test
    if (actLower.includes('npsh') || actLower.includes('suction head')) {
      return `Net Positive Suction Head (NPSH) test was witnessed. The 3% head drop / NPSHr curve was verified against the approved data sheets and found acceptable.`;
    }

    // Mechanical Run Test
    if (actLower.includes('mechanical run') || actLower.includes('run test')) {
      return `Mechanical running test was witnessed for the full continuous operating duration. Bearing temperatures, seal performance, and mechanical integrity were monitored and found acceptable.`;
    }

    // Liquid Penetrant (PT / DPT)
    if (actLower.includes('penetrant') || actLower.includes('dye') || actLower.includes('pt') || actLower.includes('dpt')) {
      return `Liquid penetrant examination (PT) was witnessed on the specified weld joints and machined surfaces. No linear or unacceptable rounded indications were observed, and results were found acceptable in accordance with ASME Section V Article 6 and ASME Section VIII.`;
    }

    // Magnetic Particle (MT / MPI)
    if (actLower.includes('magnetic') || actLower.includes('mt') || actLower.includes('mpi')) {
      return `Magnetic particle testing was carried out using the yoke technique. Inspection areas were examined and found free from relevant cracks, seams, and surface defects in accordance with ASME Section V Article 7.`;
    }

    // Ultrasonic Testing (UT)
    if (actLower.includes('ultrasonic') || actLower.includes('ut')) {
      return `Ultrasonic examination was performed on base materials and welds. Scanning revealed no planar or volumetric defects exceeding acceptance criteria in accordance with ASME Section V Article 4.`;
    }

    // Radiographic Testing (RT)
    if (actLower.includes('radiograph') || actLower.includes('rt') || actLower.includes('x-ray')) {
      return `Radiographic examination reports and films were reviewed. Sensitivity and density were verified, and weld quality was found acceptable in accordance with ASME Section VIII / ASME B31.3.`;
    }

    // Hardness Test
    if (actLower.includes('hardness')) {
      return `Hardness measurements were performed on weld metal, base metal, and heat-affected zone (HAZ). All values were within the maximum allowable limits per NACE MR0175 / ISO 15156 and found acceptable.`;
    }

    // Painting / Coating / Blasting
    if (actLower.includes('paint') || actLower.includes('coating') || actLower.includes('blast')) {
      return `Surface preparation, surface profile, and dry film thickness (DFT) measurements were verified. Coating application and adhesion were found acceptable in accordance with the approved coating specification.`;
    }

    // Dimensional Inspection
    if (actLower.includes('dimension')) {
      return `Dimensional verification was performed in accordance with approved fabrication drawings. All critical dimensions and tolerances were found acceptable.`;
    }

    // Default general narrative
    return `Inspection and testing for ${activityName} were carried out in accordance with approved ITP clause ${clauseNumber || 'requirements'}, applicable project specifications, and referenced standards. The results were verified and ${outcomeText}`;
  }

  /**
   * Build 4-column Flash Report attendees table rows
   */
  private buildFlashAttendeesXml(attendees: any[], inspector?: any, project?: any): string {
    let listToRender = (attendees && attendees.length > 0) ? [...attendees] : [];

    const blankRow = `<w:tr w:rsidR="00716511" w:rsidTr="00EB3EEF">
  <w:trPr><w:trHeight w:val="340"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="2615" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2479" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3040" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2053" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
</w:tr>`;

    const rows = listToRender.map(a => {
      const nameVal = a.name || a.fullName || '';
      const titleVal = a.title || a.roleTitle || '';
      const compVal = a.company || a.companyName || '';
      const org = compVal ? (a.representedOrg ? `${escapeXml(compVal)} (OBO ${escapeXml(a.representedOrg)})` : escapeXml(compVal)) : (escapeXml(a.representedOrg || ''));
      const contact = [a.email, a.phone].filter(Boolean).join(' / ') || 'NA';

      return `<w:tr w:rsidR="00716511" w:rsidTr="00EB3EEF">
  <w:trPr><w:trHeight w:val="340"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="2615" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(nameVal)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2479" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(titleVal)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3040" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${org}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2053" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(contact)}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    });

    if (rows.length === 0) {
      rows.push(blankRow);
    }
    return rows.join('\n');
  }

  /**
   * Build Details of Item Visit table rows in Table 2 for Flash Report formats
   */
  private buildTable2ItemRows(items: any[]): string {
    const offeredItems = (items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
    const listToRender = offeredItems.length > 0 ? offeredItems : (items || []);
    if (listToRender.length === 0) {
      return '';
    }

    return listToRender.map((item, idx) => {
      const poItem = escapeXml(item.poItemNo || `'${idx + 1}`);
      const tag = escapeXml(item.tagNumber || `Item-${idx + 1}`);
      const desc = escapeXml(item.itemName || item.itemDescription || 'Material');
      const ordered = String(item.orderedQty ?? 1);
      const presented = String(item.presentedQty ?? item.orderedQty ?? 1);
      const acceptedThisVisit = String(item.acceptedThisVisit ?? item.presentedQty ?? presented);
      const acceptedToDate = String(item.acceptedToDate ?? item.acceptedThisVisit ?? acceptedThisVisit);

      return `<w:tr w:rsidR="00737F9A" w:rsidTr="00BA3CA3">
  <w:trPr><w:cantSplit/><w:trHeight w:val="450"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1145" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${poItem}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1701" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr><w:t>${tag}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2835" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1441" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${ordered}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1275" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${presented}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1134" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${acceptedThisVisit}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1269" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${acceptedToDate}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    }).join('\n');
  }

  /**
   * Build KTI Flash Inspection Report (FIR) Table 4 rows: DETAILS OF INSPECTED ITEMS THIS VISIT
   * Columns: PO/WO Item № /Sr.no (407 pct) | Quantity (472 pct) | Description (2972 pct) | Item Unique Identification (1149 pct)
   */
  private buildKtiInspectedItemsRows(items: any[]): string {
    const offered = (items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
    const list = offered.length > 0 ? offered : (items || []);
    if (list.length === 0) {
      return `<w:tr><w:trPr><w:jc w:val="center"/></w:trPr>
        <w:tc><w:tcPr><w:tcW w:w="407" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>01</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="472" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>-</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="2972" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>Items offered for inspection</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="1149" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>-</w:t></w:r></w:p></w:tc>
      </w:tr>`;
    }

    return list.map((item: any, idx: number) => {
      const itemNo = item.itemNumber || String(idx + 1).padStart(2, '0');
      const qty = item.presentedQty ?? item.quantity ?? 1;
      const desc = item.description || item.itemName || item.itemTag || 'Item';
      const idParts = [
        item.batchNo ? `Batch NO: ${item.batchNo}` : '',
        item.heatNumber ? `HEAT NO: ${item.heatNumber}` : '',
        item.serialNumber ? `S/N: ${item.serialNumber}` : '',
        item.materialGrade ? `Grade: ${item.materialGrade}` : '',
        item.tagNumber ? `Tag: ${item.tagNumber}` : ''
      ].filter(Boolean);
      const idText = idParts.length > 0 ? idParts.join('\n') : (item.itemTag || '-');
      const idParas = idText.split('\n').map(l =>
        `<w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(l)}</w:t></w:r></w:p>`
      ).join('');

      return `<w:tr><w:trPr><w:jc w:val="center"/></w:trPr>
        <w:tc><w:tcPr><w:tcW w:w="407" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(itemNo)}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="472" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(String(qty))}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="2972" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t xml:space="preserve">${escapeXml(desc)}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="1149" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr>${idParas}</w:tc>
      </w:tr>`;
    }).join('\n');
  }

  /**
   * Build KTI Flash Inspection Report (FIR) Table 3 rows: INSPECTION ATTENDEES
   * Columns: NAME (1149 pct) | POSITION (1419 pct) | COMPANY (1554 pct) | SHOWEN DATE (878 pct)
   */
  private buildKtiAttendeesRows(attendees: any[], dateStr: string): string {
    const list = (attendees || []).filter((a: any) => a.name && a.name.trim().length > 0);
    if (list.length === 0) {
      return `<w:tr><w:trPr><w:jc w:val="center"/></w:trPr>
        <w:tc><w:tcPr><w:tcW w:w="1149" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>As per attendance register</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="1419" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>Inspector</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="1554" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>-</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="878" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/></w:rPr></w:pPr><w:r><w:t>${escapeXml(dateStr)}</w:t></w:r></w:p></w:tc>
      </w:tr>`;
    }

    return list.map((att: any) => {
      const name = att.name || '';
      const position = att.position || att.title || 'Inspector';
      const company = att.company || att.organization || '';
      const companyFormatted = company ? (company.startsWith('OBO') ? company : `OBO (${company})`) : '-';
      const attDate = att.date ? new Date(att.date).toLocaleDateString('en-GB') : dateStr;

      return `<w:tr><w:trPr><w:jc w:val="center"/></w:trPr>
        <w:tc><w:tcPr><w:tcW w:w="1149" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(name)}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="1419" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(position)}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="1554" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(companyFormatted)}</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="878" w:type="pct"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t>${escapeXml(attDate)}</w:t></w:r></w:p></w:tc>
      </w:tr>`;
    }).join('\n');
  }

  /**
   * Build 7-column Flash Report activities/results dynamic rows (KTI / FIR format)
   * Columns: Item No | Tag Nº | Description | Qty. | Activities | Accept | Reject
   */
  private buildFlash7ColTableRows(items: any[], activities: any[]): string {
    const offeredItems = (items || []).filter((i: any) => i.presentedQty > 0);
    const listToRender = offeredItems.length > 0 ? offeredItems : (items || []);

    const actEntries: string[] = [];
    for (const act of (activities || [])) {
      const clause = (act.clauseNumber || '').replace(',', '.').trim();
      const rawName = (act.activityName || '')
        .split('\t')[0]
        .replace(/^P\.O\.\s*item\(s\):?\s*/i, '')
        .trim();
      if (!rawName || rawName.length < 3 || rawName.toLowerCase().includes('p.o. item')) continue;

      let code = '';
      const lower = rawName.toLowerCase();
      if (/pmi|positive material/i.test(lower)) code = 'PMI';
      else if (/visual/i.test(lower)) code = 'VI';
      else if (/dimens/i.test(lower)) code = 'D';
      else if (/hydro|pressure|leak/i.test(lower)) code = 'HT';
      else if (/paint|dft|coating/i.test(lower)) code = 'P';
      else if (/final/i.test(lower)) code = 'F';
      else if (/cert|document/i.test(lower)) code = 'R';
      else if (/magnet|residual/i.test(lower)) code = 'MP';
      else if (/balanc/i.test(lower)) code = 'Balancing';
      else if (/hard/i.test(lower)) code = 'HDT';
      else if (/ultra/i.test(lower)) code = 'UT';
      else if (/penetr/i.test(lower)) code = 'PT';

      if (clause && !clause.includes('.2026') && !clause.startsWith('Scope-') && !clause.startsWith('Act-')) {
        actEntries.push(code ? `${clause} (${code})` : `${clause} (${rawName.substring(0, 20)})`);
      } else {
        actEntries.push(code || rawName.substring(0, 25));
      }
    }
    const actCodesStr = Array.from(new Set(actEntries)).join(', ') || 'Inspection as per ITP';

    return listToRender.map((item: any, idx: number) => {
      const tag = item.tagNumber || item.jobNo || item.serialNumber || `Item-${idx + 1}`;
      const desc = item.itemName || item.valveSeries || item.description || '';
      const qty = String(item.presentedQty || item.totalQty || '1');

      return `<w:tr w:rsidR="007937EA" w:rsidTr="008030D9">
  <w:tblPrEx><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPrEx>
  <w:trPr><w:cantSplit/><w:trHeight w:val="432"/><w:jc w:val="center"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1043" w:type="dxa"/><w:tcBorders><w:left w:val="single" w:sz="12" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${idx + 1}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="991" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(tag)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3150" w:type="dxa"/><w:gridSpan w:val="2"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(desc)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="668" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(qty)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1710" w:type="dxa"/><w:gridSpan w:val="2"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(actCodesStr)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1350" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(qty)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1260" w:type="dxa"/><w:tcBorders><w:right w:val="single" w:sz="12" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:t></w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    }).join('\n');
  }

  /**
   * Build Flash Report Table 4 activities/results dynamic rows
   */
  private buildFlashActivitiesTableRows(items: any[], activities: any[]): string {
    const offeredItems = (items || []).filter((i: any) => i.presentedQty > 0);
    const listToRender = offeredItems.length > 0 ? offeredItems : (items || []);

    const actEntries: string[] = [];
    for (const act of (activities || [])) {
      const clause = (act.clauseNumber || '').replace(',', '.').trim();
      const rawName = (act.activityName || '')
        .split('\t')[0]
        .replace(/^P\.O\.\s*item\(s\):?\s*/i, '')
        .trim();
      if (!rawName || rawName.length < 3 || rawName.toLowerCase().includes('p.o. item')) continue;

      let code = '';
      const lower = rawName.toLowerCase();
      if (/pmi|positive material/i.test(lower)) code = 'PMI';
      else if (/visual/i.test(lower)) code = 'VI';
      else if (/dimens/i.test(lower)) code = 'D';
      else if (/hydro|pressure|leak/i.test(lower)) code = 'HT';
      else if (/paint|dft|coating/i.test(lower)) code = 'P';
      else if (/final/i.test(lower)) code = 'F';
      else if (/cert|document/i.test(lower)) code = 'R';
      else if (/magnet|residual/i.test(lower)) code = 'MP';
      else if (/balanc/i.test(lower)) code = 'Balancing';
      else if (/over\s*speed/i.test(lower)) code = 'Overspeed';
      else if (/hard/i.test(lower)) code = 'HDT';
      else if (/ultra/i.test(lower)) code = 'UT';
      else if (/penetr/i.test(lower)) code = 'PT';

      if (clause && !clause.includes('.2026') && !clause.startsWith('Scope-') && !clause.startsWith('Act-')) {
        actEntries.push(code ? `${clause} (${code})` : `${clause} (${rawName.substring(0, 20)})`);
      } else {
        actEntries.push(code || rawName.substring(0, 25));
      }
    }
    const actCodesStr = Array.from(new Set(actEntries)).join(', ') || 'Inspection as per ITP';

    const blankRow = `<w:tr w:rsidR="00B77D49" w:rsidTr="008030D9">
  <w:tblPrEx><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPrEx>
  <w:trPr><w:cantSplit/><w:trHeight w:val="432"/><w:jc w:val="center"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1043" w:type="dxa"/><w:tcBorders><w:left w:val="single" w:sz="12" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="991" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3150" w:type="dxa"/><w:gridSpan w:val="2"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="668" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1710" w:type="dxa"/><w:gridSpan w:val="2"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1350" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1260" w:type="dxa"/><w:tcBorders><w:right w:val="single" w:sz="12" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
</w:tr>`;

    const rows = listToRender.map((item, idx) => {
      const poItem = escapeXml(item.poItemNo || `'${idx + 1}`);
      const tag = escapeXml(item.tagNumber || `Item-${idx + 1}`);
      const desc = escapeXml(item.itemName || item.itemDescription || '');
      const qty = String(item.presentedQty || item.orderedQty || 1);
      const accept = String(item.acceptedThisVisit || item.presentedQty || qty);
      const reject = '-';

      return `<w:tr w:rsidR="00B77D49" w:rsidTr="008030D9">
  <w:tblPrEx><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPrEx>
  <w:trPr><w:cantSplit/><w:trHeight w:val="432"/><w:jc w:val="center"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1043" w:type="dxa"/><w:tcBorders><w:left w:val="single" w:sz="12" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${poItem}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="991" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr><w:t>${tag}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3150" w:type="dxa"/><w:gridSpan w:val="2"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="668" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${qty}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1710" w:type="dxa"/><w:gridSpan w:val="2"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${actCodesStr}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1350" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${accept}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1260" w:type="dxa"/><w:tcBorders><w:right w:val="single" w:sz="12" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${reject}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    });

    while (rows.length < 7) {
      rows.push(blankRow);
    }
    return rows.join('\n');
  }

  /**
   * Build comprehensive daily engineering inspection narrative for Section 6.0 (INSPECTION DETAILS)
   */
  private buildInspectionDetailsXml(inspection: any, project: any, attendedActivities: any[], dateLong: string, dateStr: string, itpFullRef?: string): string {
    const offeredItems = (inspection.items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
    const listToRender = offeredItems.length > 0 ? offeredItems : (inspection.items || []);

    const itpNo = itpFullRef || inspection.itpNumber || project.itpNumber || '';
    const supplierName = project.supplierName || '';
    const inspTypeLabel = inspection.inspectionType || 'Inspection';

    // 1. Visit opening header
    const visitTarget = supplierName ? `Visited ${supplierName} on ${dateLong}` : `Inspection conducted on ${dateLong}`;
    const itpSuffix = itpNo ? `, according to ITP ${itpNo}` : '';
    const p1 = `<w:p><w:pPr><w:spacing w:before="120" w:after="120"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="20"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="20"/></w:rPr><w:t>${escapeXml(visitTarget + itpSuffix)}</w:t></w:r></w:p>`;

    // 2. Day header
    const p2 = `<w:p><w:pPr><w:spacing w:before="120" w:after="80"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:u w:val="single"/><w:sz w:val="20"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:u w:val="single"/><w:sz w:val="20"/></w:rPr><w:t>Day 1 (${escapeXml(dateStr)})</w:t></w:r></w:p>`;

    // 3. Items inspected summary
    const itemsDesc = listToRender.map((item: any, idx: number) => {
      const parts = [`${idx + 1})`];
      if (item.itemName) parts.push(item.itemName);
      if (item.serialNumber) parts.push(`SL No: ${item.serialNumber}`);
      if (item.jobNo) parts.push(`Job No (${item.jobNo})`);
      if (item.tagNumber) parts.push(`Tag No ${item.tagNumber}`);
      return parts.join(' ');
    }).join(', ') || inspection.materialDescription || 'Offered Items';

    const p3 = `<w:p><w:pPr><w:spacing w:before="60" w:after="160"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="19"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="19"/></w:rPr><w:t>${escapeXml(inspTypeLabel)} Conducted for ${escapeXml(itemsDesc)}</w:t></w:r></w:p>`;

    // 4. Activity paragraphs
    let actParagraphs = '';
    for (const act of attendedActivities) {
      const result = inspection.results?.find((r: any) => r.activityId === act.id);

      // Title line: bold clause & activity
      actParagraphs += `<w:p><w:pPr><w:spacing w:before="120" w:after="60"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="19"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="19"/></w:rPr><w:t>ITP Clause ${escapeXml(act.clauseNumber)} – ${escapeXml(act.activityName)}:</w:t></w:r></w:p>`;

      // Body narrative
      let narrative = '';
      if (act.notes && act.notes.trim().length > 10) {
        narrative = act.notes.trim();
      } else if (result?.remarks && result.remarks.trim().length > 10) {
        narrative = result.remarks.trim();
      } else {
        narrative = this.synthesizeActivityNarrative(act, result);
      }

      actParagraphs += `<w:p><w:pPr><w:spacing w:before="40" w:after="140"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(narrative)}</w:t></w:r></w:p>`;
    }

    if (attendedActivities.length === 0) {
      actParagraphs = `<w:p><w:pPr><w:spacing w:before="100" w:after="100"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:i/><w:color w:val="666666"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:i/><w:color w:val="666666"/><w:sz w:val="18"/></w:rPr><w:t>No inspection activities were executed on this visit.</w:t></w:r></w:p>`;
    }

    return p1 + p2 + p3 + actParagraphs;
  }

  /**
   * Synthesize standard technical/engineering narrative for an ITP activity
   */
  private synthesizeActivityNarrative(act: any, result?: any): string {
    const actNameLower = (act.activityName || '').toLowerCase();
    const clause = act.clauseNumber || '';
    const statusUpper = ((result?.status || act.status) || 'ACCEPTABLE').toUpperCase();
    const resultLabel = statusUpper === 'NOT_ACCEPTABLE' ? 'not acceptable'
      : statusUpper === 'ON_HOLD' ? 'on hold'
      : 'acceptable';

    if (actNameLower.includes('shell') || actNameLower.includes('body mount') || actNameLower.includes('hydro')) {
      const press = result?.testPressure ? ` at a test pressure of ${result.testPressure} ${result.pressureUnit || 'bar'}` : '';
      const time = result?.holdingTimeMin ? `, with a holding time of ${result.holdingTimeMin} minutes` : '';
      const medium = result?.testMedium ? ` using ${result.testMedium}` : '';
      const leak = result?.leakageObserved || 'No leakage was observed during the test';
      return `Conducted the ${act.activityName}${medium}${press}${time}. ${leak}. The test met the acceptance criteria in accordance with approved test procedure and was found ${resultLabel}.`;
    }

    if (actNameLower.includes('seat leakage') || actNameLower.includes('seat leak')) {
      const press = result?.testPressure ? ` at ${result.testPressure} ${result.pressureUnit || 'kg/cm²'}` : '';
      const medium = result?.testMedium ? ` using ${result.testMedium} as the test medium` : '';
      const leak = result?.leakageObserved || 'No leakage was observed';
      return `Seat leakage test was conducted${medium}${press}. The acceptance criteria were verified in accordance with the approved data sheet/approved test procedure. ${leak}. The test was found ${resultLabel}.`;
    }

    if (actNameLower.includes('actuator') || actNameLower.includes('chamber')) {
      const press = result?.testPressure ? ` at a test pressure of ${result.testPressure} ${result.pressureUnit || 'bar'}` : '';
      const time = result?.holdingTimeMin ? `, with a holding time of ${result.holdingTimeMin} minutes` : '';
      return `Conducted the actuator chamber strength and leakage test${press}${time}. No leakage was observed during the test and results were found ${resultLabel}.`;
    }

    if (actNameLower.includes('stroke') || actNameLower.includes('opening') || actNameLower.includes('closing')) {
      return `Stroke checking and opening/closing time were verified with reference to the approved data sheet and found ${resultLabel}.`;
    }

    if (actNameLower.includes('linearity')) {
      return `Linearity was checked with reference to the approved test procedure and applicable standards, and was found ${resultLabel}.`;
    }

    if (actNameLower.includes('hysteresis')) {
      return `Hysteresis was checked with reference to the approved test procedure and applicable standards, and was found ${resultLabel}.`;
    }

    if (actNameLower.includes('accessories')) {
      return `Accessories were verified with reference to the approved data sheet and found ${resultLabel}.`;
    }

    if (actNameLower.includes('failure action') || actNameLower.includes('dead band')) {
      return `The failure action / dead band test was conducted with reference to the approved test procedure and applicable standards, and was found ${resultLabel}.`;
    }

    if (actNameLower.includes('dimension') || actNameLower.includes('nameplate') || actNameLower.includes('name plate') || actNameLower.includes('visual')) {
      return `Overall dimensions, nameplate details, visual inspection, and markings were verified with reference to the approved data sheet and drawings and were found ${resultLabel}.`;
    }

    if (actNameLower.includes('fugitive')) {
      return `Fugitive emission test was verified against approved project acceptance criteria and found ${resultLabel}.`;
    }

    if (actNameLower.includes('dft') || actNameLower.includes('paint') || actNameLower.includes('surface')) {
      return `Surface preparation and painting DFT were inspected with calibrated gauge. Coating quality was verified against project specification and found ${resultLabel}.`;
    }

    if (actNameLower.includes('packing')) {
      return `Packing and preservation were verified against approved packing procedure and project requirements, and found ${resultLabel}.`;
    }

    return `${act.activityName} was conducted in accordance with approved ITP clause ${clause} and project specifications. Result: ${resultLabel.toUpperCase()}.`;
  }

  /**
   * Build 5-column Materials Offered table rows (Table 6 format: PO Item No, Tag Number, Description, Quantity, ITP Step #)
   */
  private buildFiveColumnMaterialRowsXml(items: any[], defaultItpStep?: string, inspection?: any): string {
    const offeredItems = (items || []).filter((i: any) => i.presentedQty > 0);
    const listToRender = offeredItems.length > 0 ? offeredItems : (items || []);

    // Determine fallback ITP Step / SL. No. / Clause No. from active inspection activities
    const attendedActs = (inspection?.activities || []).filter((a: any) => {
      const st = (a.status || '').toUpperCase();
      return st === 'ACCEPTABLE' || st === 'ACCEPTED' || st === 'SATISFACTORY' ||
        st === 'PASSED' || st === 'COMPLETED' || st === 'NOT_ACCEPTABLE' || st === 'ON_HOLD' ||
        (inspection?.results || []).some((r: any) => r.activityId === a.id && r.status !== 'PENDING');
    });
    const actsToUse = attendedActs.length > 0 ? attendedActs : (inspection?.activities || []);
    const clauseNums = Array.from(new Set(
      actsToUse.map((a: any) => {
        const raw = (a.clauseNumber || '').trim();
        return raw ? raw.replace(/^sl\s*(?:no\.?)?\s*/i, '').replace(/^clause\s*/i, '').replace(/^itp\s*/i, '').trim() : '';
      }).filter(Boolean)
    ));
    const fallbackStep = clauseNums.length > 0
      ? `ITP SL. NO. ${clauseNums.join(', ')}`
      : (defaultItpStep && !/visual\s*(?:and|&)?\s*dimension/i.test(defaultItpStep) ? defaultItpStep : '');

    const blankRow = `<w:tr w:rsidR="00925296" w:rsidTr="00FF4246">
  <w:trPr><w:trHeight w:val="312"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1260" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="4680" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="990" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1170" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
</w:tr>`;

    const rows = listToRender.map((item, idx) => {
      const itemNo = escapeXml(item.poItemNo || String(idx + 1));
      const tag = escapeXml(item.tagNumber || item.materialCode || '');
      const desc = escapeXml(item.itemName || item.itemDescription || '');
      const qty = escapeXml(String(item.presentedQty || item.orderedQty || 1));

      // Determine item-specific ITP step if linked results exist
      let itemStep = item.itpStep;
      if (!itemStep || /visual\s*(?:and|&)?\s*dimension/i.test(itemStep)) {
        if (item.results && item.results.length > 0) {
          const itemActClauses = (item.results as any[])
            .map((r: any) => r.activity?.clauseNumber)
            .filter(Boolean)
            .map((c: string) => c.replace(/^sl\s*(?:no\.?)?\s*/i, '').replace(/^clause\s*/i, '').trim());
          if (itemActClauses.length > 0) {
            itemStep = `ITP SL. NO. ${Array.from(new Set(itemActClauses)).join(', ')}`;
          }
        }
      }
      const finalStep = (itemStep && !/visual\s*(?:and|&)?\s*dimension/i.test(itemStep))
        ? (itemStep.startsWith('ITP') || itemStep.startsWith('Clause') ? itemStep : `ITP SL. NO. ${itemStep}`)
        : fallbackStep;
      const step = escapeXml(finalStep);

      return `<w:tr w:rsidR="00925296" w:rsidTr="00FF4246">
  <w:trPr><w:trHeight w:val="312"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1260" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${itemNo}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${tag}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="4680" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="990" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${qty}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1170" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="8" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${step}</w:t></w:r></w:p></w:tc>
</w:tr>`;
    });

    if (rows.length === 0) {
      rows.push(blankRow);
    }
    return rows.join('\n');
  }

  /**
   * Build 3-column Measuring Instruments & Calibration table rows (Table 11: Identification No, Description, Calibration Due Date)
   */
  private buildThreeColInstrumentRowsXml(instruments: any[]): string {
    const list = (instruments && instruments.length > 0) ? [...instruments] : [];
    if (list.length === 0) {
      list.push({ instrumentName: 'NA', description: 'No measuring instruments recorded', calibrationDue: 'NA' });
    }

    return list.map((inst: any) => {
      const idVal = escapeXml(inst.serialNumber || inst.identificationNo || inst.instrumentName || inst.name || '');
      const descParts = [
        inst.instrumentName || inst.name || '',
        inst.description && inst.description !== inst.serialNumber ? inst.description : '',
        inst.certificateNo ? `Cert: ${inst.certificateNo}` : '',
      ].filter(Boolean);
      const desc = escapeXml(descParts.join(' - ') || inst.model || 'Calibrated Instrument');
      let due = '';
      if (inst.expiryDate) {
        const d = new Date(inst.expiryDate);
        due = !isNaN(d.getTime())
          ? `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`
          : String(inst.expiryDate);
      } else {
        due = inst.calibrationDue || 'NA';
      }

      return `<w:tr w:rsidR="006318D2" w:rsidTr="00B8677D">
  <w:trPr><w:cantSplit/><w:trHeight w:val="350"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="4281" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${idVal}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="4153" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2366" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${due}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    }).join('\n');
  }

  /**
   * Build Applicable Standards table rows (Table 4)
   */
  private buildStandardsRowsXml(standards?: any[]): string {
    const rawList = standards && standards.length > 0 ? [...standards] : [];
    const list = rawList.map(s => typeof s === 'string' ? { docNo: s, rev: '', description: '' } : s);
    while (list.length < 3) {
      list.push({ docNo: '', rev: '', description: '' });
    }

    return list.map(s => {
      const docNo = escapeXml(s.docNo || s.code || '');
      const rev = escapeXml(s.rev || s.revision || '');
      const desc = escapeXml(s.description || '');

      return `<w:tr w:rsidR="00214C7C" w:rsidTr="00975E73">
  <w:trPr><w:cantSplit/><w:trHeight w:val="282"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="3082" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${docNo}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1418" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${rev}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="5760" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r></w:p></w:tc>
</w:tr>`;
    }).join('\n');
  }

  /**
   * Build Applicable Drawings / Documents table rows (Table 5)
   */
  private buildDrawingsRowsXml(drawings?: any[], itpNo?: string, itpRev?: string, fourCol: boolean = false): string {
    const defaultList: any[] = itpNo
      ? [{ docNo: itpNo, rev: itpRev || '', approvalStatus: 'Code-2', statusNmdc: '', statusCompany: '', description: 'ITP' }]
      : [];
    const rawList = drawings && drawings.length > 0 ? [...drawings] : defaultList;
    const list = rawList.map(d => typeof d === 'string' ? { docNo: d, rev: '', approvalStatus: '', statusNmdc: '', statusCompany: '', description: '' } : d);
    while (list.length < 2) {
      list.push({ docNo: '', rev: '', approvalStatus: '', statusNmdc: '', statusCompany: '', description: '' });
    }

    return list.map(d => {
      const docNo = escapeXml(d.docNo || d.no || '');
      const rev = escapeXml(d.rev || d.revision || '');
      const statusCombined = escapeXml(d.approvalStatus || [d.statusNmdc, d.statusCompany].filter(Boolean).join(' / ') || '');
      const statusNmdc = escapeXml(d.statusNmdc || d.approvalStatus || '');
      const statusCompany = escapeXml(d.statusCompany || d.approvalStatus || '');
      const desc = escapeXml(d.description || d.title || '');

      if (fourCol) {
        return `<w:tr w:rsidR="00932337" w:rsidTr="00932337">
  <w:trPr><w:cantSplit/><w:trHeight w:val="269"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="2690" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${docNo}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2690" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${rev}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2691" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${statusCombined}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2691" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r></w:p></w:tc>
</w:tr>`;
      }

      return `<w:tr w:rsidR="00932337" w:rsidTr="00932337">
  <w:trPr><w:cantSplit/><w:trHeight w:val="269"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="3082" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${docNo}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="993" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${rev}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1325" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${statusNmdc}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1440" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${statusCompany}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3420" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r></w:p></w:tc>
</w:tr>`;
    }).join('\n');
  }

  /**
   * Build ITP Stage Results table rows (Table 8)
   */
  private buildItpStageRowsXml(itpFullRef: string, stages?: any[]): string {
    const rawList = stages && stages.length > 0 ? [...stages] : [];
    const list = rawList.map(st => typeof st === 'string' ? { itpRef: itpFullRef, stage: '', description: st, results: 'Acceptable' } : st);
    if (list.length === 0 && itpFullRef) {
      list.push({ itpRef: itpFullRef, stage: '', description: '', results: '' });
    }
    while (list.length < 3) {
      list.push({ itpRef: '', stage: '', description: '', results: '' });
    }

    return list.map(st => {
      const ref = escapeXml(st.itpRef || '');
      const stage = escapeXml(st.stage || '');
      const desc = escapeXml(st.description || '');
      const res = escapeXml(st.results || '');

      return `<w:tr w:rsidR="00A14488" w:rsidTr="00ED7709">
  <w:trPr><w:cantSplit/><w:trHeight w:val="282"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="3060" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${ref}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="990" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${stage}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3617" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2593" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${res}</w:t></w:r></w:p></w:tc>
</w:tr>`;
    }).join('\n');
  }

  /**
   * Build Table 11 Row 1: 4.1- RESULTS OF TESTS AND INSPECTION content
   */
  private buildTestResultsRowXml(activities: any[], items: any[], results: any[], supportingFindings?: string[]): string {
    const innerParas = this.buildTestResultsParagraphsXml(activities, items, results, supportingFindings);
    return `<w:tr w:rsidR="00316468" w:rsidRPr="00316468" w:rsidTr="00316468">
  <w:tc><w:tcPr><w:tcW w:w="10762" w:type="dxa"/></w:tcPr>
  ${innerParas}
  </w:tc>
</w:tr>`;
  }

  private extractDirectChildRows(tblXml: string): Array<{ start: number; end: number; xml: string }> {
    const rows: Array<{ start: number; end: number; xml: string }> = [];
    const firstTagEnd = tblXml.indexOf('>');
    if (firstTagEnd === -1) return rows;
    let pos = firstTagEnd + 1;
    let tblDepth = 0;

    while (pos < tblXml.length) {
      const nextSubTblOpen = tblXml.indexOf('<w:tbl', pos);
      const nextSubTblClose = tblXml.indexOf('</w:tbl>', pos);
      const nextTrOpen = tblXml.indexOf('<w:tr', pos);

      const candidates = [
        nextSubTblOpen !== -1 ? nextSubTblOpen : Infinity,
        nextSubTblClose !== -1 ? nextSubTblClose : Infinity,
        nextTrOpen !== -1 ? nextTrOpen : Infinity,
      ];
      const nextMin = Math.min(...candidates);
      if (!Number.isFinite(nextMin)) break;

      if (nextMin === nextSubTblOpen) {
        const ch = tblXml.charAt(nextSubTblOpen + 6);
        if (ch === ' ' || ch === '>') tblDepth++;
        pos = nextSubTblOpen + 6;
      } else if (nextMin === nextSubTblClose) {
        tblDepth = Math.max(0, tblDepth - 1);
        pos = nextSubTblClose + 8;
      } else {
        const ch = tblXml.charAt(nextTrOpen + 5);
        if ((ch === ' ' || ch === '>') && tblDepth === 0) {
          // Walk balanced <w:tr ... </w:tr> (and inner tables) to find exact closing </w:tr>
          let trPos = nextTrOpen + 5;
          let trDepth = 1;
          let innerTblDepth = 0;
          let trEnd = -1;
          while (trPos < tblXml.length) {
            const oTbl = tblXml.indexOf('<w:tbl', trPos);
            const cTbl = tblXml.indexOf('</w:tbl>', trPos);
            const oTr = tblXml.indexOf('<w:tr', trPos);
            const cTr = tblXml.indexOf('</w:tr>', trPos);
            const m = Math.min(
              oTbl !== -1 ? oTbl : Infinity,
              cTbl !== -1 ? cTbl : Infinity,
              oTr !== -1 ? oTr : Infinity,
              cTr !== -1 ? cTr : Infinity
            );
            if (!Number.isFinite(m)) break;
            if (m === oTbl) {
              const ch2 = tblXml.charAt(oTbl + 6);
              if (ch2 === ' ' || ch2 === '>') innerTblDepth++;
              trPos = oTbl + 6;
            } else if (m === cTbl) {
              innerTblDepth = Math.max(0, innerTblDepth - 1);
              trPos = cTbl + 8;
            } else if (m === oTr) {
              const ch2 = tblXml.charAt(oTr + 5);
              if ((ch2 === ' ' || ch2 === '>') && innerTblDepth === 0) trDepth++;
              trPos = oTr + 5;
            } else {
              if (innerTblDepth === 0) {
                trDepth--;
                if (trDepth === 0) {
                  trEnd = cTr + 7;
                  break;
                }
              }
              trPos = cTr + 7;
            }
          }
          if (trEnd !== -1) {
            rows.push({ start: nextTrOpen, end: trEnd, xml: tblXml.substring(nextTrOpen, trEnd) });
            pos = trEnd;
          } else {
            pos = nextTrOpen + 5;
          }
        } else {
          pos = nextTrOpen + 5;
        }
      }
    }
    return rows;
  }

  private extractDirectChildCells(trXml: string): { start: number; end: number; xml: string }[] {
    const cells: { start: number; end: number; xml: string }[] = [];
    const firstTrTagEnd = trXml.indexOf('>');
    if (firstTrTagEnd === -1) return cells;
    let pos = firstTrTagEnd + 1;
    while (pos < trXml.length) {
      const nextTcOpen = trXml.indexOf('<w:tc', pos);
      if (nextTcOpen === -1) break;
      const afterChar = trXml.charAt(nextTcOpen + 5);
      if (afterChar !== ' ' && afterChar !== '>') {
        pos = nextTcOpen + 5;
        continue;
      }
      const tcClosePos = this.findMatchingCellEnd(trXml, nextTcOpen);
      if (tcClosePos === -1) break;
      const tcEnd = tcClosePos + 7;
      cells.push({ start: nextTcOpen, end: tcEnd, xml: trXml.substring(nextTcOpen, tcEnd) });
      pos = tcEnd;
    }
    return cells;
  }

  private fillCellPreservingStyle(tcXml: string, text: string): string {
    const tcPrMatch = tcXml.match(/<w:tcPr[\s\S]*?<\/w:tcPr>/);
    const tcPr = tcPrMatch ? tcPrMatch[0] : '';
    const tcOpenMatch = tcXml.match(/<w:tc(\s[^>]*)?>/);
    const tcOpen = tcOpenMatch ? tcOpenMatch[0] : '<w:tc>';

    const firstP = tcXml.match(/<w:p[\s>][\s\S]*?<\/w:p>/)?.[0] || '';
    const pPrMatch = firstP.match(/<w:pPr[\s\S]*?<\/w:pPr>/);
    const pPr = pPrMatch ? pPrMatch[0] : '<w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>';
    const rPrMatch = firstP.match(/<w:r\b[^>]*>[\s\S]*?(<w:rPr[\s\S]*?<\/w:rPr>)/);
    const rPr = rPrMatch ? rPrMatch[1] : '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>';

    const lines = String(text ?? '').split(/\r?\n/);
    const pXml = lines.map(ln =>
      `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(ln)}</w:t></w:r></w:p>`
    ).join('');
    return `${tcOpen}${tcPr}${pXml}</w:tc>`;
  }

  private replaceCellParagraphsPreservingTcPr(trXml: string, paragraphsXml: string): string {
    const tcs = this.extractDirectChildCells(trXml);
    if (tcs.length === 0) return trXml;
    const firstTc = tcs[0].xml;
    const tcPrMatch = firstTc.match(/<w:tcPr[\s\S]*?<\/w:tcPr>/);
    const tcPr = tcPrMatch ? tcPrMatch[0] : '';
    const tcOpenMatch = firstTc.match(/<w:tc(\s[^>]*)?>/);
    const tcOpen = tcOpenMatch ? tcOpenMatch[0] : '<w:tc>';
    const newTc = `${tcOpen}${tcPr}${paragraphsXml}</w:tc>`;
    return trXml.substring(0, tcs[0].start) + newTc + trXml.substring(tcs[0].end);
  }

  private insertParagraphsBetweenHeadings(
    docXml: string,
    startHeadingRe: RegExp,
    endHeadingRe: RegExp,
    paragraphsXml: string,
    minStartIndex = 0
  ): string {
    const searchSlice = docXml.substring(minStartIndex);
    const sMatch = startHeadingRe.exec(searchSlice);
    if (!sMatch) return docXml;
    const absStart = minStartIndex + sMatch.index;
    const startPClose = docXml.indexOf('</w:p>', absStart);
    if (startPClose === -1) return docXml;
    const insertStart = startPClose + 6;

    const restXml = docXml.substring(insertStart);
    const eMatch = endHeadingRe.exec(restXml);
    if (!eMatch) return docXml;
    const endHeadingPos = insertStart + eMatch.index;
    let endPOpen = endHeadingPos;
    while (endPOpen >= 0) {
      endPOpen = docXml.lastIndexOf('<w:p', endPOpen - 1);
      if (endPOpen === -1) break;
      const ch = docXml.charAt(endPOpen + 4);
      if (ch === ' ' || ch === '>') break;
    }
    if (endPOpen === -1 || endPOpen < insertStart) return docXml;
    const removedSlice = docXml.substring(insertStart, endPOpen);
    if (!this.hasBalancedWordStructure(removedSlice)) return docXml;

    return docXml.substring(0, insertStart) + paragraphsXml + docXml.substring(endPOpen);
  }

  private replaceTableDataRowsPreservingTemplate(
    docXml: string,
    headerSearchIdx: number,
    rowsData: string[][],
    opts?: { minDataRows?: number; stopAtRowRegex?: RegExp }
  ): string {
    const tblStart = this.findPrecedingTableStart(docXml, headerSearchIdx);
    const tblEnd = tblStart !== -1 ? this.findMatchingTableEnd(docXml, tblStart) : -1;
    if (tblStart === -1 || tblEnd === -1) return docXml;

    const tblXml = docXml.substring(tblStart, tblEnd);
    const relHeaderIdx = headerSearchIdx - tblStart;
    const directRows = this.extractDirectChildRows(tblXml);
    if (directRows.length < 2) return docXml;

    const hdrRowIdx = directRows.findIndex(r => relHeaderIdx >= r.start && relHeaderIdx < r.end);
    if (hdrRowIdx === -1 || hdrRowIdx + 1 >= directRows.length) return docXml;

    let endRowIdx = directRows.length;
    if (opts?.stopAtRowRegex) {
      for (let i = hdrRowIdx + 1; i < directRows.length; i++) {
        const plain = directRows[i].xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        if (opts.stopAtRowRegex.test(plain)) {
          endRowIdx = i;
          break;
        }
      }
    }

    const templateRowXml = directRows[hdrRowIdx + 1].xml;
    const trPrMatch = templateRowXml.match(/<w:trPr[\s\S]*?<\/w:trPr>/);
    const trPr = trPrMatch ? trPrMatch[0] : '';
    const trOpenMatch = templateRowXml.match(/<w:tr(\s[^>]*)?>/);
    const trOpen = trOpenMatch ? trOpenMatch[0] : '<w:tr>';
    const templateCells = this.extractDirectChildCells(templateRowXml).map(c => c.xml);
    if (templateCells.length === 0) return docXml;

    const minRows = opts?.minDataRows ?? 1;
    const effectiveData: string[][] = [...rowsData];
    while (effectiveData.length < minRows) {
      effectiveData.push(new Array(templateCells.length).fill(''));
    }

    const clonedRowsXml = effectiveData.map(vals => {
      const filledTcs = templateCells.map((tcXml, ci) =>
        this.fillCellPreservingStyle(tcXml, vals[ci] ?? '')
      );
      return `${trOpen}${trPr}${filledTcs.join('')}</w:tr>`;
    }).join('');

    const replaceFrom = directRows[hdrRowIdx + 1].start;
    const replaceTo = endRowIdx < directRows.length ? directRows[endRowIdx].start : directRows[directRows.length - 1].end;
    const newTblXml = tblXml.substring(0, replaceFrom) + clonedRowsXml + tblXml.substring(replaceTo);
    return docXml.substring(0, tblStart) + newTblXml + docXml.substring(tblEnd);
  }

  private buildTestResultsParagraphsXml(activities: any[], items: any[], results: any[], supportingFindings?: string[]): string {
    const defaultItemsText = (items || []).map((i: any) => i.tagNumber || i.itemName).filter(Boolean).join(', ') || 'offered equipment / materials';
    const findingsList = Array.isArray(supportingFindings) ? supportingFindings.map(s => String(s).trim()).filter(Boolean) : [];
    const paras: string[] = [];

    if (activities && activities.length > 0) {
      for (const act of activities) {
        const clause = act.clauseNumber ? `Clause ${act.clauseNumber}` : 'Clause / ITP Stage';
        const actName = act.activityName || 'Inspection Activity';
        const matchedResults = (results || []).filter((r: any) => r.activityId === act.id);
        const res = matchedResults[0];
        const effStatus = ((res?.status || act.status) || 'ACCEPTABLE').toUpperCase();
        const resultLabel = effStatus === 'NOT_ACCEPTABLE' ? 'NOT ACCEPTABLE'
          : effStatus === 'ON_HOLD' ? 'ON HOLD'
          : 'ACCEPTABLE';

        const remarksList = matchedResults.map((r: any) => String(r?.remarks || '').trim()).filter(Boolean);
        let findingsParagraphs: string[] = [];
        if (remarksList.length > 0) {
          findingsParagraphs = remarksList;
        } else if (/PMI|Positive Material/i.test(actName)) {
          findingsParagraphs = [`Witnessed Positive Material Identification (PMI) on presented components for Item(s): ${defaultItemsText}. Material chemical composition and alloy grades were verified against approved Material Test Certificates (MTCs) and applicable project specifications. Results: ${resultLabel}.`];
        } else if (/Hydro|Pressure|Leak/i.test(actName)) {
          const params = [
            res?.testMedium ? `Medium: ${res.testMedium}` : '',
            res?.testPressure ? `Pressure: ${res.testPressure} ${res.pressureUnit || 'kg/cm²'}` : '',
            res?.holdingTimeMin ? `Hold: ${res.holdingTimeMin} min` : '',
          ].filter(Boolean).join(', ');
          findingsParagraphs = [`Witnessed pressure / leak testing for Item(s): ${defaultItemsText} in accordance with approved test procedures and project specifications.${params ? ` (${params}).` : ''} Results: ${resultLabel}.`];
        } else if (/Visual|Dimension/i.test(actName)) {
          findingsParagraphs = [`Carried out visual and dimensional examination on Item(s): ${defaultItemsText} against approved fabrication drawings and project specifications. Results: ${resultLabel}.`];
        } else if (/Hardness/i.test(actName)) {
          findingsParagraphs = [`Witnessed hardness testing on Item(s): ${defaultItemsText}. Recorded hardness values were verified against project specified limits. Results: ${resultLabel}.`];
        } else if (/Loose ship|spare|special tool/i.test(actName)) {
          findingsParagraphs = [`Verified ${actName} for Item(s): ${defaultItemsText} against approved packing list, BOM, and ITP requirements. Quantities, tagging, and preservation checked. Results: ${resultLabel}.`];
        } else if (/release note|before shipment|final release/i.test(actName)) {
          findingsParagraphs = [`Completed final inspection and review of release documentation for ${actName} (${defaultItemsText}) in accordance with approved ITP and client release requirements. Results: ${resultLabel}.`];
        } else {
          findingsParagraphs = findingsList.length > 0
            ? findingsList
            : [`Witnessed and verified ${actName} for Item(s): ${defaultItemsText} in accordance with approved ITP requirements and project specifications. Results: ${resultLabel}.`];
        }

        paras.push(`<w:p>
  <w:pPr><w:spacing w:after="40" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr></w:pPr>
  <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr><w:t xml:space="preserve">${escapeXml(clause)} - ${escapeXml(actName)}: </w:t></w:r>
</w:p>`);
        findingsParagraphs.forEach((fp, fpIdx) => {
          const isLast = fpIdx === findingsParagraphs.length - 1;
          paras.push(`<w:p>
  <w:pPr><w:spacing w:after="${isLast ? '100' : '40'}" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr></w:pPr>
  <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr><w:t>${escapeXml(fp)}</w:t></w:r>
</w:p>`);
        });
      }
    } else {
      paras.push(`<w:p>
  <w:pPr><w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr></w:pPr>
  <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr><w:t>Witnessed inspection and testing of presented materials and equipment in accordance with approved ITP clauses and project specifications. All parameters, dimensions, and test results were verified and found acceptable.</w:t></w:r>
</w:p>`);
    }

    return paras.join('\n');
  }

  private buildCertificationReviewedParagraphsXml(certNotes?: string, inspection?: any): string {
    const instNames = (inspection?.instruments || [])
      .map((i: any) => [i.instrumentName, i.serialNumber ? `(S/N: ${i.serialNumber})` : ''].filter(Boolean).join(' '))
      .filter(Boolean)
      .join(', ');
    const itpLabel = inspection?.itpNumber ? `ITP (${inspection.itpNumber})` : 'Inspection & Test Plan (ITP)';
    const rfiLabel = inspection?.rfiDocument?.originalFilename ? ` / RFI (${inspection.rfiDocument.originalFilename})` : '';

    const generatedNotes: string[] = [
      `1. Reviewed applicable quality control records, material/test documentation, and inspection dossiers against ${itpLabel}${rfiLabel} and approved project specifications.`,
      instNames
        ? `2. Reviewed valid calibration certificates of measuring & test equipment used (${instNames}).`
        : `2. Reviewed calibration status and validity of measuring & test equipment where applicable to the witnessed activities.`,
      `3. Verified applicable inspection and test reports and endorsed ${itpLabel} stage sign-off.`
    ];

    const notesList = certNotes ? String(certNotes).split(/\r?\n/).filter(l => l.trim().length > 0) : generatedNotes;
    return notesList.map(n => `<w:p>
  <w:pPr><w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr></w:pPr>
  <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr><w:t>${escapeXml(n)}</w:t></w:r>
</w:p>`).join('\n');
  }

  /**
   * Populate Table 0 header rows for official Wood P5-DBN IR_format.doc (P5-DBN-IR-Format.docx)
   * Strictly preserves every row height, width, border, and heading; only fills cell values and strips ASK prompts.
   */
  private populateWoodUnifiedHeader(
    docXml: string,
    inspection: any,
    project: any,
    dateStr: string,
    rfiExtracted: any,
    itpExtracted: any = {},
    attendedActivities?: any[]
  ): string {
    const reportNoIdx = this.findHeaderIndex(docXml, ['REPORT NO.', 'ASK REPORT', 'CONTRACT']);
    if (reportNoIdx === -1) return docXml;
    const tblStart = this.findPrecedingTableStart(docXml, reportNoIdx);
    const tblEnd = this.findMatchingTableEnd(docXml, tblStart);
    if (tblStart === -1 || tblEnd === -1) return docXml;

    const tblXml = docXml.substring(tblStart, tblEnd);
    const rows = this.extractDirectChildRows(tblXml);
    if (rows.length < 10) return docXml;

    const rfiFilenameNotif = String((inspection as any).rfiDocument?.originalFilename || '')
      .replace(/\.[^.]+$/, '')
      .replace(/^(?:NOI|RFI|Notification)\s*[-_:.\s]+/i, '')
      .trim();
    const effectiveNotificationNo = (inspection as any).notificationNo ||
      (inspection as any).noiNumber ||
      (inspection as any).rfiReference ||
      (inspection as any).rfiNumber ||
      rfiExtracted.notificationNo ||
      rfiExtracted.rfiNumber ||
      (rfiFilenameNotif.length >= 6 ? rfiFilenameNotif : '') ||
      (/P5[-.]?DBN|RFI|NOI/i.test(inspection.reportNumber || '') ? String(inspection.reportNumber).replace(/^IR[-.\s]+/i, '').trim() : '') ||
      '';
    const effectiveReportNo = (inspection.reportNumber && inspection.reportNumber !== '001')
      ? inspection.reportNumber
      : (effectiveNotificationNo || inspection.reportNumber || '');
    const effectiveContractNo = (project.projectNumber && project.projectNumber !== 'Not specified' ? project.projectNumber : '') ||
      rfiExtracted.projectNumber ||
      itpExtracted.projectNumber ||
      project.projectName ||
      '';
    const inspInputClient = String((inspection as any).clientName || (inspection as any).customerName || '').trim();
    const baseProjClient = String(project.customerName || '').replace(/^Not\s*specified$/i, '').trim();
    const rfiClient = String(rfiExtracted.clientName || rfiExtracted.customerName || '').trim();
    const itpClient = String(itpExtracted.clientName || itpExtracted.customerName || '').trim();
    const effectiveClientName = inspInputClient
      || (rfiClient
        ? ((baseProjClient && baseProjClient.toLowerCase().startsWith(rfiClient.toLowerCase()) && baseProjClient.length > rfiClient.length) ? baseProjClient : rfiClient)
        : (baseProjClient || itpClient || ''));
    const equipmentDesc = inspection.materialDescription ||
      rfiExtracted.materialDescription ||
      itpExtracted.materialDescription ||
      (inspection.items && inspection.items.length > 0
        ? inspection.items.map((i: any) => i.itemName || i.tagNumber).filter(Boolean).join(', ')
        : '');
    const mrNo = (inspection as any).mrNumber || rfiExtracted.mrNumber || itpExtracted.mrNumber || 'NA';
    const inspClass = (inspection as any).inspectionClass || 'NA';
    const sanitizeHeaderField = (val: any) => {
      const s = String(val || '').replace(/\s+/g, ' ').trim();
      if (/^(&\s*Location|Vendor\s*&\s*Location|Vendor\s*Name\s*&?|Location)$/i.test(s)) return '';
      return s;
    };
    const effectiveVendor = sanitizeHeaderField(project.supplierName) ||
      sanitizeHeaderField(rfiExtracted.vendorName) ||
      sanitizeHeaderField(rfiExtracted.supplierName) ||
      sanitizeHeaderField(itpExtracted.supplier) ||
      '';
    let effectiveOrderNo = (project.poNumber && project.poNumber !== 'Not specified' ? project.poNumber : '') ||
      (rfiExtracted.poNumber && rfiExtracted.poNumber !== 'Not specified' ? rfiExtracted.poNumber : '') ||
      (itpExtracted.poNumber || '');
    if (!effectiveOrderNo) {
      const poMatch = (inspection.reportNumber || effectiveNotificationNo).match(/PO\.?([0-9A-Za-z_-]+)/i);
      effectiveOrderNo = poMatch ? poMatch[1] : '';
    }
    const effectiveSubVendor = (project as any).subSupplierName || rfiExtracted.subVendor || 'NA';
    const orderDate = rfiExtracted.orderDate || '';
    const rawInspLoc = String(inspection.location || rfiExtracted.inspectionLocation || '').trim();
    const rawSuppAddr = String(project.supplierAddress || rfiExtracted.supplierAddress || '').trim();
    const inspectionLocation = rawInspLoc || rawSuppAddr;
    // If supplierAddress is merely a truncated prefix of inspectionLocation, use the full address instead of clipping mid-street
    const addressForOrder = (rawSuppAddr && inspectionLocation && inspectionLocation.toLowerCase().startsWith(rawSuppAddr.toLowerCase()) && inspectionLocation.length > rawSuppAddr.length)
      ? inspectionLocation
      : (rawSuppAddr || inspectionLocation);
    const subOrderNo = rfiExtracted.subOrderNo || 'NA';
    const inspectorName = inspection.inspector?.fullName || (inspection as any).inspectorName || rfiExtracted.inspectorName || '';
    const inspectionAgency = String(
      (inspection as any).inspectionAgency ||
      rfiExtracted.inspectionAgency ||
      itpExtracted.inspectionAgency ||
      inspection.inspector?.organization ||
      ''
    ).trim();
    const stageActs = (attendedActivities && attendedActivities.length > 0) ? attendedActivities : (inspection.activities || []);
    const stageInspection = stageActs.length > 0
      ? stageActs.map((a: any) => a.activityName).filter(Boolean).slice(0, 2).join(' / ')
      : (inspection.inspectionType || rfiExtracted.stageInspection || '');
    // Compact dd/mm/yy date keeps narrow Wood DATE OF VISIT (~950 dxa) on one single line without year wrapping
    const compactVisitDate = /^\d{2}\/\d{2}\/\d{4}$/.test(dateStr) ? `${dateStr.slice(0, 6)}${dateStr.slice(8)}` : dateStr;
    const nextVisitRaw = inspection.nextVisitDate
      ? new Date(inspection.nextVisitDate).toLocaleDateString('en-GB')
      : 'NA';
    const nextVisitDate = /^\d{2}\/\d{2}\/\d{4}$/.test(nextVisitRaw) ? `${nextVisitRaw.slice(0, 6)}${nextVisitRaw.slice(8)}` : nextVisitRaw;

    const updateRowCells = (rowXml: string, updater: (cells: string[]) => string[]): string => {
      const cells = this.extractDirectChildCells(rowXml).map(c => c.xml);
      const updated = updater(cells);
      const trPrMatch = rowXml.match(/<w:trPr[\s\S]*?<\/w:trPr>/);
      const trPr = trPrMatch ? trPrMatch[0] : '';
      const trOpenMatch = rowXml.match(/<w:tr(\s[^>]*)?>/);
      const trOpen = trOpenMatch ? trOpenMatch[0] : '<w:tr>';
      return `${trOpen}${trPr}${updated.join('')}</w:tr>`;
    };

    const setLabelWithValueCell = (tcXml: string, label: string, val: string): string => {
      const tcPrMatch = tcXml.match(/<w:tcPr[\s\S]*?<\/w:tcPr>/);
      const tcPr = tcPrMatch ? tcPrMatch[0] : '';
      const tcOpenMatch = tcXml.match(/<w:tc(\s[^>]*)?>/);
      const tcOpen = tcOpenMatch ? tcOpenMatch[0] : '<w:tc>';
      return `${tcOpen}${tcPr}` +
        `<w:p><w:pPr><w:spacing w:after="20" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr><w:t>${escapeXml(label)}</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(val)}</w:t></w:r></w:p>` +
        `</w:tc>`;
    };

    const plainText = (xmlStr: string) => xmlStr.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const replacements = new Map<number, string>();

    // Label-driven row scanning up to REPORT CHECK LIST / LIST OF ATTENDEES (handles both blank IR_format.doc and LibreOffice-converted completed reports cleanly)
    for (let i = 0; i < rows.length; i++) {
      const pText = plainText(rows[i].xml);
      if (/REPORT\s*CHECK\s*LIST|LIST\s*OF\s*ATTENDEES/i.test(pText)) break;

      if (/REPORT\s*NO\.?|ASK\s*REPORT/i.test(pText) && /CONTRACT|CLIENT|ASK\s*CONTRACT/i.test(pText)) {
        const nextText = i + 1 < rows.length ? plainText(rows[i + 1].xml) : '';
        if (i + 1 < rows.length && !/Equipment\s*description|\bVENDOR\b|\bMR\s*NO/i.test(nextText)) {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 3) {
              c[0] = setLabelWithValueCell(c[0], 'REPORT NO.', '');
              c[1] = setLabelWithValueCell(c[1], 'CONTRACT', '');
              c[2] = setLabelWithValueCell(c[2], 'CLIENT', '');
            }
            return c;
          }));
          replacements.set(i + 1, updateRowCells(rows[i + 1].xml, (c) => {
            if (c.length >= 3) {
              c[0] = this.fillCellPreservingStyle(c[0], effectiveReportNo);
              c[1] = this.fillCellPreservingStyle(c[1], effectiveContractNo);
              c[2] = this.fillCellPreservingStyle(c[2], effectiveClientName);
            }
            return c;
          }));
          i++;
        } else {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 3) {
              c[0] = setLabelWithValueCell(c[0], 'REPORT NO.', effectiveReportNo);
              c[1] = setLabelWithValueCell(c[1], 'CONTRACT', effectiveContractNo);
              c[2] = setLabelWithValueCell(c[2], 'CLIENT', effectiveClientName);
            }
            return c;
          }));
        }
      } else if (/Equipment\s*description/i.test(pText)) {
        replacements.set(i, updateRowCells(rows[i].xml, (c) => {
          if (c.length >= 2) {
            c[0] = setLabelWithValueCell(c[0], 'Equipment description', equipmentDesc);
            c[1] = setLabelWithValueCell(c[1], `MR NO.: ${mrNo}`, `INSPECTION CLASS: ${inspClass}`);
          } else if (c.length === 1) {
            c[0] = setLabelWithValueCell(c[0], 'Equipment description', equipmentDesc);
          }
          return c;
        }));
      } else if (/\bVENDOR\b/i.test(pText) && !/SUB\s*VENDOR/i.test(pText) && /ORDER\s*NO/i.test(pText)) {
        if (i + 1 < rows.length && !/SUB\s*VENDOR|ADDRESS\s*FOR|REPORT\s*CHECK/i.test(plainText(rows[i + 1].xml))) {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], 'VENDOR');
              c[1] = this.fillCellPreservingStyle(c[1], 'ORDER NO.');
            }
            return c;
          }));
          replacements.set(i + 1, updateRowCells(rows[i + 1].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], effectiveVendor || 'NA');
              c[1] = this.fillCellPreservingStyle(c[1], effectiveOrderNo);
            }
            return c;
          }));
          i++;
        } else {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 2) {
              c[0] = setLabelWithValueCell(c[0], 'VENDOR', effectiveVendor || 'NA');
              c[1] = setLabelWithValueCell(c[1], 'ORDER NO.', effectiveOrderNo);
            }
            return c;
          }));
        }
      } else if (/SUB\s*VENDOR/i.test(pText) && /ORDER\s*DATE/i.test(pText)) {
        if (i + 1 < rows.length && !/ADDRESS\s*FOR|INSPECTION\s*LOCATION|REPORT\s*CHECK/i.test(plainText(rows[i + 1].xml))) {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], 'SUB VENDOR');
              c[1] = this.fillCellPreservingStyle(c[1], 'ORDER DATE');
            }
            return c;
          }));
          replacements.set(i + 1, updateRowCells(rows[i + 1].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], effectiveSubVendor);
              c[1] = this.fillCellPreservingStyle(c[1], orderDate);
            }
            return c;
          }));
          i++;
        } else {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 2) {
              c[0] = setLabelWithValueCell(c[0], 'SUB VENDOR', effectiveSubVendor);
              c[1] = setLabelWithValueCell(c[1], 'ORDER DATE', orderDate);
            }
            return c;
          }));
        }
      } else if (/ADDRESS\s*FOR\s*ORDER/i.test(pText)) {
        if (i + 1 < rows.length && !/INSPECTION\s*LOCATION|INSPECTOR|REPORT\s*CHECK/i.test(plainText(rows[i + 1].xml))) {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], 'ADDRESS FOR ORDER');
              c[1] = this.fillCellPreservingStyle(c[1], 'SUB-ORDER NO.');
            }
            return c;
          }));
          replacements.set(i + 1, updateRowCells(rows[i + 1].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], addressForOrder);
              c[1] = this.fillCellPreservingStyle(c[1], subOrderNo);
            }
            return c;
          }));
          i++;
        } else {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 2) {
              c[0] = setLabelWithValueCell(c[0], 'ADDRESS FOR ORDER', addressForOrder);
              c[1] = setLabelWithValueCell(c[1], 'SUB-ORDER NO.', subOrderNo);
            }
            return c;
          }));
        }
      } else if (/INSPECTION\s*LOCATION/i.test(pText)) {
        if (i + 1 < rows.length && !/INSPECTOR|NOTIFICATION|REPORT\s*CHECK/i.test(plainText(rows[i + 1].xml))) {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 1) c[0] = this.fillCellPreservingStyle(c[0], 'INSPECTION LOCATION (Address for inspection)');
            return c;
          }));
          replacements.set(i + 1, updateRowCells(rows[i + 1].xml, (c) => {
            if (c.length >= 1) c[0] = this.fillCellPreservingStyle(c[0], inspectionLocation);
            return c;
          }));
          i++;
        } else {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 1) c[0] = setLabelWithValueCell(c[0], 'INSPECTION LOCATION (Address for inspection)', inspectionLocation);
            return c;
          }));
        }
      } else if (/INSPECTOR\s*NAME/i.test(pText)) {
        if (i + 1 < rows.length && !/NOTIFICATION|REPORT\s*CHECK/i.test(plainText(rows[i + 1].xml))) {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 4) {
              c[0] = this.fillCellPreservingStyle(c[0], 'INSPECTOR NAME:');
              c[1] = this.fillCellPreservingStyle(c[1], 'DATE OF VISIT');
              c[2] = this.fillCellPreservingStyle(c[2], 'DATE OF NEXT VISIT');
              c[3] = this.fillCellPreservingStyle(c[3], 'INSPECTION AGENCY');
            }
            return c;
          }));
          replacements.set(i + 1, updateRowCells(rows[i + 1].xml, (c) => {
            if (c.length >= 4) {
              c[0] = this.fillCellPreservingStyle(c[0], inspectorName);
              c[1] = this.fillCellPreservingStyle(c[1], compactVisitDate);
              c[2] = this.fillCellPreservingStyle(c[2], nextVisitDate);
              c[3] = this.fillCellPreservingStyle(c[3], inspectionAgency);
            } else if (c.length === 3) {
              c[0] = this.fillCellPreservingStyle(c[0], inspectorName);
              c[1] = this.fillCellPreservingStyle(c[1], compactVisitDate);
              c[2] = this.fillCellPreservingStyle(c[2], inspectionAgency);
            }
            return c;
          }));
          i++;
        } else {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 4) {
              c[0] = setLabelWithValueCell(c[0], 'INSPECTOR NAME:', inspectorName);
              c[1] = setLabelWithValueCell(c[1], 'DATE OF VISIT', compactVisitDate);
              c[2] = setLabelWithValueCell(c[2], 'DATE OF NEXT VISIT', nextVisitDate);
              c[3] = setLabelWithValueCell(c[3], 'INSPECTION AGENCY', inspectionAgency);
            } else if (c.length === 3) {
              c[0] = setLabelWithValueCell(c[0], 'INSPECTOR NAME:', inspectorName);
              c[1] = setLabelWithValueCell(c[1], 'DATE OF VISIT', compactVisitDate);
              c[2] = setLabelWithValueCell(c[2], 'INSPECTION AGENCY', inspectionAgency);
            }
            return c;
          }));
        }
      } else if (/NOTIFICATION\s*NUMBER/i.test(pText)) {
        if (i + 1 < rows.length && !/REPORT\s*CHECK/i.test(plainText(rows[i + 1].xml))) {
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], 'NOTIFICATION NUMBER :');
              c[1] = this.fillCellPreservingStyle(c[1], 'STAGE INSPECTION');
            }
            return c;
          }));
          replacements.set(i + 1, updateRowCells(rows[i + 1].xml, (c) => {
            if (c.length >= 2) {
              c[0] = this.fillCellPreservingStyle(c[0], effectiveNotificationNo || effectiveReportNo);
              c[1] = this.fillCellPreservingStyle(c[1], stageInspection);
            }
            return c;
          }));
          i++;
        } else {
          const stagePhase = /final|release|shipment/i.test(`${inspection.inspectionType || ''} ${stageInspection}`) ? 'Final' : 'In Process';
          replacements.set(i, updateRowCells(rows[i].xml, (c) => {
            if (c.length >= 4) {
              c[0] = setLabelWithValueCell(c[0], 'NOTIFICATION NUMBER :', effectiveNotificationNo || effectiveReportNo);
              c[1] = this.fillCellPreservingStyle(c[1], 'STAGE INSPECTION');
              c[2] = this.fillCellPreservingStyle(c[2], stagePhase);
              c[3] = this.fillCellPreservingStyle(c[3], stageInspection);
            } else if (c.length === 3) {
              c[0] = setLabelWithValueCell(c[0], 'NOTIFICATION NUMBER :', effectiveNotificationNo || effectiveReportNo);
              c[1] = this.fillCellPreservingStyle(c[1], 'STAGE INSPECTION');
              c[2] = this.fillCellPreservingStyle(c[2], stageInspection || stagePhase);
            } else if (c.length === 2) {
              c[0] = setLabelWithValueCell(c[0], 'NOTIFICATION NUMBER :', effectiveNotificationNo || effectiveReportNo);
              c[1] = setLabelWithValueCell(c[1], 'STAGE INSPECTION', stageInspection);
            }
            return c;
          }));
        }
      }
    }

    let rebuilt = '';
    let cursor = 0;
    for (let i = 0; i < rows.length; i++) {
      rebuilt += tblXml.substring(cursor, rows[i].start);
      rebuilt += replacements.get(i) ?? rows[i].xml;
      cursor = rows[i].end;
    }
    rebuilt += tblXml.substring(cursor);
    rebuilt = rebuilt.replace(/<w:highlight w:val="yellow"\/>/g, '');

    const updatedBodyTbl = docXml.substring(0, tblStart) + rebuilt + docXml.substring(tblEnd);
    // Also update any body-level top banner table preceding Table 1 (LibreOffice .doc -> .docx occasionally places the cover banner in body)
    if (tblStart > 50) {
      const preXml = updatedBodyTbl.substring(0, tblStart);
      if (/IR\s*NO/i.test(preXml) || /P5[.\-]DBN/i.test(preXml)) {
        let cleanedPre = preXml.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (pXml) => {
          const plain = pXml.replace(/<[^>]+>/g, '');
          if (/(?:(?:P5[-.]?DBN|IR[-.\s]*P5[-.]?DBN)[-.]?(?:PO|[0-9]{4,}|Vendor|[A-Z0-9]{2,})|-IR-)/i.test(plain) && !/EPCM for Habshan|PROJECT 5/i.test(plain)) {
            const txt = /^\s*IR\s*NO/i.test(plain) ? `IR NO. : ${effectiveReportNo}` : effectiveReportNo;
            return this.fillCellParagraph(`<w:tc>${pXml}</w:tc>`, txt, 0, true).replace(/^<w:tc>|<\/w:tc>$/g, '');
          }
          return pXml;
        });
        if (this.hasBalancedWordStructure(cleanedPre)) {
          return cleanedPre + updatedBodyTbl.substring(tblStart);
        }
      }
    }
    return updatedBodyTbl;
  }

  /**
   * Build Table 11 Row 3: 5- CERTIFICATION REVIEWED AND/OR SIGNED content
   */
  private buildCertificationReviewedRowXml(certNotes?: string, inspection?: any): string {
    const instNames = (inspection?.instruments || [])
      .map((i: any) => [i.instrumentName, i.serialNumber ? `(S/N: ${i.serialNumber})` : ''].filter(Boolean).join(' '))
      .filter(Boolean)
      .join(', ');
    const itpLabel = inspection?.itpNumber ? `ITP (${inspection.itpNumber})` : 'Inspection & Test Plan (ITP)';
    const rfiLabel = inspection?.rfiDocument?.originalFilename ? ` / RFI (${inspection.rfiDocument.originalFilename})` : '';

    const generatedNotes: string[] = [
      `1. Reviewed applicable quality control records, material/test documentation, and inspection dossiers against ${itpLabel}${rfiLabel} and approved project specifications.`,
      instNames
        ? `2. Reviewed valid calibration certificates of measuring & test equipment used (${instNames}).`
        : `2. Reviewed calibration status and validity of measuring & test equipment where applicable to the witnessed activities.`,
      `3. Verified applicable inspection and test reports and endorsed ${itpLabel} stage sign-off.`
    ];

    const notesList = certNotes ? [certNotes] : generatedNotes;
    const paras = notesList.map(n => `<w:p>
  <w:pPr><w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr></w:pPr>
  <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="en-US"/></w:rPr><w:t>${escapeXml(n)}</w:t></w:r>
</w:p>`);

    return `<w:tr w:rsidR="00316468" w:rsidRPr="00316468" w:rsidTr="00AA785D">
  <w:tc><w:tcPr><w:tcW w:w="10762" w:type="dxa"/></w:tcPr>
  ${paras.join('\n')}
  </w:tc>
</w:tr>`;
  }

  /**
   * Populate Table 1 for Wood P5-DBN inspection report template
   */
  private populateWoodTable1(
    docXml: string,
    inspection: any,
    project: any,
    dateStr: string,
    rfiExtracted: any,
    itpExtracted: any = {},
    attendedActivities?: any[]
  ): string {
    const reportNoIdx = docXml.indexOf('REPORT NO.');
    if (reportNoIdx === -1) return docXml;
    const tblStart = this.findPrecedingTableStart(docXml, reportNoIdx);
    const tblEnd = this.findMatchingTableEnd(docXml, tblStart);
    if (tblStart === -1 || tblEnd === -1) return docXml;

    const t1Xml = docXml.substring(tblStart, tblEnd);
    const directRows = this.extractDirectChildRows(t1Xml);
    if (directRows.length < 8) return docXml;

    const effectiveNotificationNo = (inspection as any).notificationNo ||
      (inspection as any).noiNumber ||
      rfiExtracted.notificationNo ||
      rfiExtracted.rfiNumber ||
      '';

    const effectiveReportNo = (inspection.reportNumber && inspection.reportNumber !== '001')
      ? inspection.reportNumber
      : (effectiveNotificationNo || inspection.reportNumber || '');

    const effectiveContractNo = (project.projectNumber && project.projectNumber !== 'Not specified' ? project.projectNumber : '') ||
      rfiExtracted.projectNumber ||
      itpExtracted.projectNumber ||
      project.projectName ||
      '';

    const effectiveClientName = project.customerName ||
      rfiExtracted.clientName ||
      rfiExtracted.customerName ||
      itpExtracted.clientName ||
      itpExtracted.customerName ||
      '';

    const equipmentDesc = inspection.materialDescription ||
      rfiExtracted.materialDescription ||
      itpExtracted.materialDescription ||
      (inspection.items && inspection.items.length > 0
        ? inspection.items.map((i: any) => i.itemName || i.tagNumber).filter(Boolean).join(', ')
        : '');

    const mrNoAndClass = (inspection as any).mrNumber ||
      rfiExtracted.mrNumber ||
      itpExtracted.mrNumber ||
      (inspection as any).inspectionClass ||
      'NA';

    const effectiveVendor = project.supplierName ||
      rfiExtracted.vendorName ||
      rfiExtracted.supplierName ||
      itpExtracted.supplier ||
      itpExtracted.supplierName ||
      '';

    let effectiveOrderNo = (project.poNumber && project.poNumber !== 'Not specified' ? project.poNumber : '') ||
      (rfiExtracted.poNumber && rfiExtracted.poNumber !== 'Not specified' ? rfiExtracted.poNumber : '') ||
      (itpExtracted.poNumber || '');
    if (!effectiveOrderNo) {
      const poMatch = (inspection.reportNumber || effectiveNotificationNo).match(/PO\.?([0-9A-Za-z_-]+)/i);
      effectiveOrderNo = poMatch ? poMatch[1] : '';
    }

    const effectiveSubVendor = (project as any).subSupplierName ||
      rfiExtracted.subVendor ||
      'NA';

    const orderDate = rfiExtracted.orderDate || '';

    const addressForOrder = project.supplierAddress ||
      rfiExtracted.supplierAddress ||
      inspection.location ||
      '';

    const subOrderNo = rfiExtracted.subOrderNo || 'NA';

    const inspectionLocation = inspection.location ||
      rfiExtracted.inspectionLocation ||
      project.supplierAddress ||
      '';

    const inspectorName = inspection.inspector?.fullName ||
      (inspection as any).inspectorName ||
      rfiExtracted.inspectorName ||
      '';

    const inspectionAgency = inspection.inspector?.organization ||
      (inspection as any).inspectionAgency ||
      rfiExtracted.inspectionAgency ||
      '';

    const stageActs = (attendedActivities && attendedActivities.length > 0)
      ? attendedActivities
      : (inspection.activities || []);
    const stageInspection = stageActs.length > 0
      ? stageActs.map((a: any) => a.activityName).filter(Boolean).slice(0, 2).join(' / ')
      : (inspection.inspectionType || rfiExtracted.stageInspection || '');

    // Compact dd/mm/yy date keeps narrow Wood DATE OF VISIT (~950 dxa) on one single line without year wrapping
    const compactVisitDate = /^\d{2}\/\d{2}\/\d{4}$/.test(dateStr) ? `${dateStr.slice(0, 6)}${dateStr.slice(8)}` : dateStr;
    const nextVisitRaw = inspection.nextVisitDate
      ? new Date(inspection.nextVisitDate).toLocaleDateString('en-GB')
      : 'NA';
    const nextVisitDate = /^\d{2}\/\d{2}\/\d{4}$/.test(nextVisitRaw) ? `${nextVisitRaw.slice(0, 6)}${nextVisitRaw.slice(8)}` : nextVisitRaw;

    // Process each direct row cleanly without touching nested tables/rows in Table 1
    const updatedRows = new Map<number, string>();
    for (let r = 0; r < 8; r++) {
      const rowXml = directRows[r].xml;
      const cells = this.extractDirectChildCells(rowXml).map(c => c.xml);
      if (r === 0 && cells.length >= 4) {
        cells[1] = this.fillCellParagraph(cells[1], effectiveReportNo, 0, true);
        cells[1] = cells[1].replace(/<w:highlight\s+w:val="[^"]*"\/>/g, '');
        cells[2] = `<w:tc><w:tcPr><w:tcW w:w="2691" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:bCs/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve">CONTRACT : ${escapeXml(effectiveContractNo)}</w:t></w:r></w:p></w:tc>`;
        cells[3] = `<w:tc><w:tcPr><w:tcW w:w="2691" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:bCs/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve">CLIENT : ${escapeXml(effectiveClientName)}</w:t></w:r></w:p></w:tc>`;
      } else if (r === 1 && cells.length >= 4) {
        cells[1] = this.fillCellParagraph(cells[1], equipmentDesc, 0, false);
        cells[3] = this.fillCellParagraph(cells[3], mrNoAndClass, 0, false);
      } else if (r === 2 && cells.length >= 4) {
        cells[1] = this.fillCellParagraph(cells[1], effectiveVendor, 0, false);
        cells[3] = this.fillCellParagraph(cells[3], effectiveOrderNo, 0, false);
      } else if (r === 3 && cells.length >= 4) {
        cells[1] = this.fillCellParagraph(cells[1], effectiveSubVendor, 0, false);
        cells[3] = this.fillCellParagraph(cells[3], orderDate, 0, false);
      } else if (r === 4 && cells.length >= 4) {
        cells[1] = this.fillCellParagraph(cells[1], addressForOrder, 0, false);
        cells[3] = this.fillCellParagraph(cells[3], subOrderNo, 0, false);
      } else if (r === 5 && cells.length >= 2) {
        cells[1] = this.fillCellParagraph(cells[1], inspectionLocation, 0, false);
      } else if (r === 6 && cells.length >= 4) {
        cells[0] = this.fillCellParagraph(cells[0], inspectorName, 1, false);
        cells[2] = this.fillCellParagraph(cells[2], dateStr, 1, false);
        cells[3] = this.fillCellParagraph(cells[3], inspectionAgency, 1, false);
      } else if (r === 7 && cells.length >= 4) {
        cells[0] = this.fillCellParagraph(cells[0], effectiveNotificationNo || effectiveReportNo, 1, false);
        cells[1] = this.fillCellParagraph(cells[1], stageInspection, 1, false);
        cells[2] = this.fillCellParagraph(cells[2], nextVisitDate, 1, false);
      }

      const trPrMatch = rowXml.match(/<w:trPr[\s\S]*?<\/w:trPr>/);
      const trPr = trPrMatch ? trPrMatch[0] : '';
      const trOpenMatch = rowXml.match(/<w:tr(\s[^>]*)?>/);
      const trOpen = trOpenMatch ? trOpenMatch[0] : '<w:tr>';
      updatedRows.set(r, `${trOpen}${trPr}${cells.join('')}</w:tr>`);
    }

    let rebuiltT1 = '';
    let cursor = 0;
    for (let i = 0; i < directRows.length; i++) {
      rebuiltT1 += t1Xml.substring(cursor, directRows[i].start);
      rebuiltT1 += updatedRows.get(i) ?? directRows[i].xml;
      cursor = directRows[i].end;
    }
    rebuiltT1 += t1Xml.substring(cursor);
    if (!this.hasBalancedWordStructure(rebuiltT1)) return docXml;
    return docXml.substring(0, tblStart) + rebuiltT1 + docXml.substring(tblEnd);
  }

  private fillCellParagraph(tcXml: string, text: string, paraIndex: number = 0, isBold: boolean = false): string {
    const pMatches = [...tcXml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)];
    if (pMatches.length === 0) return tcXml;
    const targetP = pMatches[paraIndex] || pMatches[pMatches.length - 1];
    const targetPXml = targetP[0];

    const pPrMatch = targetPXml.match(/<w:pPr[\s\S]*?<\/w:pPr>/);
    const pPr = pPrMatch ? pPrMatch[0] : '<w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>';

    const boldXml = isBold ? '<w:b/><w:bCs/>' : '';
    const newP = `<w:p>${pPr}<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>${boldXml}<w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;

    return tcXml.replace(targetPXml, () => newP);
  }

  private appendToLastParagraph(tcXml: string, text: string, isBold: boolean = true): string {
    const pMatches = [...tcXml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)];
    if (pMatches.length === 0) return tcXml;
    const targetPXml = pMatches[pMatches.length - 1][0];
    const pEndIdx = targetPXml.lastIndexOf('</w:p>');
    if (pEndIdx === -1) return tcXml;

    const boldXml = isBold ? '<w:b/><w:bCs/>' : '';
    const runXml = `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>${boldXml}<w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve"> ${escapeXml(text)}</w:t></w:r>`;
    const newP = targetPXml.substring(0, pEndIdx) + runXml + '</w:p>';
    return tcXml.replace(targetPXml, () => newP);
  }

  /**
   * Build Generic Materials table rows (Table 6)
   */
  private buildGenericMaterialRowsXml(items: any[]): string {
    const offeredItems = (items || []).filter((i: any) => i.presentedQty > 0);
    const listToRender = offeredItems.length > 0 ? offeredItems : (items || []);

    const blankRow = `<w:tr w:rsidR="00BA3CA3" w:rsidRPr="007863FA" w:rsidTr="003A37F9">
  <w:trPr><w:cantSplit/><w:trHeight w:val="429"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="3185" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="7592" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p>
  </w:tc>
</w:tr>`;

    const rows = listToRender.map((item, idx) => {
      const tag = escapeXml(item.tagNumber || `Item-${idx + 1}`);
      const descParts = [
        item.sizeInch,
        item.valveSeries,
        item.rating,
        item.bodyMaterial,
        item.itemName || ''
      ].filter(Boolean);
      const desc = escapeXml(descParts.join(' ') || item.itemDescription || '');

      return `<w:tr w:rsidR="00BA3CA3" w:rsidRPr="007863FA" w14:paraId="60D020C6" w14:textId="77777777" w:rsidTr="003A37F9">
  <w:trPr><w:cantSplit/><w:trHeight w:val="429"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="3185" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr><w:t>${tag}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="7592" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr><w:t>${desc}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    });

    if (rows.length === 0) {
      rows.push(blankRow);
    }
    return rows.join('\n');
  }

  /**
   * Build Materials Inspected table rows (Table 7)
   */
  private buildMaterialRowsXml(items: any[]): string {
    const offeredItems = (items || []).filter((i: any) => i.presentedQty > 0);
    const listToRender = offeredItems.length > 0 ? offeredItems : (items || []);

    const blankRow = `<w:tr w:rsidR="00737F9A" w:rsidTr="00BA3CA3">
  <w:trPr><w:cantSplit/><w:trHeight w:val="450"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1145" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1701" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2835" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1441" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1275" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1134" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1269" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
</w:tr>`;

    const rows = listToRender.map((item, idx) => {
      const poItem = escapeXml(item.poItemNo || `'${idx + 1}`);
      const tag = escapeXml(item.tagNumber || `Item-${idx + 1}`);
      const name = escapeXml(item.itemName || item.itemDescription || '');
      const ordQty = item.orderedQty ? String(item.orderedQty) : '';
      const presQty = item.presentedQty ? String(item.presentedQty) : '1';
      const accThis = item.acceptedThisVisit ? String(item.acceptedThisVisit) : presQty;
      const accTotal = item.acceptedToDate ? String(item.acceptedToDate) : accThis;

      return `<w:tr w:rsidR="00737F9A" w14:paraId="3AA9BD4E" w14:textId="77777777" w:rsidTr="00BA3CA3">
  <w:trPr><w:cantSplit/><w:trHeight w:val="450"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1145" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${poItem}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1701" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr><w:t>${tag}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2835" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="18"/></w:rPr><w:t>${name}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1441" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${ordQty}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1275" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${presQty}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1134" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="2" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${accThis}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1269" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="2" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${accTotal}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    });

    if (rows.length === 0) {
      rows.push(blankRow);
    }
    return rows.join('\n');
  }

  /**
   * Build Scope of Inspection table rows (ONLY attended activities)
   */
  private buildScopeRowsXml(inspection: any, activities: any[]): string {
    // Only offered items
    const offeredItems = (inspection.items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
    const itemsStr = escapeXml((offeredItems.length ? offeredItems : inspection.items)?.map((i: any) => i.tagNumber || i.itemName).filter(Boolean).join(', ') || inspection.materialDescription || '');

    const blankRow = `<w:tr w:rsidR="00737F9A">
  <w:trPr><w:cantSplit/><w:trHeight w:val="333"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="1006" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2835" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3119" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2670" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1147" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
</w:tr>`;

    const rows = activities.map((act: any) => {
      const result = inspection.results?.find((r: any) => r.activityId === act.id);
      const actName = act.activityName || '';
      const isPressureOrLeakage = /hydro|pressure|shell|seat|leak|strength|body mount/i.test(actName);
      const isPaintingOrDft = /paint|dft|coating|surface/i.test(actName);

      let resultText = 'Acceptable';
      if (result) {
        if (result.remarks && result.remarks.trim().length > 3) {
          resultText = result.remarks.trim();
        } else if (isPressureOrLeakage) {
          const parts: string[] = [result.status === 'ACCEPTABLE' ? 'Acceptable' : (result.status || 'Acceptable')];
          if (result.testPressure) parts.push(`Pressure: ${result.testPressure} ${result.pressureUnit || 'bar'}`);
          if (result.testMedium) parts.push(`Medium: ${result.testMedium}`);
          if (result.holdingTimeMin) parts.push(`Hold: ${result.holdingTimeMin} min`);
          if (result.leakageObserved) parts.push(`Leakage: ${result.leakageObserved}`);
          resultText = parts.join(' - ');
        } else if (isPaintingOrDft) {
          resultText = 'Acceptable - DFT within limits';
        } else {
          resultText = result.status === 'ACCEPTABLE' || !result.status ? 'Acceptable' : (result.status === 'PENDING' ? 'Conform to approved ITP / Acceptable' : result.status);
        }
      } else if (act.status) {
        if (isPaintingOrDft) {
          resultText = 'Acceptable - DFT within limits';
        } else {
          resultText = act.status === 'ACCEPTABLE' ? 'Acceptable' : (act.status === 'PENDING' ? 'Conform to approved ITP / Acceptable' : act.status);
        }
      }

      const clauseShort = (act.clauseNumber || '').split(' ')[0];

      return `<w:tr w:rsidR="00737F9A">
  <w:trPr><w:cantSplit/><w:trHeight w:val="333"/></w:trPr>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="1006" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(act.clauseNumber)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="2835" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(act.activityName)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="3119" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${itemsStr}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="2670" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(resultText)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="1147" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>CLAUSE ${escapeXml(clauseShort)}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    });

    if (rows.length === 0) {
      rows.push(blankRow);
    }
    return rows.join('\n');
  }

  /**
   * Build clean Documents Used table in OpenXML format from actual inspection documents, RFI, ITP, and PO
   */
  private buildDocumentsTableXml(inspection: any, project: any, itpNo?: string, itpRev?: string): string {
    const itpDoc = itpNo || inspection.itpNumber || (project as any).itpNumber || '';
    const effectiveRev = itpRev || inspection.itpRevision || (project as any).itpRevision || '';

    const docs: { no: string; rev: string; title: string }[] = [];
    if (inspection.rfiDocument || inspection.notificationNo || inspection.reportNumber) {
      docs.push({
        no: inspection.notificationNo || inspection.rfiDocument?.originalFilename || inspection.reportNumber || 'RFI',
        rev: (inspection as any).rfiRevision || '0',
        title: inspection.rfiDocument?.title || 'Request For Inspection (RFI)',
      });
    }
    if (itpDoc || inspection.itpDocument) {
      docs.push({
        no: itpDoc || inspection.itpDocument?.originalFilename || '',
        rev: effectiveRev || '0',
        title: inspection.itpDocument?.title || 'Inspection and Test Plan (ITP)',
      });
    }
    if (project.poNumber) {
      docs.push({
        no: project.poNumber,
        rev: (project as any).poRevision || '0',
        title: 'Purchase Order',
      });
    }
    for (const d of (inspection.documents || [])) {
      if (d.id === inspection.rfiDocumentId || d.id === inspection.itpDocumentId) continue;
      docs.push({
        no: d.originalFilename || d.title || '',
        rev: '0',
        title: d.documentType || d.title || 'Reference Document',
      });
    }
    if (docs.length === 0) {
      docs.push({ no: '', rev: '', title: '' });
    }

    const rowsXml = docs.map(d => `<w:tr w:rsidR="00BA788A">
  <w:trPr><w:cantSplit/><w:trHeight w:val="333"/></w:trPr>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="2698" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(d.no)}</w:t></w:r></w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="1143" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(d.rev)}</w:t></w:r></w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="4878" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(d.title)}</w:t></w:r></w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="2058" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>Approved</w:t></w:r></w:p>
  </w:tc>
</w:tr>`).join('\n');

    return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="10777" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2698"/><w:gridCol w:w="1143"/><w:gridCol w:w="4878"/><w:gridCol w:w="2058"/></w:tblGrid>
<w:tr w:rsidR="00BA788A"><w:trPr><w:tblHeader/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="2698" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>DOCUMENT NO.</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1143" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>REV</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="4878" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>DOCUMENT TITLE</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2058" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>STATUS</w:t></w:r></w:p></w:tc>
</w:tr>
${rowsXml}
</w:tbl>`;
  }

  /**
   * Build Attendees table rows
   */
  private buildAttendeesXml(attendees: any[]): string {
    const listToRender = (attendees && attendees.length > 0) ? [...attendees] : [];

    const blankRow = `<w:tr w:rsidR="00737F9A">
  <w:trPr><w:cantSplit/><w:trHeight w:val="320"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="3119" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3898" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="3783" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t></w:t></w:r></w:p></w:tc>
</w:tr>`;

    const rows = listToRender.map(a => {
      const orgInfo = a.representedOrg && a.representedOrg.trim() ? ` (OBO ${escapeXml(a.representedOrg.trim())})` : '';
      const compText = `${escapeXml(a.company || '')}${orgInfo}`;

      return `<w:tr w:rsidR="00737F9A">
  <w:trPr><w:cantSplit/><w:trHeight w:val="320"/></w:trPr>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="3119" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p>
      <w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(a.name || '')}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="3898" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p>
      <w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${compText}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr>
      <w:tcW w:w="3783" w:type="dxa"/>
      <w:tcBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>
      </w:tcBorders>
      <w:vAlign w:val="center"/>
    </w:tcPr>
    <w:p>
      <w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(a.title || '')}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    });

    if (rows.length === 0) {
      rows.push(blankRow);
    }
    return rows.join('\n');
  }

  /**
   * Helper to inspect image buffer and determine pixel width and height
   */
  private getImageDimensions(buf: Buffer): { width: number; height: number } {
    try {
      // 1. PNG: 89 50 4E 47 0D 0A 1A 0A
      if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
        const width = buf.readUInt32BE(16);
        const height = buf.readUInt32BE(20);
        if (width > 0 && height > 0) return { width, height };
      }

      // 2. JPEG: FF D8
      if (buf.length > 4 && buf[0] === 0xFF && buf[1] === 0xD8) {
        let offset = 2;
        while (offset < buf.length - 8) {
          if (buf[offset] !== 0xFF) {
            offset++;
            continue;
          }
          const marker = buf[offset + 1];
          // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC)
          if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
            const height = buf.readUInt16BE(offset + 5);
            const width = buf.readUInt16BE(offset + 7);
            if (width > 0 && height > 0) return { width, height };
          }
          if (offset + 4 > buf.length) break;
          const segmentLength = buf.readUInt16BE(offset + 2);
          if (segmentLength < 2) break;
          offset += 2 + segmentLength;
        }
      }

      // 3. WebP: RIFF ... WEBP
      if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const type = buf.toString('ascii', 12, 16);
        if (type === 'VP8X' && buf.length >= 30) {
          const width = 1 + buf.readUIntLE(24, 3);
          const height = 1 + buf.readUIntLE(27, 3);
          if (width > 0 && height > 0) return { width, height };
        } else if (type === 'VP8 ' && buf.length >= 30) {
          const width = buf.readUInt16LE(26) & 0x3fff;
          const height = buf.readUInt16LE(28) & 0x3fff;
          if (width > 0 && height > 0) return { width, height };
        }
      }
    } catch (err) {
      console.error('Error determining image dimensions:', err);
    }

    // Default fallback: landscape 4:3
    return { width: 1600, height: 1200 };
  }

  /**
   * Resolve photo path checking direct path and multiple fallback storage candidate directories
   */
  private resolvePhotoPath(storageKey: string): string {
    if (!storageKey) return '';
    if (fs.existsSync(storageKey)) return storageKey;
    const resolved = path.resolve(storageKey);
    if (fs.existsSync(resolved)) return resolved;
    const base = path.basename(storageKey);
    const storageDir = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');
    const candidates = [
      path.join(storageDir, 'photos', base),
      path.join(process.cwd(), 'storage', 'photos', base),
      path.resolve(__dirname, '../../storage/photos', base),
      path.resolve(__dirname, '../storage/photos', base),
      path.resolve(__dirname, '../../../storage/photos', base),
    ];
    for (const cand of candidates) {
      if (cand && fs.existsSync(cand)) return cand;
    }
    return '';
  }

  /**
   * Embed uploaded photos into Word DOCX and build clean 2-column photo table.
   * Keeps natural aspect ratio for landscape without stretching; adjusts portrait photos.
   * Returns both full tableXml and inner rowsXml for preserving template table header rows.
   */
  private async embedUploadedPhotos(zip: JSZip, photos: any[]): Promise<{ tableXml: string; rowsXml: string; hasPhotos: boolean }> {
    // 1. Update relationships
    const relsPath = 'word/_rels/document.xml.rels';
    const relsEntry = zip.file(relsPath);
    let relsXml = relsEntry
      ? await relsEntry.async('string')
      : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';

    // Ensure [Content_Types].xml has mappings for jpeg, jpg, png
    const typesPath = '[Content_Types].xml';
    const typesEntry = zip.file(typesPath);
    if (typesEntry) {
      let typesXml = await typesEntry.async('string');
      let modifiedTypes = false;
      if (!typesXml.includes('Extension="jpg"')) {
        typesXml = typesXml.replace('</Types>', '<Default Extension="jpg" ContentType="image/jpeg"/></Types>');
        modifiedTypes = true;
      }
      if (!typesXml.includes('Extension="jpeg"')) {
        typesXml = typesXml.replace('</Types>', '<Default Extension="jpeg" ContentType="image/jpeg"/></Types>');
        modifiedTypes = true;
      }
      if (!typesXml.includes('Extension="png"')) {
        typesXml = typesXml.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>');
        modifiedTypes = true;
      }
      if (modifiedTypes) {
        zip.file(typesPath, typesXml);
      }
    }

    const photoCards: { rId: string; caption: string; widthPt: number; heightPt: number }[] = [];

    for (let i = 0; i < photos.length; i++) {
      const p = photos[i];
      try {
        let buf: Buffer | null = null;
        let ext = 'jpeg';

        // 1. Try disk storage path first (fast, zero DB memory bloat)
        const filePath = this.resolvePhotoPath(p.storageKey);
        if (filePath && fs.existsSync(filePath)) {
          try {
            buf = fs.readFileSync(filePath);
            const fileExt = path.extname(filePath).toLowerCase().replace('.', '');
            if (fileExt) ext = fileExt;
          } catch {}
        }

        // 2. Fallback to persistent database fileData fetched one-by-one (survives container restarts)
        if (!buf) {
          let fileData = p.fileData;
          if (!fileData && p.id) {
            try {
              const photoRow = await prisma.photo.findUnique({ where: { id: p.id }, select: { fileData: true } });
              fileData = photoRow?.fileData || null;
            } catch {}
          }
          if (fileData) {
            try {
              buf = Buffer.from(fileData, 'base64');
              const origExt = path.extname(p.originalFilename || p.storageKey || '').toLowerCase().replace('.', '');
              if (origExt) ext = origExt;
            } catch {}
          }
        }

        if (buf) {
          const mediaExt = ext === 'png' ? 'png' : 'jpeg';
          const mediaName = `insp_photo_${i + 1}.${mediaExt}`;
          const rId = `rIdInspPhoto_${i + 1}`;

          // Save image to zip
          zip.file(`word/media/${mediaName}`, buf);

          // Add relationship
          const relEntry = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${mediaName}"/>`;
          relsXml = relsXml.replace('</Relationships>', `${relEntry}</Relationships>`);

          // Compute natural aspect ratio in points (1 pt = 1/72 inch, native to Word VML):
          // Standard cell width in 2-column photo grid is ~255 pt.
          const { width, height } = this.getImageDimensions(buf);
          let widthPt = 250;
          let heightPt = 188;

          if (width && height && width > 0 && height > 0) {
            if (width >= height) {
              // Landscape (fits cleanly inside 5130 dxa = 256.5pt column; matches neighbor portrait height)
              widthPt = 230;
              heightPt = Math.max(115, Math.min(168, Math.round(widthPt * (height / width))));
            } else {
              // Portrait (compact height keeps side-by-side photo rows balanced without huge vertical whitespace)
              heightPt = 172;
              widthPt = Math.max(105, Math.min(220, Math.round(heightPt * (width / height))));
            }
          }

          photoCards.push({
            rId,
            caption: buildCleanPhotoCaption({
              rawCaption: p.caption,
              originalFilename: p.originalFilename,
              category: p.aiSuggestedCategory || p.category,
              index: i,
              total: photos.length,
            }),
            widthPt,
            heightPt,
          });
        }
      } catch { /* skip invalid photo */ }
    }

    zip.file(relsPath, relsXml);

    if (photoCards.length === 0) {
      return {
        tableXml: `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:i/><w:color w:val="7F7F7F"/><w:sz w:val="20"/></w:rPr><w:t>No photographs attached for this inspection report.</w:t></w:r></w:p>`,
        rowsXml: `<w:tr w:rsidR="00ED010A"><w:tc><w:tcPr><w:tcW w:w="10260" w:type="dxa"/><w:gridSpan w:val="2"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:i/><w:color w:val="7F7F7F"/><w:sz w:val="20"/></w:rPr><w:t>No photographs attached for this inspection report.</w:t></w:r></w:p></w:tc></w:tr>`,
        hasPhotos: false,
      };
    }

    // 2. Build 2-column table (10260 dxa aligns cleanly with Page/Section tables with crisp visible grid borders)
    const tcBorderXml = `<w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/></w:tcBorders>`;
    const tblBorderXml = `<w:tblBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="6" w:space="0" w:color="000000"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/></w:tblBorders>`;

    let rowsXml = '';
    for (let i = 0; i < photoCards.length; i += 2) {
      const left = photoCards[i];
      const right = photoCards[i + 1];

      // Row of images (cantSplit + keepNext keeps image pairs attached to their caption row below)
      const leftImg = left.rId
        ? this.buildImageXml(left.rId, i * 2 + 1050, left.widthPt, left.heightPt, left.caption)
        : `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:i/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr><w:t xml:space="preserve">[Photo Attached: ${escapeXml(left.caption)}]</w:t></w:r>`;
      const rightImg = right
        ? (right.rId
          ? this.buildImageXml(right.rId, i * 2 + 1051, right.widthPt, right.heightPt, right.caption)
          : `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:i/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr><w:t xml:space="preserve">[Photo Attached: ${escapeXml(right.caption)}]</w:t></w:r>`)
        : '';

      rowsXml += `<w:tr w:rsidR="00ED010A"><w:trPr><w:cantSplit/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="5130" w:type="dxa"/>${tcBorderXml}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:keepNext/><w:spacing w:before="40" w:after="40"/><w:jc w:val="center"/></w:pPr>${leftImg}</w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="5130" w:type="dxa"/>${tcBorderXml}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:keepNext/><w:spacing w:before="40" w:after="40"/><w:jc w:val="center"/></w:pPr>${rightImg}</w:p></w:tc>
</w:tr>`;

      // Row of captions (compact 8pt bold centered so long clause titles wrap cleanly without orphan chars)
      rowsXml += `<w:tr w:rsidR="00ED010A"><w:trPr><w:cantSplit/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="5130" w:type="dxa"/>${tcBorderXml}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr><w:t>${escapeXml(left.caption)}</w:t></w:r></w:p></w:tc>
  <w:tc><w:tcPr><w:tcW w:w="5130" w:type="dxa"/>${tcBorderXml}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr><w:t>${right ? escapeXml(right.caption) : ''}</w:t></w:r></w:p></w:tc>
</w:tr>`;
    }

    const tableXml = `<w:tbl><w:tblPr><w:tblW w:w="10260" w:type="dxa"/>${tblBorderXml}<w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid><w:gridCol w:w="5130"/><w:gridCol w:w="5130"/></w:tblGrid>${rowsXml}</w:tbl>`;

    return { tableXml, rowsXml, hasPhotos: true };
  }

  private buildImageXml(rId: string, docPrId: number, widthPt: number = 250, heightPt: number = 188, caption: string = 'Photo'): string {
    return `<w:r><w:pict><v:shape id="_x0000_i${docPrId}" type="#_x0000_t75" style="width:${widthPt}pt;height:${heightPt}pt"><v:imagedata r:id="${rId}" o:title="${escapeXml(caption)}"/></v:shape></w:pict></w:r>`;
  }

  /**
   * Build dynamic Equipment and Instrumentation Used table for Section 5.0
   */
  private buildEquipmentTableXml(instruments: any[]): string {
    const listToRender = (instruments && instruments.length > 0) ? instruments : [
      { instrumentName: 'NA', serialNumber: 'NA', certificateNo: 'NA', expiryDate: null },
    ];

    const rowsXml = listToRender.map(inst => {
      let expiryFormatted = 'NA';
      if (inst.expiryDate) {
        try {
          const d = new Date(inst.expiryDate);
          if (!isNaN(d.getTime())) {
            expiryFormatted = d.toLocaleDateString('en-GB');
          } else {
            expiryFormatted = String(inst.expiryDate);
          }
        } catch {
          expiryFormatted = String(inst.expiryDate);
        }
      }

      return `<w:tr w:rsidR="00BA788A">
  <w:trPr><w:cantSplit/><w:trHeight w:val="333"/></w:trPr>
  <w:tc>
    <w:tcPr><w:tcW w:w="4281" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(inst.instrumentName)}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr><w:tcW w:w="1825" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(inst.serialNumber || 'NA')}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr><w:tcW w:w="2328" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(inst.certificateNo || 'NA')}</w:t></w:r>
    </w:p>
  </w:tc>
  <w:tc>
    <w:tcPr><w:tcW w:w="2366" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
    <w:p><w:pPr><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/></w:rPr><w:t>${escapeXml(expiryFormatted)}</w:t></w:r>
    </w:p>
  </w:tc>
</w:tr>`;
    }).join('\n');

    return `<w:tbl>
  <w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="10800" w:type="dxa"/></w:tblPr>
  <w:tblGrid><w:gridCol w:w="4281"/><w:gridCol w:w="1825"/><w:gridCol w:w="2328"/><w:gridCol w:w="2366"/></w:tblGrid>
  <w:tr w:rsidR="00BA788A">
    <w:trPr><w:tblHeader/></w:trPr>
    <w:tc><w:tcPr><w:tcW w:w="4281" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>EQUIPMENT / INSTRUMENT DESCRIPTION</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="1825" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>SERIAL NO</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="2328" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>CALIBRATION CERT. NO.</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="2366" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/></w:rPr><w:t>EXPIRY DATE</w:t></w:r></w:p></w:tc>
  </w:tr>
  ${rowsXml}
</w:tbl>`;
  }

  /**
   * Update all header and footer files
   */
  /**
   * Update all header and footer files
   */
  private async updateHeadersAndFooters(zip: JSZip, inspection: any, project: any, dateLong: string, dateStr: string) {
    const files = Object.keys(zip.files).filter(f => f.includes('header') || f.includes('footer'));

    for (const file of files) {
      if (!file.endsWith('.xml')) continue;
      try {
        const fileEntry = zip.file(file);
        if (!fileEntry) continue;
        let content = await fileEntry.async('string');

        if (file.includes('header')) {
          content = this.updateHeaderXml(content, {
            reportNumber: inspection.reportNumber || '',
            reportDate: dateStr,
            customerName: project.customerName || '',
            jobNo: project.projectNumber || project.jobNo || '',
            rev: inspection.revisionNumber || '0',
            poNumber: project.poNumber || '',
            vendorName: project.supplierName || '',
          });
        } else if (file.includes('footer')) {
          content = this.updateFooterXml(content, dateStr, inspection.inspector?.fullName || '', inspection.reportNumber || '');
        }

        zip.file(file, stripInvalidXmlChars(content));
      } catch (err) {
        console.error(`Error updating header/footer ${file}:`, err);
      }
    }
  }

  /**
   * Normalize legacy Word RTL (<w:bidiVisual/>) + position:absolute VML shapes in KTI headers
   * (e.g. KTI Flash Inspection Report & KTI Timesheet header2.xml) into a clean LTR inline
   * 5-column table so Word, LibreOffice PDF, and docx-preview browser preview align identically.
   */
  public normalizeKtiFloatingHeader(xml: string): string {
    if (!xml.includes('position:absolute') || !xml.includes('<v:shape')) {
      return xml;
    }

    // Only target tables with the KTI 5-logo VML Row-1 header pattern (has bidiVisual or split 2985+7497 header row with rId1..rId5)
    const tblStart = xml.indexOf('<w:tbl>');
    const firstTrEnd = xml.indexOf('</w:tr>', tblStart);
    if (tblStart === -1 || firstTrEnd === -1) return xml;

    const headerTop = xml.substring(tblStart, firstTrEnd + 7);
    const hasKtiFiveLogos =
      headerTop.includes('r:id="rId1"') &&
      headerTop.includes('r:id="rId2"') &&
      headerTop.includes('r:id="rId3"') &&
      headerTop.includes('r:id="rId4"') &&
      headerTop.includes('r:id="rId5"') &&
      headerTop.includes('position:absolute');

    if (!hasKtiFiveLogos) return xml;

    const shapetypeMatch = headerTop.match(/<v:shapetype[\s\S]*?<\/v:shapetype>/);
    const shapetypeXml = shapetypeMatch
      ? shapetypeMatch[0]
      : '<v:shapetype id="_x0000_t75" coordsize="21600,21600" o:spt="75" o:preferrelative="t" path="m@4@5l@4@11@9@11@9@5xe" filled="f" stroked="f"><v:stroke joinstyle="miter"/><v:path o:extrusionok="f" gradientshapeok="t" o:connecttype="rect"/><o:lock v:ext="edit" aspectratio="t"/></v:shapetype>';

    const buildLogoCell = (
      colW: number,
      jc: 'left' | 'center' | 'right',
      shapeId: string,
      rId: string,
      wPt: string,
      hPt: string,
      includeShapeType = false
    ) =>
      `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/><w:tcBorders><w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/><w:right w:val="none"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="${jc}"/></w:pPr><w:r><w:rPr><w:noProof/></w:rPr><w:pict>${includeShapeType ? shapetypeXml : ''}<v:shape id="${shapeId}" type="#_x0000_t75" style="width:${wPt};height:${hPt};visibility:visible"><v:imagedata r:id="${rId}" o:title=""/></v:shape></w:pict></w:r></w:p></w:tc>`;

    const logoRowNestedTbl =
      `<w:tbl>` +
      `<w:tblPr><w:tblW w:w="10482" w:type="dxa"/><w:jc w:val="center"/><w:tblBorders><w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/><w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/></w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr>` +
      `<w:tblGrid><w:gridCol w:w="3400"/><w:gridCol w:w="960"/><w:gridCol w:w="1480"/><w:gridCol w:w="1340"/><w:gridCol w:w="3302"/></w:tblGrid>` +
      `<w:tr><w:trPr><w:trHeight w:val="1440"/></w:trPr>` +
      buildLogoCell(3400, 'left', 'Picture 2', 'rId4', '158pt', '62pt', true) +
      buildLogoCell(960, 'center', 'Picture 5', 'rId1', '38.85pt', '35.45pt') +
      buildLogoCell(1480, 'center', 'Picture 3', 'rId3', '62.1pt', '62.35pt') +
      buildLogoCell(1340, 'center', 'Picture 4', 'rId2', '51.05pt', '21.55pt') +
      buildLogoCell(3302, 'right', 'Picture 1', 'rId5', '153pt', '62.5pt') +
      `</w:tr></w:tbl>`;

    const normalizedRow1 =
      `<w:tr><w:trPr><w:trHeight w:val="1530"/><w:jc w:val="center"/></w:trPr>` +
      `<w:tc><w:tcPr><w:tcW w:w="10482" w:type="dxa"/><w:gridSpan w:val="3"/>` +
      `<w:tcBorders><w:bottom w:val="single" w:sz="36" w:space="0" w:color="0070C0"/></w:tcBorders>` +
      `<w:tcMar><w:top w:w="40" w:type="dxa"/><w:left w:w="60" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="60" w:type="dxa"/></w:tcMar>` +
      `<w:vAlign w:val="center"/></w:tcPr>` +
      logoRowNestedTbl +
      `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>` +
      `</w:tc></w:tr>`;

    const row1Start = xml.indexOf('<w:tr', tblStart);
    if (row1Start === -1) return xml;

    const tblHeadCleaned = xml.substring(tblStart, row1Start).replace(/<w:bidiVisual\s*\/>/g, '');
    return xml.substring(0, tblStart) + tblHeadCleaned + normalizedRow1 + xml.substring(firstTrEnd + 7);
  }

  private updateHeaderXml(xml: string, values: { reportNumber: string; reportDate: string; customerName: string; jobNo: string; rev?: string; poNumber?: string; vendorName?: string }): string {
    let result = this.normalizeKtiFloatingHeader(xml);

    function setCellAfter(labelRegex: RegExp, newValue: string) {
      const match = labelRegex.exec(result);
      if (!match) return;
      const labelPos = match.index;
      const labelTcEnd = result.indexOf('</w:tc>', labelPos);
      if (labelTcEnd === -1) return;
      const nextTcStart = result.indexOf('<w:tc', labelTcEnd);
      if (nextTcStart === -1) return;
      const nextTcEnd = result.indexOf('</w:tc>', nextTcStart);
      if (nextTcEnd === -1) return;

      const tcContent = result.substring(nextTcStart, nextTcEnd);
      const tcPrEnd = tcContent.indexOf('</w:tcPr>');
      const tcPr = tcPrEnd !== -1 ? tcContent.substring(0, tcPrEnd + 9) : '<w:tc><w:tcPr/>';

      const newTc = `${tcPr}<w:p><w:pPr><w:spacing w:before="40" w:after="40"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(newValue)}</w:t></w:r></w:p>`;

      result = result.substring(0, nextTcStart) + newTc + result.substring(nextTcEnd);
    }

    setCellAfter(/Report\s*No\s*:/i, values.reportNumber);
    setCellAfter(/Date\s*of\s*Report\s*:/i, values.reportDate);
    setCellAfter(/Customer\s*:/i, values.customerName);
    setCellAfter(/(EVO\s*)?Job\s*No\s*:/i, values.jobNo);

    // Safe direct text replacements for Wood P5-DBN and standard templates
    result = result.replace(/<w:t([^>]*)>IR-XXXX<\/w:t>/g, `<w:t$1>${escapeXml(values.reportNumber)}</w:t>`);
    result = result.replace(/<w:t([^>]*)>IR\s*<\/w:t>([\s\S]{0,450})<w:t([^>]*)>-XXXX<\/w:t>/g, `<w:t$1>${escapeXml(values.reportNumber)}</w:t>$2<w:t$3></w:t>`);
    result = result.replace(/<w:t([^>]*)>IR-XX<\/w:t>/g, `<w:t$1>${escapeXml(values.reportNumber)}</w:t>`);

    // Wood header2 top-right IR NO box ("P5-DBN- Vendor PO # - Vendor Name -IR-XXXX" OR completed report's "IR-P5.DBN-PO..."), avoid duplicating prefix
    const fullIrLine = values.reportNumber && /P5[-.]?DBN/i.test(values.reportNumber)
      ? values.reportNumber
      : `P5-DBN-${values.poNumber || 'PO'}-${values.vendorName || 'Vendor'}-${values.reportNumber || 'IR-001'}`;
    result = result.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (pXml) => {
      const plain = pXml.replace(/<[^>]+>/g, '');
      if (plain.includes('P5-DBN') || plain.includes('P5.DBN')) {
        if (/Vendor PO|Vendor Name|-IR-|P5[.\-]DBN[-.]?(?:PO|[0-9]{4,}|[A-Z0-9]{2,})/i.test(plain) && !/EPCM for Habshan|PROJECT 5/i.test(plain)) {
          const txt = /^\s*IR\s*NO/i.test(plain) ? `IR NO. : ${fullIrLine}` : fullIrLine;
          return this.fillCellParagraph(`<w:tc>${pXml}</w:tc>`, txt, 0, true).replace(/^<w:tc>|<\/w:tc>$/g, '');
        }
      }
      return pXml;
    });

    if (values.poNumber) {
      result = result.replace(/<w:t([^>]*)>Vendor PO #<\/w:t>/g, `<w:t$1>${escapeXml(values.poNumber)}</w:t>`);
    }
    if (values.vendorName) {
      result = result.replace(/<w:t([^>]*)>Vendor Name<\/w:t>/g, `<w:t$1>${escapeXml(values.vendorName)}</w:t>`);
    }
    result = result.replace(/<w:t([^>]*)>-IR-XXXX<\/w:t>/g, `<w:t$1>-${escapeXml(values.reportNumber)}</w:t>`);

    // Wood continuation header1.xml: Row 0 = [ORDER NO. | CONTRACT | CLIENT | ''], Row 1 = data cells by exact column index
    if (result.includes('INSPECTION REPORT (continuation)')) {
      const rows = [...result.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)].map(m => m[0]);
      if (rows.length >= 2) {
        const r0Tcs = [...rows[0].matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)].map(m => m[0]);
        if (r0Tcs.length >= 3) {
          const r0Text = r0Tcs.map(c => c.replace(/<[^>]+>/g, ' ')).join(' ');
          if (/LOA\s*[-:]|\bCONTRACT\s*-\s*\w|\bCLIENT\s*-\s*\w/i.test(r0Text)) {
            const tr0Open = rows[0].match(/<w:tr(\s[^>]*)?>/)?.[0] || '<w:tr>';
            const tr0Pr = rows[0].match(/<w:trPr[\s\S]*?<\/w:trPr>/)?.[0] || '';
            const c0Clean = this.fillCellPreservingStyle(r0Tcs[0], 'ORDER NO.');
            const c1Clean = this.fillCellPreservingStyle(r0Tcs[1], 'CONTRACT');
            const c2Clean = this.fillCellPreservingStyle(r0Tcs[2], 'CLIENT');
            const newRow0 = `${tr0Open}${tr0Pr}${c0Clean}${c1Clean}${c2Clean}${r0Tcs.slice(3).join('')}</w:tr>`;
            result = result.replace(rows[0], () => newRow0);
          }
        }
        const rowsAfterR0 = [...result.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)].map(m => m[0]);
        const r1Tcs = [...rowsAfterR0[1].matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)].map(m => m[0]);
        if (r1Tcs.length >= 3) {
          let newRow1 = rowsAfterR0[1];
          const updated0 = this.fillCellPreservingStyle(r1Tcs[0], values.poNumber || '');
          const updated1 = this.fillCellPreservingStyle(r1Tcs[1], values.jobNo || '');
          const updated2 = this.fillCellPreservingStyle(r1Tcs[2], values.customerName || '');
          const trOpenMatch = newRow1.match(/<w:tr(\s[^>]*)?>/);
          const trPrMatch = newRow1.match(/<w:trPr[\s\S]*?<\/w:trPr>/);
          const restCells = r1Tcs.slice(3).join('');
          newRow1 = `${trOpenMatch ? trOpenMatch[0] : '<w:tr>'}${trPrMatch ? trPrMatch[0] : ''}${updated0}${updated1}${updated2}${restCells}</w:tr>`;
          result = result.replace(rowsAfterR0[1], () => newRow1);
        }
      }
    }
    // Remove yellow highlights from header runs
    result = result.replace(/<w:highlight w:val="yellow"\/>/g, '');

    // For other templates with a single isolated cell containing IR-XX (safe regex that never crosses </w:tc>)
    const safeIrCellRegex = /<w:tc\b[^>]*>(?:(?!<\/w:tc>)[\s\S])*?\bIR-XX\b(?:(?!<\/w:tc>)[\s\S])*?<\/w:tc>/g;
    result = result.replace(safeIrCellRegex, (tcXml) => {
      if (tcXml.includes(values.reportNumber)) return tcXml;
      const tcPrMatch = tcXml.match(/<w:tcPr[\s\S]*?<\/w:tcPr>/);
      const tcPr = tcPrMatch ? tcPrMatch[0] : '<w:tcPr/>';
      return `<w:tc>${tcPr}<w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:color w:val="0070C0"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(values.reportNumber)}</w:t></w:r></w:p></w:tc>`;
    });

    // 2. Direct Rev cell replacement (cell following Rev #)
    const revLabelIdx = result.indexOf('Rev #');
    if (revLabelIdx !== -1) {
      const revTcEnd = result.indexOf('</w:tc>', revLabelIdx);
      if (revTcEnd !== -1) {
        const nextTcStart = result.indexOf('<w:tc', revTcEnd);
        const nextTcEnd = result.indexOf('</w:tc>', nextTcStart);
        if (nextTcStart !== -1 && nextTcEnd !== -1) {
          const nextTc = result.substring(nextTcStart, nextTcEnd + 7);
          const tcPrMatch = nextTc.match(/<w:tcPr[\s\S]*?<\/w:tcPr>/);
          const tcPr = tcPrMatch ? tcPrMatch[0] : '<w:tcPr/>';
          const newRevTc = `<w:tc>${tcPr}<w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(values.rev || '0')}</w:t></w:r></w:p></w:tc>`;
          result = result.substring(0, nextTcStart) + newRevTc + result.substring(nextTcEnd + 7);
        }
      }
    }

    // 3. Direct Date cell replacement (cell following Date: in header)
    const dateLabelIdx = result.indexOf('Date:');
    if (dateLabelIdx !== -1) {
      const dateTcEnd = result.indexOf('</w:tc>', dateLabelIdx);
      if (dateTcEnd !== -1) {
        const nextTcStart = result.indexOf('<w:tc', dateTcEnd);
        const nextTcEnd = result.indexOf('</w:tc>', nextTcStart);
        if (nextTcStart !== -1 && nextTcEnd !== -1) {
          const nextTc = result.substring(nextTcStart, nextTcEnd + 7);
          const tcPrMatch = nextTc.match(/<w:tcPr[\s\S]*?<\/w:tcPr>/);
          const tcPr = tcPrMatch ? tcPrMatch[0] : '<w:tcPr/>';
          const newDateTc = `<w:tc>${tcPr}<w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t>${escapeXml(values.reportDate)}</w:t></w:r></w:p></w:tc>`;
          result = result.substring(0, nextTcStart) + newDateTc + result.substring(nextTcEnd + 7);
        }
      }
    }

    return result;
  }

  private updateFooterXml(xml: string, footerDate: string, inspectorName: string = '', reportNumber: string = ''): string {
    let result = xml;

    // 1. Inspector Name replacement
    result = result.replace(/(Inspector Name:\s*<\/w:t>\s*<\/w:r>\s*<w:r[^>]*>\s*<w:rPr>[\s\S]*?<\/w:rPr>\s*<w:t>)[^<]*(<\/w:t>)/g, `$1${escapeXml(inspectorName)}$2`);
    if (result.includes('Inspector Name:')) {
      const inspIdx = result.indexOf('Inspector Name:');
      const inspTcEnd = result.indexOf('</w:tc>', inspIdx);
      if (inspIdx !== -1 && inspTcEnd !== -1) {
        const cellXml = result.substring(inspIdx, inspTcEnd);
        if (!cellXml.includes(inspectorName)) {
          const insertRun = `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:color w:val="0070C0"/><w:sz w:val="20"/></w:rPr><w:t>${escapeXml(inspectorName)}</w:t></w:r>`;
          const lastP = cellXml.lastIndexOf('</w:p>');
          if (lastP !== -1) {
            const updatedCell = cellXml.substring(0, lastP) + insertRun + cellXml.substring(lastP);
            result = result.substring(0, inspIdx) + updatedCell + result.substring(inspTcEnd);
          }
        }
      }
    }

    // Wood footer1.xml / footer2.xml: replace Word REF ISSUED / REF DATE field prompts cleanly (scoped strictly per <w:p>)
    if (result.includes('REF ISSUED') || result.includes('REF DATE')) {
      result = result.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (pXml) => {
        if (/REF\s+ISSUED\b/i.test(pXml)) {
          return this.fillCellParagraph(`<w:tc>${pXml}</w:tc>`, inspectorName || '', 0, false).replace(/^<w:tc>|<\/w:tc>$/g, '');
        }
        if (/REF\s+DATE\b/i.test(pXml)) {
          return this.fillCellParagraph(`<w:tc>${pXml}</w:tc>`, footerDate || '', 0, false).replace(/^<w:tc>|<\/w:tc>$/g, '');
        }
        return pXml;
      });
    }

    // Also handle Wood footers from LibreOffice-converted completed reports where ISSUED BY / DATE OF REPORT cells hold cached old name/stamp/date
    if (result.includes('ISSUED BY') || result.includes('DATE OF REPORT')) {
      result = this.setCellValueInNextCell(result, ['ISSUED BY'], inspectorName || '');
      result = this.setCellValueInNextCell(result, ['DATE OF REPORT'], footerDate || '');
    }

    // Strip stale raw template filename from bottom footer line (e.g., "IR-P5.DBN-PO.608200...doc" or "INSPECTION REPORT FORM.doc")
    if (reportNumber) {
      result = result.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (pXml) => {
        const plain = pXml.replace(/<[^>]+>/g, '').trim();
        if (/(?:\.docx?|INSPECTION REPORT FORM\.doc)/i.test(plain) && plain.length < 180) {
          return this.fillCellParagraph(`<w:tc>${pXml}</w:tc>`, `${reportNumber}.docx`, 0, false).replace(/^<w:tc>|<\/w:tc>$/g, '');
        }
        return pXml;
      });
    }

    // 2. Date replacement
    const tcRegex = /<w:tc[\s>][\s\S]*?<\/w:tc>/g;
    result = result.replace(tcRegex, (tcXml) => {
      const text = tcXml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      if (text.includes('mm/dd') || (text.includes('Date') && !text.includes('Inspection'))) {
        const paragraphs = tcXml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g);
        if (paragraphs && paragraphs.length >= 2) {
          const tcPrMatch = tcXml.match(/<w:tcPr[\s\S]*?<\/w:tcPr>/);
          const tcPr = tcPrMatch ? tcPrMatch[0] : '';
          const newSecondP = `<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="8640"/></w:tabs><w:jc w:val="center"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:bCs/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:bCs/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr><w:t>${escapeXml(footerDate)}</w:t></w:r></w:p>`;
          return `<w:tc>${tcPr}${paragraphs[0]}${newSecondP}</w:tc>`;
        }
      }
      return tcXml;
    });

    return result;
  }

  /**
   * Purge template sample photos and unreferenced relationships from the DOCX package.
   * Ensures zero leftover placeholder/sample images in generated reports and preview.
   * Preserves header logos, footer stamps, and newly embedded inspection photos.
   */
  private async cleanOrphanedMedia(zip: JSZip, docXml: string): Promise<void> {
    try {
      const relsPath = 'word/_rels/document.xml.rels';
      const relsEntry = zip.file(relsPath);
      if (relsEntry) {
        let relsXml = await relsEntry.async('string');
        const relRegex = /<Relationship\s+[^>]*?Id="([^"]+)"[^>]*?Target="([^"]+)"[^>]*\/>/g;
        let m;
        const toRemoveIds: string[] = [];
        while ((m = relRegex.exec(relsXml)) !== null) {
          const rId = m[1];
          const target = m[2];
          // Only check image relationships targeted at media/
          if (target.includes('media/') || m[0].includes('image')) {
            // Check if rId is actually used in docXml
            const isUsed = docXml.includes(`"${rId}"`) || docXml.includes(`=${rId} `) || docXml.includes(`>${rId}<`);
            if (!isUsed) {
              toRemoveIds.push(rId);
            }
          }
        }

        if (toRemoveIds.length > 0) {
          for (const rId of toRemoveIds) {
            const rx = new RegExp(`<Relationship\\b[^>]*?Id="${rId}"[^>]*\\/>`, 'g');
            relsXml = relsXml.replace(rx, '');
          }
          zip.file(relsPath, relsXml);
        }
      }

      // Collect all referenced media filenames across all .rels files in the archive
      const allRelsTexts: string[] = [];
      for (const name of Object.keys(zip.files)) {
        if (name.endsWith('.rels')) {
          const entry = zip.file(name);
          if (entry) {
            const txt = await entry.async('string');
            allRelsTexts.push(txt);
          }
        }
      }
      const combinedRels = allRelsTexts.join(' ');

      // Remove any word/media/ file not referenced in any .rels
      const mediaFiles = Object.keys(zip.files).filter(k => k.startsWith('word/media/'));
      for (const mf of mediaFiles) {
        const baseName = path.basename(mf);
        if (!combinedRels.includes(baseName)) {
          zip.remove(mf);
        }
      }
    } catch (err) {
      console.warn('Media cleanup warning (non-critical):', err);
    }
  }

  /**
   * Convert DOCX report to high-fidelity PDF using native Word COM (Windows) or LibreOffice
   */
  async convertToPdf(docPath: string): Promise<string> {
    const pdfPath = docPath.replace(/\.docx?$/i, '.pdf');
    if (fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 1000) {
      return pdfPath;
    }

    // 1. On Windows: Try Word COM via PowerShell script
    if (process.platform === 'win32') {
      const psScript = path.resolve(__dirname, '../../../convert_pdf.ps1');
      if (fs.existsSync(psScript)) {
        try {
          const { execSync } = require('child_process');
          execSync(
            `powershell -ExecutionPolicy Bypass -File "${psScript}" -InputPath "${docPath}" -OutputPath "${pdfPath}"`,
            { timeout: 60000, stdio: 'pipe' }
          );
          if (fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 1000) {
            return pdfPath;
          }
        } catch (err: any) {
          console.warn('[ReportService] Word COM PDF conversion warning:', err?.message || err);
        }
      }
    }

    // 2. Try LibreOffice headless if available (execFileSync avoids shell quoting issues with parens/spaces)
    const outDir = path.dirname(pdfPath);
    const loBins = process.platform === 'win32'
      ? ['soffice', 'C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe']
      : ['soffice', 'libreoffice', '/usr/bin/soffice', '/usr/bin/libreoffice'];
    for (const bin of loBins) {
      try {
        execFileSync(bin, ['--headless', '--norestore', '--invisible', '--convert-to', 'pdf', '--outdir', outDir, docPath], { timeout: 60000, stdio: 'pipe' });
        if (fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 1000) {
          return pdfPath;
        }
      } catch {}
    }

    throw new Error('PDF conversion failed: Neither Microsoft Word COM nor LibreOffice is available on the server.');
  }

  /**
   * Read saved KTI Timesheet data for an inspection (if any)
   */
  getSavedTimesheetData(inspectionId: string): Partial<TimesheetData> | null {
    const safeId = path.basename(inspectionId);
    const filePath = path.join(TIMESHEETS_DIR, `${safeId}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  }

  /**
   * Save KTI Timesheet data for an inspection to disk storage
   */
  saveTimesheetData(inspectionId: string, data: Partial<TimesheetData>): Partial<TimesheetData> {
    const safeId = path.basename(inspectionId);
    if (!fs.existsSync(TIMESHEETS_DIR)) fs.mkdirSync(TIMESHEETS_DIR, { recursive: true });
    const filePath = path.join(TIMESHEETS_DIR, `${safeId}.json`);
    const existing = this.getSavedTimesheetData(inspectionId) || {};
    const merged = { ...existing, ...data, updatedAt: new Date().toISOString() };
    fs.writeFileSync(filePath, JSON.stringify(merged, null, 2), 'utf8');
    return merged;
  }

  /**
   * Build KTI Timesheet data automatically from inspection, project, RFI, ITP, and inspector records.
   * Leaves DETAILS OF INSPECTION TS blank by default unless user supplies rows or existing saved data has them.
   */
  async autofillTimesheetData(inspectionId: string, includeDefaultDayRow: boolean = false): Promise<TimesheetData> {
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        project: true,
        inspector: true,
        items: true,
        activities: true,
        rfiDocument: { include: { extractions: true } },
        itpDocument: { include: { extractions: true } },
      },
    });
    if (!inspection) throw new Error('Inspection not found');

    let rfiExtracted: any = {};
    if (inspection.rfiDocument?.extractions?.[0]?.extractedData) {
      try { rfiExtracted = JSON.parse(inspection.rfiDocument.extractions[0].extractedData); } catch {}
    }
    let itpExtracted: any = {};
    if (inspection.itpDocument?.extractions?.[0]?.extractedData) {
      try { itpExtracted = JSON.parse(inspection.itpDocument.extractions[0].extractedData); } catch {}
    }

    const project = inspection.project || ({} as any);
    const activeDate = new Date(inspection.startDate || Date.now());
    const dateSlash = `${String(activeDate.getDate()).padStart(2, '0')}/${String(activeDate.getMonth() + 1).padStart(2, '0')}/${activeDate.getFullYear()}`;
    const dateDot = `${String(activeDate.getDate()).padStart(2, '0')}.${String(activeDate.getMonth() + 1).padStart(2, '0')}.${activeDate.getFullYear()}`;

    const clientRfi = inspection.notificationNo || rfiExtracted.notificationNo || rfiExtracted.rfiNumber || '';
    const rawReportNo = (inspection.reportNumber && inspection.reportNumber !== '001') ? inspection.reportNumber : clientRfi;
    const irRef = rawReportNo ? (rawReportNo.toUpperCase().startsWith('IR-') ? rawReportNo : `IR-${rawReportNo}`) : '';
    const tsBase = (clientRfi || rawReportNo || '').replace(/^IR-/i, '').replace(/^KTI-TS-/i, '');
    const tsNumber = tsBase ? `KTI-TS-${tsBase}` : '';

    const itemsSummary = inspection.materialDescription ||
      rfiExtracted.materialDescription ||
      itpExtracted.materialDescription ||
      (inspection.items || []).map((i: any) => i.itemName || i.tagNumber).filter(Boolean).slice(0, 3).join(', ') ||
      '';

    const vendorName = project.supplierName || rfiExtracted.supplierName || rfiExtracted.vendorName || itpExtracted.supplier || '';
    const location = inspection.location || project.supplierAddress || rfiExtracted.inspectionLocation || '';
    const isKtiOrg = /kti/i.test(inspection.inspector?.organization || '') || /kti/i.test(inspection.selectedTemplate || '');

    const detailsRows: TimesheetDayRow[] = includeDefaultDayRow ? [{
      srNo: '1',
      inspectionDate: dateDot,
      travelFrom: '',
      travelTo: [vendorName, location].filter(Boolean).join(', '),
      inspectionHrs: inspection.workingHours ? String(inspection.workingHours).padStart(2, '0') : '',
      reportingHrs: '',
      travelHrs: inspection.travelHours ? String(inspection.travelHours).padStart(2, '0') : '',
      extraHrs: '00',
      kmRoundTrip: inspection.travelDistanceKm ? `${inspection.travelDistanceKm} KM` : '',
      remarks: 'NIL',
    }] : [];

    return {
      providedByKti: isKtiOrg,
      tsNumber,
      tsIssueDate: dateSlash,
      dayShift: true,
      nightShift: false,
      clientName: project.epcContractor || rfiExtracted.contractorName || project.customerName || rfiExtracted.clientName || '',
      clientRfiNo: clientRfi,
      projectName: project.projectName || rfiExtracted.projectName || itpExtracted.projectName || '',
      projectNumber: (project.projectNumber && project.projectNumber !== 'Not specified' ? project.projectNumber : '') || rfiExtracted.projectNumber || itpExtracted.projectNumber || '',
      inspectionLocation: location,
      vendorName,
      vendorContactPerson: (project as any).contactPerson || rfiExtracted.contactPerson || '',
      subVendorName: (project as any).subSupplierName || rfiExtracted.subVendor || '',
      itemsInspected: itemsSummary,
      country: (inspection as any).country || rfiExtracted.country || '',
      repeatVisitRequired: false,
      inspectorName: inspection.inspector?.fullName || rfiExtracted.inspectorName || '',
      irReferenceNo: irRef,
      ktiJobNo: '',
      clientToKtiPoNo: '',
      poDateToKti: '',
      ktiInvoiceNo: '',
      leaveDetailsBlank: !includeDefaultDayRow,
      detailsRows,
      totalNormalManDays: includeDefaultDayRow ? '01' : '',
      totalNormalHrs: '',
      totalOffDaysWorked: '00',
      totalExtraHrs: '00',
      totalOffDaysHrs: '00',
      divisionManagerName: '',
      clientApproverName: '',
      supportedAttachments: 'Client RFI signed off copy by all inspection event attendees.',
      includePhotos: false,
    };
  }

  /**
   * Build DETAILS OF INSPECTION TS table rows (each inspection day uses a 2-row From / To pair)
   */
  private buildTimesheetDetailsRowsXml(rows: TimesheetDayRow[], leaveBlank: boolean): string {
    const targetRows: TimesheetDayRow[] = (!leaveBlank && Array.isArray(rows) && rows.length > 0)
      ? rows
      : [
          { srNo: '', inspectionDate: '', travelFrom: '', travelTo: '', inspectionHrs: '', reportingHrs: '', travelHrs: '', extraHrs: '', kmRoundTrip: '', remarks: '' },
          { srNo: '', inspectionDate: '', travelFrom: '', travelTo: '', inspectionHrs: '', reportingHrs: '', travelHrs: '', extraHrs: '', kmRoundTrip: '', remarks: '' },
        ];

    const cellP = (val: string, align: string = 'center', bold: boolean = false) =>
      `<w:p><w:pPr><w:spacing w:before="20" w:after="20" w:line="220" w:lineRule="auto"/><w:jc w:val="${align}"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>${bold ? '<w:b/><w:bCs/>' : ''}<w:sz w:val="15"/><w:szCs w:val="15"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>${bold ? '<w:b/><w:bCs/>' : ''}<w:sz w:val="15"/><w:szCs w:val="15"/></w:rPr><w:t xml:space="preserve">${escapeXml(val || '')}</w:t></w:r></w:p>`;

    return targetRows.map((row, idx) => {
      const sr = leaveBlank ? '' : (row.srNo || String(idx + 1));
      const dt = leaveBlank ? '' : (row.inspectionDate || '');
      const from = leaveBlank ? '' : (row.travelFrom || '');
      const to = leaveBlank ? '' : (row.travelTo || '');
      const inspH = leaveBlank ? '' : (row.inspectionHrs || '');
      const repH = leaveBlank ? '' : (row.reportingHrs || '');
      const travH = leaveBlank ? '' : (row.travelHrs || '');
      const extH = leaveBlank ? '' : (row.extraHrs || '');
      const km = leaveBlank ? '' : (row.kmRoundTrip || '');
      const rem = leaveBlank ? '' : (row.remarks || '');

      return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="260"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="500" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(sr, 'center', true)}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1250" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(dt, 'center', true)}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="650" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>${cellP('From', 'center')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2450" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>${cellP(from, 'left')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="900" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(inspH, 'center')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="900" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(repH, 'center')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="800" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(travH, 'center')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="800" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(extH, 'center')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="950" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(km, 'center')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1282" w:type="dxa"/><w:vMerge w:val="restart"/><w:vAlign w:val="center"/></w:tcPr>${cellP(rem, 'center')}</w:tc>
</w:tr>
<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="260"/></w:trPr>
  <w:tc><w:tcPr><w:tcW w:w="500" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1250" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="650" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>${cellP('To', 'center')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="2450" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>${cellP(to, 'left')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="900" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="900" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="800" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="800" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="950" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
  <w:tc><w:tcPr><w:tcW w:w="1282" w:type="dxa"/><w:vMerge/></w:tcPr>${cellP('')}</w:tc>
</w:tr>`;
    }).join('\n');
  }

  /**
   * Generate KTI Timesheet (TS) Word document (.docx) from inspection data and optional user overrides.
   */
  async generateTimesheet(
    inspectionId: string,
    options?: { templateName?: string; timesheetData?: Partial<TimesheetData> }
  ): Promise<string> {
    const generationStartTime = Date.now();
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        project: true,
        inspector: true,
        items: true,
        photos: true,
        documents: true,
      },
    });
    if (!inspection) throw new Error('Inspection not found');

    const autoData = await this.autofillTimesheetData(inspectionId, false);
    const savedData = this.getSavedTimesheetData(inspectionId) || {};
    const overrideData = options?.timesheetData || {};

    const ts: TimesheetData = {
      ...autoData,
      ...savedData,
      ...overrideData,
      detailsRows: Array.isArray(overrideData.detailsRows)
        ? overrideData.detailsRows
        : Array.isArray(savedData.detailsRows)
          ? savedData.detailsRows
          : autoData.detailsRows,
    };

    // Compute totals automatically when detail rows are present (unless blank)
    const parseNum = (v: any) => {
      const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
      return isNaN(n) ? 0 : n;
    };
    const activeRows = (!ts.leaveDetailsBlank && Array.isArray(ts.detailsRows)) ? ts.detailsRows : [];
    const computedManDays = activeRows.length > 0 ? String(activeRows.length).padStart(2, '0') : '';
    const computedNormalHrs = activeRows.length > 0
      ? String(activeRows.reduce((sum, r) => sum + parseNum(r.inspectionHrs) + parseNum(r.reportingHrs) + parseNum(r.travelHrs), 0)).padStart(2, '0')
      : '';
    const computedExtraHrs = activeRows.length > 0
      ? String(activeRows.reduce((sum, r) => sum + parseNum(r.extraHrs), 0)).padStart(2, '0')
      : (ts.totalExtraHrs || '00');

    const totalManDays = (ts.totalNormalManDays && ts.totalNormalManDays.trim()) ? ts.totalNormalManDays : computedManDays;
    const totalNormalHrs = (ts.totalNormalHrs && ts.totalNormalHrs.trim()) ? ts.totalNormalHrs : computedNormalHrs;
    const totalExtraHrs = (ts.totalExtraHrs && ts.totalExtraHrs.trim() && activeRows.length === 0) ? ts.totalExtraHrs : computedExtraHrs;
    const totalOffDays = ts.totalOffDaysWorked ?? '00';
    const totalOffDaysHrs = ts.totalOffDaysHrs ?? '00';

    const requestedTpl = options?.templateName || 'KTI-TS-01REV05-Timesheet.docx';
    const tplPath = fs.existsSync(path.join(TEMPLATES_DIR, requestedTpl))
      ? path.join(TEMPLATES_DIR, requestedTpl)
      : path.join(TEMPLATES_DIR, 'KTI-TS-01REV05-Timesheet.docx');

    if (!fs.existsSync(tplPath)) {
      throw new Error(`Timesheet template not found at "${tplPath}"`);
    }

    const zip = await JSZip.loadAsync(fs.readFileSync(tplPath));
    const docXmlEntry = zip.file('word/document.xml');
    if (!docXmlEntry) throw new Error('Invalid Timesheet DOCX template: missing word/document.xml');
    let docXml = await docXmlEntry.async('string');

    // 1. Replace {{TS_*}} token placeholders (used by KTI-TS-01REV05-Timesheet.docx)
    const tokenMap: Record<string, string> = {
      TS_NO: ts.tsNumber || '',
      TS_ISSUE_DATE: ts.tsIssueDate || '',
      TS_CLIENT_NAME: ts.clientName || '',
      TS_VENDOR_NAME: ts.vendorName || '',
      TS_CLIENT_RFI: ts.clientRfiNo || '',
      TS_VENDOR_CONTACT: ts.vendorContactPerson || '',
      TS_PROJECT_NAME: ts.projectName || '',
      TS_SUB_VENDOR: ts.subVendorName || '-',
      TS_PROJECT_NO: ts.projectNumber || '',
      TS_ITEMS_INSPECTED: ts.itemsInspected || '',
      TS_LOCATION: ts.inspectionLocation || '',
      TS_COUNTRY: ts.country || '',
      TS_INSPECTOR_NAME: ts.inspectorName || '',
      TS_CLIENT_PO_NO: ts.clientToKtiPoNo || '-',
      TS_IR_REF: ts.irReferenceNo || '',
      TS_PO_DATE: ts.poDateToKti || '-',
      TS_KTI_JOB_NO: ts.ktiJobNo || 'NA',
      TS_INVOICE_NO: ts.ktiInvoiceNo || '-',
      TS_TOTAL_MAN_DAYS: totalManDays,
      TS_TOTAL_NORMAL_HRS: totalNormalHrs,
      TS_TOTAL_EXTRA_HRS: totalExtraHrs,
      TS_TOTAL_OFF_DAYS: totalOffDays,
      TS_TOTAL_OFF_DAYS_HRS: totalOffDaysHrs,
      TS_INSPECTOR_SIGN_NAME: (ts.inspectorName || '').toUpperCase(),
      TS_MANAGER_NAME: ts.divisionManagerName || '',
      TS_CLIENT_APPROVER_NAME: ts.clientApproverName || '',
      TS_SIGN_DATE: ts.tsIssueDate || '',
      TS_SUPPORTED_ATTACHMENTS: ts.supportedAttachments || 'Client RFI signed off copy by all inspection event attendees.',
    };

    const hasTokenPlaceholders = /\{\{\s*TS_/i.test(docXml);
    for (const [key, val] of Object.entries(tokenMap)) {
      docXml = docXml.replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g'), escapeXml(val));
    }

    // 2. Also support label-based matching for custom uploaded KTI TS .docx templates
    if (!hasTokenPlaceholders) {
      docXml = this.setCellValueInNextCell(docXml, ['TS №', 'TS No'], ts.tsNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['TS ISSUE DATE'], ts.tsIssueDate || '');
      docXml = this.setCellValueInNextCell(docXml, ['CLIENT NAME'], ts.clientName || '');
      docXml = this.setCellValueInNextCell(docXml, ['VENDOR NAME'], ts.vendorName || '');
      docXml = this.setCellValueInNextCell(docXml, ['CLIENT RFI(s) №', 'CLIENT RFI(s) No'], ts.clientRfiNo || '');
      docXml = this.setCellValueInNextCell(docXml, ['VENDOR CONTACT PERSON'], ts.vendorContactPerson || '');
      docXml = this.setCellValueInNextCell(docXml, ['PROJECT NAME'], ts.projectName || '');
      docXml = this.setCellValueInNextCell(docXml, ['SUB VENDOR NAME'], ts.subVendorName || '-');
      docXml = this.setCellValueInNextCell(docXml, ['PROJECT №', 'PROJECT No'], ts.projectNumber || '');
      docXml = this.setCellValueInNextCell(docXml, ['Item(s) Inspected'], ts.itemsInspected || '');
      docXml = this.setCellValueInNextCell(docXml, ['INSPECTION LOCATION/ADDRESS'], ts.inspectionLocation || '');
      docXml = this.setCellValueInNextCell(docXml, ['COUNTRY'], ts.country || '');
      docXml = this.setCellValueInNextCell(docXml, ['KTI INSPECTOR NAME'], ts.inspectorName || '');
      docXml = this.setCellValueInNextCell(docXml, ['IR Reference №', 'IR Reference No'], ts.irReferenceNo || '');
      docXml = this.setCellValueInNextCell(docXml, ['KTI Job №', 'KTI Job No'], ts.ktiJobNo || 'NA');
      docXml = this.setCellValueInNextCell(docXml, ['CLIENT TO KTI PO/WO №'], ts.clientToKtiPoNo || '-');
      docXml = this.setCellValueInNextCell(docXml, ['PO/WO № DATE (TO KTI)'], ts.poDateToKti || '-');
      docXml = this.setCellValueInNextCell(docXml, ['KTI Invoice №'], ts.ktiInvoiceNo || '-');
      docXml = this.setCellValueInNextCell(docXml, ['TOTAL № of W. NORMAL MAN-DAYS'], totalManDays || '00');
      docXml = this.setCellValueInNextCell(docXml, ['TOTAL № of NORMAL W. HRS'], totalNormalHrs || '00');
      docXml = this.setCellValueInNextCell(docXml, ['TOTAL № of OFF DAYS WORKED'], totalOffDays || '00');
      docXml = this.setCellValueInNextCell(docXml, ['TOTAL № of EXTRA HRS'], totalExtraHrs || '00');
      docXml = this.setCellValueInNextCell(docXml, ['TOTAL № of OFF DAYS W. HRS'], totalOffDaysHrs || '00');
    }

    // 3. Set Day Shift / Night Shift and Repeat Visit checkboxes
    const setCheckBoxAfterLabel = (label: string, checked: boolean, searchAfter: number = 0) => {
      const idx = docXml.indexOf(label, searchAfter);
      if (idx === -1) return;
      const trEnd = docXml.indexOf('</w:tr>', idx);
      const nextTcStart = docXml.indexOf('<w:tc', docXml.indexOf('</w:tc>', idx));
      if (nextTcStart === -1 || (trEnd !== -1 && nextTcStart > trEnd)) return;
      const chkStart = docXml.indexOf('<w:checkBox>', nextTcStart);
      const chkEnd = docXml.indexOf('</w:checkBox>', chkStart);
      if (chkStart !== -1 && chkEnd !== -1 && (trEnd === -1 || chkEnd < trEnd)) {
        const replacement = checked
          ? '<w:checkBox><w:sizeAuto/><w:default w:val="1"/><w:checked/></w:checkBox>'
          : '<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox>';
        docXml = docXml.substring(0, chkStart) + replacement + docXml.substring(chkEnd + 13);
      }
    };

    setCheckBoxAfterLabel('Day Shift', !!ts.dayShift);
    setCheckBoxAfterLabel('Night Shift', !!ts.nightShift);

    const repeatIdx = docXml.indexOf('repeated for any reason');
    if (repeatIdx !== -1) {
      const repeatTrEnd = docXml.indexOf('</w:tr>', repeatIdx);
      const trStart = docXml.lastIndexOf('<w:tr', repeatIdx);
      let rowXml = docXml.substring(trStart, repeatTrEnd + 7);
      let cbCount = 0;
      rowXml = rowXml.replace(/<w:checkBox>[\s\S]*?<\/w:checkBox>/g, () => {
        cbCount++;
        const isChecked = (cbCount === 1 && !!ts.repeatVisitRequired) || (cbCount === 2 && !ts.repeatVisitRequired);
        return isChecked
          ? '<w:checkBox><w:sizeAuto/><w:default w:val="1"/><w:checked/></w:checkBox>'
          : '<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox>';
      });
      docXml = docXml.substring(0, trStart) + rowXml + docXml.substring(repeatTrEnd + 7);
    }

    // 4. Populate DETAILS OF INSPECTION TS table
    const detailsIdx = this.findHeaderIndex(docXml, ['DETAILS OF INSPECTION TS']);
    if (detailsIdx !== -1) {
      const tblStart = this.findPrecedingTableStart(docXml, detailsIdx);
      const tblEnd = tblStart !== -1 ? this.findMatchingTableEnd(docXml, tblStart) : -1;
      if (tblStart !== -1 && tblEnd !== -1) {
        const extraHdrIdx = docXml.indexOf('Extra Hrs', detailsIdx);
        const headerEnd = extraHdrIdx !== -1 && extraHdrIdx < tblEnd
          ? docXml.indexOf('</w:tr>', extraHdrIdx) + 7
          : -1;
        if (headerEnd !== -1 && headerEnd < tblEnd) {
          const detailRowsXml = this.buildTimesheetDetailsRowsXml(ts.detailsRows || [], !!ts.leaveDetailsBlank);
          docXml = docXml.substring(0, headerEnd) + detailRowsXml + '</w:tbl>' + docXml.substring(tblEnd);
        }
      }
    }

    // Handle optional photos placeholder on Page 2
    const photoPlaceholderIdx = docXml.indexOf('{{TS_PHOTOS_PLACEHOLDER}}');
    if (photoPlaceholderIdx !== -1) {
      let pStart = photoPlaceholderIdx;
      while (pStart >= 0) {
        pStart = docXml.lastIndexOf('<w:p', pStart);
        if (pStart === -1) break;
        const c = docXml.charAt(pStart + 4);
        if (c === ' ' || c === '>') break;
        pStart--;
      }
      const pEnd = docXml.indexOf('</w:p>', photoPlaceholderIdx) + 6;
      if (pStart !== -1 && pEnd > pStart) {
        if (ts.includePhotos && (inspection.photos || []).length > 0) {
          const photoRes = await this.embedUploadedPhotos(zip, inspection.photos || []);
          docXml = docXml.substring(0, pStart) + photoRes.tableXml + docXml.substring(pEnd);
        } else {
          docXml = docXml.substring(0, pStart) + docXml.substring(pEnd);
        }
      }
    }

    docXml = stripInvalidXmlChars(docXml);
    const xmlValidation = XMLValidator.validate(docXml);
    if (xmlValidation !== true) {
      throw new Error(`Generated timesheet XML is invalid: ${xmlValidation.err.msg} at line ${xmlValidation.err.line}, col ${xmlValidation.err.col}`);
    }

    // Normalize any KTI floating/RTL VML header shapes so Preview, Word, and PDF render identically
    for (const hdrFile of Object.keys(zip.files).filter(f => f.includes('header') && f.endsWith('.xml'))) {
      const hdrXml = await zip.files[hdrFile].async('text');
      const normalizedHdr = stripInvalidXmlChars(this.normalizeKtiFloatingHeader(hdrXml));
      if (normalizedHdr !== hdrXml) {
        zip.file(hdrFile, normalizedHdr);
      }
    }

    zip.file('word/document.xml', docXml);
    await this.cleanOrphanedMedia(zip, docXml);

    const safeRepNo = (ts.tsNumber || inspection.reportNumber || 'TS').replace(/[^A-Za-z0-9._-]/g, '_');
    const outputFilename = `${safeRepNo}-${Date.now()}.docx`;
    const outputPath = path.join(REPORTS_DIR, outputFilename);
    const outputBuffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    fs.writeFileSync(outputPath, outputBuffer);

    try {
      await this.recordGenerationLog({
        id: `ts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        inspectionId,
        reportNumber: ts.tsNumber || inspection.reportNumber || 'TS',
        projectName: ts.projectName,
        customerName: ts.clientName,
        requestedTemplate: requestedTpl,
        resolvedTemplate: path.basename(tplPath),
        resolvedPath: tplPath,
        resolutionMethod: 'EXACT_DOCX',
        fallbackUsed: false,
        outputFormat: 'docx',
        outputPath,
        outputFilename,
        outputSizeBytes: outputBuffer.length,
        durationMs: Date.now() - generationStartTime,
        itemsCount: inspection.items?.length || 0,
        activitiesCount: activeRows.length,
        photosCount: ts.includePhotos ? (inspection.photos?.length || 0) : 0,
        isSuccess: true,
      });
    } catch {}

    return outputPath;
  }

  /**
   * Dedicated, isolated renderer for OCA Global Flash Report (FF-3005-0106).
   * Preserves original branding, checkboxes (FORMCHECKBOX), and footer fields while building
   * dynamic Inspection Details (clause narrative + nested summary table + outcome bullets).
   */
  private async populateOcaFlashReport(
    zip: JSZip,
    docXml: string,
    inspection: any,
    project: any,
    rfiExtracted: any,
    itpExtracted: any,
    attendedActivities: any[],
    dateStr: string,
    dateFormatted: string
  ): Promise<string> {
    const rowMatches = [...docXml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)];
    if (rowMatches.length < 9) {
      return docXml;
    }

    const effectiveProject = [
      project?.projectName || rfiExtracted?.projectName || itpExtracted?.projectName || '',
      project?.projectCode || rfiExtracted?.projectNumber ? `(${project?.projectCode || rfiExtracted?.projectNumber})` : '',
    ].filter(Boolean).join(' ');
    const effectivePo = project?.poNumber || rfiExtracted?.poNumber || '';
    const effectiveNotification =
      (inspection as any).notificationNo ||
      (inspection as any).noiNumber ||
      rfiExtracted?.rfiNumber ||
      inspection.reportNumber ||
      '';
    const effectiveVendor = [
      project?.supplierName || rfiExtracted?.supplierName || rfiExtracted?.vendorName || '',
      rfiExtracted?.subSupplier || '',
    ].filter(Boolean).join(' / ');
    const effectiveLocation = inspection.location || project?.supplierAddress || rfiExtracted?.inspectionLocation || '';
    const inspectorName = inspection.inspector?.fullName || (inspection as any).inspectorName || rfiExtracted?.inspectorName || '';

    const itpNo = inspection.itpNumber || itpExtracted?.itpNumber || rfiExtracted?.itpReference || '';
    const itpRev = inspection.itpRevision || itpExtracted?.revision || rfiExtracted?.itpRevision || '';
    const itpFullRef = itpNo && itpRev && !itpNo.includes(itpRev) ? `${itpNo} Rev ${itpRev}` : itpNo;

    const setRowCellText = (rowXml: string, cellIdx: number, text: string, bold = false): string => {
      const cells = [...rowXml.matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)];
      if (cellIdx < 0 || cellIdx >= cells.length) return rowXml;
      const m = cells[cellIdx];
      const cellXml = m[0];
      const tcPrEnd = cellXml.indexOf('</w:tcPr>');
      const tcPr = tcPrEnd !== -1 ? cellXml.substring(0, tcPrEnd + 9) : '<w:tcPr/>';
      const boldTag = bold ? '<w:b/>' : '';
      const rPr = `<w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi" w:cstheme="minorHAnsi"/>${boldTag}<w:sz w:val="20"/><w:lang w:val="en-GB"/></w:rPr>`;
      const lines = String(text || '').split(/\r?\n/);
      const paras = (lines.length ? lines : ['']).map(ln =>
        `<w:p><w:pPr>${rPr}</w:pPr><w:r>${rPr}<w:t xml:space="preserve">${escapeXml(ln)}</w:t></w:r></w:p>`
      ).join('');
      const newCell = `${tcPr}${paras}</w:tc>`;
      return rowXml.slice(0, m.index!) + newCell + rowXml.slice(m.index! + cellXml.length);
    };

    const setCheckboxState = (cellXml: string, checked: boolean): string => {
      const val = checked ? '1' : '0';
      return cellXml.replace(/<w:checkBox>[\s\S]*?<\/w:checkBox>/g, () =>
        checked
          ? `<w:checkBox><w:sizeAuto/><w:default w:val="1"/><w:checked w:val="1"/></w:checkBox>`
          : `<w:checkBox><w:sizeAuto/><w:default w:val="${val}"/></w:checkBox>`
      );
    };

    const setRowCheckboxes = (rowXml: string, activeCellIdx: number): string => {
      const cells = [...rowXml.matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)];
      let out = '';
      let cursor = 0;
      cells.forEach((m, idx) => {
        out += rowXml.slice(cursor, m.index!);
        const cellXml = m[0];
        out += cellXml.includes('<w:checkBox>') ? setCheckboxState(cellXml, idx === activeCellIdx) : cellXml;
        cursor = m.index! + cellXml.length;
      });
      return out + rowXml.slice(cursor);
    };

    const ocaRun = (text: string, opts?: { bold?: boolean; underline?: boolean; sz?: number }) => {
      const sz = opts?.sz ?? 20;
      const bTag = opts?.bold ? '<w:b/>' : '';
      const uTag = opts?.underline ? '<w:u w:val="single"/>' : '';
      return `<w:r><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi" w:cstheme="minorHAnsi"/>${bTag}${uTag}<w:sz w:val="${sz}"/><w:lang w:val="en-GB"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
    };

    const ocaBullet = (text: string, sz = 19) =>
      `<w:p><w:pPr><w:spacing w:before="30" w:after="25" w:line="225" w:lineRule="auto"/><w:ind w:left="360" w:hanging="220"/></w:pPr>${ocaRun('➢ ', { sz })}${ocaRun(text, { sz })}</w:p>`;

    const parseTag = (remarks: string, key: string): string => {
      const m = remarks.match(new RegExp(`\\[${key}:\\s*([^\\]]+)\\]`, 'i'));
      return m ? m[1].trim() : '';
    };
    const stripTags = (remarks: string): string =>
      remarks.replace(/\[(?:Report|Drg|Std|Gauge|Project|Mat):[^\]]+\]\s*/gi, '').trim();

    // Build Row 5 Inspection Details XML strictly from DB data
    const offeredItems = (inspection.items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
    const results = Array.isArray(inspection.results) ? inspection.results : [];

    const tableEntries: Array<{
      title: string;
      projectNo: string;
      tagNo: string;
      drawingNo: string;
      reportNo: string;
      pressure: string;
      holding: string;
      remarks: string;
    }> = [];

    if (results.length > 0) {
      for (const r of results) {
        const rem = String(r.remarks || '');
        const rep = parseTag(rem, 'Report');
        const drg = parseTag(rem, 'Drg') || r.item?.areaLocation || '';
        const proj = parseTag(rem, 'Project') || r.item?.jobNo || project?.projectCode || '';
        const press = r.testPressure !== null && r.testPressure !== undefined
          ? `${r.testPressure}${r.pressureUnit ? ' ' + r.pressureUnit : ''}`
          : '';
        const hold = r.holdingTimeMin !== null && r.holdingTimeMin !== undefined
          ? `${r.holdingTimeMin} Minutes`
          : '';
        const stLabel = r.status === 'NOT_ACCEPTABLE' ? 'Not Acceptable' : r.status === 'ON_HOLD' ? 'On Hold' : 'Accepted / Satisfactory';
        tableEntries.push({
          title: r.item?.itemName || r.activity?.activityName || 'Inspected Item',
          projectNo: proj,
          tagNo: r.item?.tagNumber || '',
          drawingNo: drg,
          reportNo: rep,
          pressure: press,
          holding: hold,
          remarks: stLabel,
        });
      }
    } else {
      for (const it of offeredItems) {
        tableEntries.push({
          title: it.itemName || it.tagNumber || 'Material / Equipment',
          projectNo: it.jobNo || project?.projectCode || '',
          tagNo: it.tagNumber || '',
          drawingNo: it.areaLocation || '',
          reportNo: '',
          pressure: '',
          holding: '',
          remarks: 'Offered / Inspected',
        });
      }
    }

    const colWidths = [480, 2200, 860, 1640, 1150, 850, 1000, 820, 880]; // sum = 9880 dxa inside 10188 dxa cell
    const headers = ['S.No', 'Title / Item Description', 'Project No', 'Tag No', 'Drawing No', 'Report No', 'Test Pressure', 'Holding Time', 'Remarks'];
    const borderXml = `<w:tcBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders>`;
    const cellMar = `<w:tcMar><w:top w:w="50" w:type="dxa"/><w:bottom w:w="50" w:type="dxa"/><w:left w:w="70" w:type="dxa"/><w:right w:w="70" w:type="dxa"/></w:tcMar>`;

    const buildNestedCell = (txt: string, w: number, isHeader = false) => {
      const shd = isHeader ? `<w:shd w:val="clear" w:color="auto" w:fill="E9EDF4"/>` : '';
      return `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${borderXml}${shd}${cellMar}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:before="20" w:after="20" w:line="210" w:lineRule="auto"/><w:jc w:val="${isHeader ? 'center' : 'left'}"/></w:pPr>${ocaRun(txt || '-', { bold: isHeader, sz: 17 })}</w:p></w:tc>`;
    };

    const nestedTblRows: string[] = [];
    nestedTblRows.push(`<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${headers.map((h, i) => buildNestedCell(h, colWidths[i], true)).join('')}</w:tr>`);
    tableEntries.forEach((row, idx) => {
      const vals = [String(idx + 1), row.title, row.projectNo, row.tagNo, row.drawingNo, row.reportNo, row.pressure, row.holding, row.remarks];
      nestedTblRows.push(`<w:tr><w:trPr><w:cantSplit/></w:trPr>${vals.map((v, i) => buildNestedCell(v, colWidths[i], false)).join('')}</w:tr>`);
    });

    const nestedTableXml = tableEntries.length > 0
      ? `<w:tbl><w:tblPr><w:tblW w:w="9880" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${colWidths.map(w => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${nestedTblRows.join('')}</w:tbl>`
      : '';

    const clausesText = attendedActivities.map((a: any, idx: number) => {
      const cl = String(a.clauseNumber || `${idx + 1}`).replace(/^(?:clause|itp|sl\.?\s*no\.?)\s*/i, '').trim();
      const name = String(a.activityName || '').trim();
      return `${idx + 1}. ITP Clause No ${cl}${name ? ` – ${name}` : ''}:`;
    });

    const stdSet = new Set<string>();
    const drgSet = new Set<string>();
    for (const r of results) {
      const rem = String(r.remarks || '');
      const std = parseTag(rem, 'Std');
      const drg = parseTag(rem, 'Drg');
      if (std) stdSet.add(std);
      if (drg) drgSet.add(drg);
    }

    const detailParas: string[] = [];
    detailParas.push(`<w:p><w:pPr><w:spacing w:before="40" w:after="60"/></w:pPr>${ocaRun('INSPECTION DETAILS:', { bold: true, underline: true, sz: 20 })}</w:p>`);
    detailParas.push(ocaBullet(
      `An inspection visit was carried out${effectiveNotification ? ` in reference to Notification No: ${effectiveNotification}` : ''}${effectivePo ? ` (PO: ${effectivePo})` : ''}${effectiveLocation ? ` at ${effectiveLocation}` : ''}${dateStr ? ` on ${dateStr}` : ''}${effectiveVendor ? ` (Vendor/Sub-Vendor: ${effectiveVendor})` : ''}. The following inspection activities were witnessed and below are the outcomes:`
    ));

    if (clausesText.length > 0) {
      detailParas.push(`<w:p><w:pPr><w:spacing w:before="80" w:after="60"/></w:pPr>${ocaRun(clausesText.join('  |  '), { bold: true, underline: true, sz: 19 })}</w:p>`);
    }

    if (nestedTableXml) {
      detailParas.push(nestedTableXml);
      detailParas.push(`<w:p><w:pPr><w:spacing w:before="40" w:after="20"/></w:pPr></w:p>`);
    }

    if (itpFullRef) {
      detailParas.push(ocaBullet(`ITP / Document Reference: ${itpFullRef}.`));
    }
    if (drgSet.size > 0) {
      detailParas.push(ocaBullet(`Reference Drawing(s): ${Array.from(drgSet).join(', ')}.`));
    }
    if (stdSet.size > 0) {
      detailParas.push(ocaBullet(`Testing Procedure / Standard(s): ${Array.from(stdSet).join(', ')}.`));
    }

    const instruments = Array.isArray(inspection.instruments) ? inspection.instruments : [];
    if (instruments.length > 0) {
      const instSummary = instruments.map((inst: any) => {
        const exp = inst.expiryDate ? new Date(inst.expiryDate).toLocaleDateString('en-GB').replace(/\//g, '-') : '';
        return `${inst.instrumentName} (S/N: ${inst.serialNumber}${exp ? `, Cal Due: ${exp}` : ''})`;
      }).join('; ');
      detailParas.push(ocaBullet(`Calibrated Instruments Verified: ${instSummary}.`));
    }

    for (const r of results) {
      const rem = String(r.remarks || '');
      const rep = parseTag(rem, 'Report');
      const obs = stripTags(rem) || r.leakageObserved || '';
      const press = r.testPressure !== null && r.testPressure !== undefined ? `${r.testPressure}${r.pressureUnit ? ' ' + r.pressureUnit : ''}` : '';
      const hold = r.holdingTimeMin !== null && r.holdingTimeMin !== undefined ? `${r.holdingTimeMin} minutes` : '';
      const partsLine = [
        `${r.item?.itemName || 'Test Item'}${rep ? ` (Report No. ${rep})` : ''}:`,
        press ? `Tested at ${press}` : '',
        r.testMedium ? `using ${r.testMedium}` : '',
        hold ? `with holding duration of ${hold}` : '',
        obs ? `${obs}` : '',
        `Result: ${r.status === 'NOT_ACCEPTABLE' ? 'Not Acceptable' : 'Accepted'}.`,
      ].filter(Boolean).join(' ');
      detailParas.push(ocaBullet(partsLine));
    }

    if (inspection.summaryNarrative) {
      const narrativeLines = inspection.summaryNarrative
        .split(/\r?\n/)
        .map((l: string) => l.trim())
        .filter((l: string) => l && !/^conducted\s+below\b/i.test(l) && !/^\d+\.\s+/.test(l) && !/^[•\-]\s*itp\s+/i.test(l));
      const uniqueNarLines = narrativeLines.filter((ln: string) =>
        results.length === 0 || (!ln.toLowerCase().includes('report no.') && ln.length > 25)
      );
      uniqueNarLines.slice(0, results.length === 0 ? 14 : 6).forEach((line: string) => {
        detailParas.push(ocaBullet(line));
      });
    }

    // Update each of the 9 outer rows cleanly
    const disp = String(inspection.disposition || 'ACCEPTABLE').toUpperCase();
    const resultActiveCell = disp.includes('NOT') || disp.includes('UNSAT') || disp.includes('REJECT') ? 3
      : disp.includes('PARTIAL') || disp.includes('HOLD') || disp.includes('CONDITIONAL') ? 2
      : 1;

    const negObs = (inspection.observations || []).filter((o: any) => o.obsType === 'NEGATIVE');
    const punchListItems = negObs.filter((o: any) => o.criticality !== 'CRITICAL');
    const ncrItems = negObs.filter((o: any) => o.criticality === 'CRITICAL');
    const hasPL = punchListItems.length > 0;
    const hasNCR = ncrItems.length > 0;
    const hasDeliveryImpact = Boolean((inspection as any).deliveryImpact);

    let updatedDoc = '';
    let docCursor = 0;
    rowMatches.slice(0, 9).forEach((rm, idx) => {
      updatedDoc += docXml.slice(docCursor, rm.index!);
      let rXml = rm[0];
      if (idx === 0) {
        rXml = setRowCellText(rXml, 1, effectiveProject, true);
        rXml = setRowCellText(rXml, 3, effectivePo);
      } else if (idx === 1) {
        rXml = setRowCellText(rXml, 1, dateStr);
        rXml = setRowCellText(rXml, 3, effectiveVendor);
      } else if (idx === 2) {
        rXml = setRowCellText(rXml, 1, effectiveNotification);
        rXml = setRowCellText(rXml, 3, effectiveLocation);
      } else if (idx === 3) {
        rXml = setRowCheckboxes(rXml, resultActiveCell);
      } else if (idx === 5) {
        const tcStart = rXml.indexOf('<w:tc');
        const tcPrEnd = rXml.indexOf('</w:tcPr>', tcStart);
        const tcEnd = rXml.lastIndexOf('</w:tc>');
        if (tcStart !== -1 && tcPrEnd !== -1 && tcEnd !== -1) {
          rXml = rXml.slice(0, tcPrEnd + 9) + detailParas.join('') + rXml.slice(tcEnd);
        }
      } else if (idx === 6) {
        rXml = setRowCheckboxes(rXml, hasPL ? 1 : 2);
        rXml = setRowCellText(rXml, 4, hasPL ? punchListItems.map((o: any) => o.comments || o.itemDescription || '').filter(Boolean).join('; ') : 'NA');
      } else if (idx === 7) {
        rXml = setRowCheckboxes(rXml, hasNCR ? 1 : 2);
        rXml = setRowCellText(rXml, 4, hasNCR ? ncrItems.map((o: any) => o.comments || o.itemDescription || '').filter(Boolean).join('; ') : 'NA');
      } else if (idx === 8) {
        rXml = setRowCheckboxes(rXml, hasDeliveryImpact ? 1 : 2);
        rXml = setRowCellText(rXml, 4, hasDeliveryImpact ? String((inspection as any).deliveryDate || '') : 'NA');
      }
      updatedDoc += rXml;
      docCursor = rm.index! + rm[0].length;
    });
    updatedDoc += docXml.slice(docCursor);

    // Update footer1.xml placeholders cleanly
    const footerFile = zip.file('word/footer1.xml');
    if (footerFile) {
      let ftrXml = await footerFile.async('string');
      ftrXml = ftrXml
        .replace(/Inspector[’']s name/g, escapeXml(inspectorName || 'Inspector'))
        .replace(/DD\/MM\/YYYY/g, escapeXml(dateFormatted));
      zip.file('word/footer1.xml', stripInvalidXmlChars(ftrXml));
    }

    return updatedDoc;
  }
}

export const reportService = new ReportService();
