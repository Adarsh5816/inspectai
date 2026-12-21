import fs from 'fs';
import path from 'path';
import * as XLSX from 'xlsx';
import prisma from '../db/prisma';
import { AIService } from './aiService';

export class DocumentService {
  /**
   * Resolve a stored document path across working directory / STORAGE_DIR fallbacks
   */
  public resolveDocumentPath(filePath: string): string {
    if (!filePath || !String(filePath).trim()) {
      throw new Error('No file path specified for document.');
    }
    const baseName = path.basename(filePath);
    const storageRoot = process.env.STORAGE_DIR
      ? path.resolve(process.env.STORAGE_DIR)
      : path.resolve(__dirname, '../../storage');

    const candidates = Array.from(new Set([
      path.resolve(filePath),
      path.join(storageRoot, 'documents', baseName),
      path.join(process.cwd(), 'storage', 'documents', baseName),
      path.join(process.cwd(), '..', 'storage', 'documents', baseName),
      path.join('/app/storage/documents', baseName),
    ]));

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return path.resolve(filePath);
  }

  /**
   * Extract raw text and metadata (page/sheet count) from various file formats:
   * .pdf, .docx, .doc, .xlsx, .xls, .csv
   */
  public async extractTextFromFile(
    filePath: string,
    options?: { includeLayout?: boolean; includeTables?: boolean }
  ): Promise<{
    rawText: string;
    pageCount: number;
    pageTexts?: string[];
    tables?: string[][][];
    layoutPages?: Array<{ pageNumber: number; rows: Array<{ y: number; items: Array<{ x: number; str: string }> }> }>;
  }> {
    const absPath = this.resolveDocumentPath(filePath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`File "${path.basename(absPath)}" was not found on server storage (the server may have restarted on ephemeral storage — please re-upload the document).`);
    }
    const ext = path.extname(absPath).toLowerCase();

    if (ext === '.pdf') {
      const { PDFParse } = require('pdf-parse');
      const rawPdfBuffer = fs.readFileSync(absPath);
      const pdfBytes = new Uint8Array(rawPdfBuffer);
      const p = new PDFParse({ data: pdfBytes });
      try {
        let pageCount = 1;
        try {
          const info = await p.getInfo();
          pageCount = info.total || 1;
        } catch { /* info optional */ }

        const textResult = await p.getText();
        let rawText = '';
        let pageTexts: string[] | undefined;
        if (textResult.pages) {
          pageTexts = textResult.pages.map((pg: any) => String(pg.text || ''));
          rawText = pageTexts.join('\n\n');
        } else if (typeof textResult === 'string') {
          rawText = textResult;
        } else {
          rawText = JSON.stringify(textResult);
        }

        let tables: string[][][] = [];
        // Skip slow PDF vector-table extraction on huge dossiers (>25p) or when explicitly disabled
        if (options?.includeTables !== false && pageCount <= 25 && rawText.trim().length > 40) {
          try {
            const tableResult = await p.getTable();
            if (tableResult?.pages && Array.isArray(tableResult.pages)) {
              tables = tableResult.pages.flatMap((pg: any) => pg.tables || []);
            } else if (tableResult?.mergedTables && Array.isArray(tableResult.mergedTables)) {
              tables = tableResult.mergedTables;
            }
          } catch { /* table extraction optional */ }
        }

        let layoutPages: Array<{ pageNumber: number; rows: Array<{ y: number; items: Array<{ x: number; str: string }> }> }> | undefined;
        if (options?.includeLayout !== false) {
          try {
            const pdfjs = require('pdfjs-dist/legacy/build/pdf.mjs');
            const pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(rawPdfBuffer), verbosity: 0 }).promise;
            const pages: Array<{ pageNumber: number; rows: Array<{ y: number; items: Array<{ x: number; str: string }> }> }> = [];
            for (let pgNo = 1; pgNo <= (pdfDoc.numPages || 0); pgNo++) {
              const page = await pdfDoc.getPage(pgNo);
              const tc = await page.getTextContent();
              const rows: Array<{ y: number; items: Array<{ x: number; str: string }> }> = [];
              for (const it of (tc.items || []) as any[]) {
                if (!it?.str || !it.str.trim()) continue;
                const x = Math.round(it.transform[4]);
                const y = Math.round(it.transform[5]);
                let row = rows.find(r => Math.abs(r.y - y) <= 4.5);
                if (!row) {
                  row = { y, items: [] };
                  rows.push(row);
                }
                row.items.push({ x, str: it.str.trim() });
              }
              rows.sort((a, b) => b.y - a.y);
              for (const r of rows) {
                r.items.sort((a, b) => a.x - b.x);
              }
              pages.push({ pageNumber: pgNo, rows });
            }
            if (pages.length > 0) layoutPages = pages;
          } catch { /* layout extraction optional */ }
        }

        return { rawText, pageCount, pageTexts, tables, layoutPages };
      } finally {
        await p.destroy();
      }
    }

    if (ext === '.xlsx' || ext === '.xls') {
      const wb = XLSX.readFile(absPath);
      let rawText = '';
      for (const sheetName of wb.SheetNames) {
        const sheet = wb.Sheets[sheetName];
        const csv = XLSX.utils.sheet_to_csv(sheet);
        rawText += `\n--- Sheet: ${sheetName} ---\n` + csv + '\n';
      }
      return { rawText, pageCount: wb.SheetNames.length };
    }

    if (ext === '.csv') {
      const rawText = fs.readFileSync(absPath, 'utf8');
      return { rawText, pageCount: 1 };
    }

    if (ext === '.doc' || ext === '.docx') {
      try {
        const WordExtractor = require('word-extractor');
        const extractor = new WordExtractor();
        const extracted = await extractor.extract(absPath);
        const rawText = [
          extracted.getHeaders({ includeFooters: false }),
          extracted.getBody(),
          extracted.getFooters()
        ].filter(Boolean).join('\n\n');
        return { rawText: String(rawText || extracted.getBody() || ''), pageCount: 1 };
      } catch (docErr) {
        // Fallback for docx using JSZip
        if (ext === '.docx') {
          const JSZip = require('jszip');
          const zip = await JSZip.loadAsync(fs.readFileSync(absPath));
          const xml = await zip.file('word/document.xml')?.async('string');
          if (xml) {
            const rawText = xml
              .replace(/<w:br[^>]*\/?>/gi, '\n')
              .replace(/<w:tab[^>]*\/?>/gi, '\t')
              .replace(/<\/w:p>/gi, '\n')
              .replace(/<\/w:tr>/gi, '\n')
              .replace(/<\/w:tc>/gi, '\t')
              .replace(/<[^>]+>/g, '')
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"')
              .replace(/&apos;/g, "'");
            return { rawText, pageCount: 1 };
          }
        }
        throw docErr;
      }
    }

    // Default plain text fallback
    const rawText = fs.readFileSync(absPath, 'utf8');
    return { rawText, pageCount: 1 };
  }

  /**
   * Process a document: extract text from file (.pdf, .docx, .doc, .xlsx, .csv),
   * parse structured data, and save the extraction record.
   */
  async processDocument(documentId: string, filePath: string, documentType: string) {
    let extractedData: any = {};
    let rawText = '';
    let confidence = 0.85;

    const absPath = this.resolveDocumentPath(filePath);

    let deferSupportingAiEnrichment = false;

    try {
      const extractResult = await this.extractTextFromFile(absPath, {
        includeLayout: documentType === 'ITP' || documentType === 'RFI',
      });
      rawText = extractResult.rawText;
      const pageCount = extractResult.pageCount;

      // Update page count
      if (pageCount > 0) {
        await prisma.document.update({ where: { id: documentId }, data: { pageCount } }).catch(() => {});
      }

      // Parse based on document type
      if (documentType === 'RFI') {
        extractedData = this.parseRFI(rawText, extractResult.layoutPages, extractResult.tables);
        confidence = 0.92;
      } else if (documentType === 'ITP') {
        extractedData = this.parseITP(rawText, extractResult.layoutPages);
        confidence = 0.90;
      } else if (documentType === 'CALIBRATION_CERTIFICATE') {
        extractedData = this.parseCalibration(rawText);
        confidence = 0.88;
      } else if (documentType === 'OFFER_LIST' || documentType === 'OFFER_LETTER') {
        extractedData = this.parseOfferList(rawText, [], [], extractResult.tables || []);
        confidence = 0.95;
      } else {
        const evidenceBase = rawText.trim().length >= 50 ? this.parseTestEvidenceText(rawText) : {};
        extractedData = {
          ...evidenceBase,
          documentType,
          textPreview: rawText.substring(0, 4000),
          totalLength: rawText.length,
        };
      }

      const isSupportingDoc = !['RFI', 'ITP', 'OFFER_LIST', 'OFFER_LETTER', 'INSPECTION_REPORT'].includes(documentType);
      const hasApiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
      if (isSupportingDoc && hasApiKey && rawText.trim().length >= 120) {
        // Keep upload response fast: persist deterministic parse now and enrich supporting doc via AI in background
        deferSupportingAiEnrichment = true;
      } else {
        const enriched = await this.enrichWithAiIfAvailable(absPath, rawText, documentType, extractedData);
        extractedData = enriched.extractedData;
        if (enriched.confidence) confidence = enriched.confidence;
      }

      // Ensure all activities have standardized format
      if (extractedData.activities && Array.isArray(extractedData.activities)) {
        extractedData.activities = this.normalizeActivityList(extractedData.activities);
      }
    } catch (err: any) {
      console.error('Document extraction error:', err.message);
      extractedData = { error: err.message, documentType };
      confidence = 0.0;
    }

    // Save extraction and remove superseded old extraction records for this document to prevent DB bloat
    const extraction = await prisma.documentExtraction.create({
      data: {
        documentId,
        extractedData: JSON.stringify(extractedData),
        rawText: rawText.substring(0, 50000), // Limit stored text
        confidence,
      },
    });
    try {
      await prisma.documentExtraction.deleteMany({
        where: {
          documentId,
          id: { not: extraction.id },
        },
      });
    } catch { /* non-critical */ }

    if (deferSupportingAiEnrichment) {
      const baselineCopy = extractedData;
      const rawCopy = rawText;
      setImmediate(async () => {
        try {
          const enriched = await this.enrichWithAiIfAvailable(absPath, rawCopy, documentType, baselineCopy);
          if (enriched?.extractedData) {
            await prisma.documentExtraction.update({
              where: { id: extraction.id },
              data: {
                extractedData: JSON.stringify(enriched.extractedData),
                confidence: enriched.confidence ?? 0.95,
              },
            });
          }
        } catch { /* non-critical background enrichment */ }
      });
    }

    return { ...extraction, extractedData };
  }

  /**
   * Enrich baseline deterministic extraction with Gemini AI across all supporting document types.
   */
  private async enrichWithAiIfAvailable(
    absPath: string,
    rawText: string,
    documentType: string,
    baseline: any
  ): Promise<{ extractedData: any; confidence?: number }> {
    const hasApiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
    if (!hasApiKey) return { extractedData: baseline };
    if (documentType === 'INSPECTION_REPORT') return { extractedData: baseline };

    const isSparseText = rawText.trim().length < 120;
    const isRfiOrItp = documentType === 'RFI' || documentType === 'ITP';
    const isOffer = documentType === 'OFFER_LIST' || documentType === 'OFFER_LETTER';

    try {
      const aiService = new AIService();

      if (isOffer) {
        const hasItems = (baseline?.newItems?.length || 0) > 0;
        if (!hasItems && fs.existsSync(absPath)) {
          const aiOffer = await aiService.extractOfferListFromDocumentFile(absPath);
          if (aiOffer && Object.keys(aiOffer).length > 0) {
            return { extractedData: this.parseOfferListFromAi(aiOffer, [], []), confidence: 0.96 };
          }
        }
        return { extractedData: baseline };
      }

      if (isRfiOrItp) {
        let aiExtracted: any = null;
        if (!isSparseText && rawText.length > 50) {
          aiExtracted = await aiService.extractFromText(rawText, documentType);
        } else if (fs.existsSync(absPath)) {
          aiExtracted = await aiService.extractFromDocumentFile(absPath, documentType);
        }
        if (aiExtracted && Object.keys(aiExtracted).length > 0) {
          return {
            extractedData: this.mergeAndNormalizeAiData(baseline, aiExtracted, documentType),
            confidence: 0.98,
          };
        }
        return { extractedData: baseline };
      }

      // Company Supporting Documents (TEST_REPORT, MTC, CALIBRATION_CERTIFICATE, DATASHEET, GAD, FAT_PROCEDURE, OTHER)
      const supportSource = isSparseText ? absPath : rawText;
      if (isSparseText && !fs.existsSync(absPath)) return { extractedData: baseline };
      const aiCtx = await aiService.extractSupportingDocumentContext(supportSource, documentType, isSparseText);
      if (aiCtx && typeof aiCtx === 'object') {
        const merged = {
          ...baseline,
          ...aiCtx,
          documentType,
          aiEnhanced: true,
          testReports: (aiCtx.testReports?.length ? aiCtx.testReports : baseline?.testReports) || [],
          instruments: (aiCtx.instruments?.length ? aiCtx.instruments : baseline?.instruments) || [],
          standards: (aiCtx.standards?.length ? aiCtx.standards : baseline?.standards) || [],
          drawings: (aiCtx.drawings?.length ? aiCtx.drawings : baseline?.drawings) || [],
          items: (aiCtx.items?.length ? aiCtx.items : baseline?.items) || [],
          attendees: aiCtx.attendees || [],
          observations: aiCtx.observations || [],
        };
        return { extractedData: merged, confidence: 0.95 };
      }
    } catch (aiErr: any) {
      console.warn('AI document extraction notice (continuing with deterministic parsing):', aiErr?.message);
    }

    return { extractedData: baseline };
  }

  /**
   * Extract data directly from file without database persistence (useful for preview/testing)
   */
  public async extractDataFromPDF(filePath: string, documentType: string): Promise<any> {
    return this.extractDataFromFile(filePath, documentType);
  }

  public async extractDataFromFile(filePath: string, documentType: string): Promise<any> {
    const absPath = this.resolveDocumentPath(filePath);
    const { rawText, tables, layoutPages } = await this.extractTextFromFile(absPath, {
      includeLayout: documentType === 'ITP' || documentType === 'RFI',
    });
    let parsed: any = {};
    if (documentType === 'RFI') parsed = this.parseRFI(rawText, layoutPages, tables);
    else if (documentType === 'ITP') parsed = this.parseITP(rawText, layoutPages);
    else if (documentType === 'CALIBRATION_CERTIFICATE') parsed = this.parseCalibration(rawText);
    else if (documentType === 'OFFER_LIST' || documentType === 'OFFER_LETTER') parsed = this.parseOfferList(rawText, [], [], tables || []);
    else parsed = { ...this.parseTestEvidenceText(rawText), rawText };

    const enriched = await this.enrichWithAiIfAvailable(absPath, rawText, documentType, parsed);
    parsed = enriched.extractedData;

    if (parsed.activities && Array.isArray(parsed.activities)) {
      parsed.activities = this.normalizeActivityList(parsed.activities);
    }

    return parsed;
  }

  private isGarbageActivityText(name: string, clause = ''): boolean {
    const clean = String(name || '').trim();
    if (clean.length < 3) return true;
    const lower = clean.toLowerCase();

    // Filter out dates / month fragments / ordinals / time / phone / metadata headings
    if (/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|tember|ober|ember)?[-\s'\d,]*$/i.test(clean)) return true;
    if (/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[-\s']\d{2,4}\b/i.test(clean)) return true;
    if (/^(?:th|st|nd|rd)\b[\s,&0-9thndrstd]*/i.test(clean)) return true;
    if (/^\d{1,2}(?:st|nd|rd|th)?\s*[,&\-\/]/i.test(clean)) return true;
    if (/^\d{2}\.\d{4}$/.test(clause)) return true; // dates like 02.2026
    if (lower.includes('am (ist)') || lower.includes('pm (ist)') || /^man-days\b/i.test(lower)) return true;
    if (/^(?:inspection\s+location|vendor\s+location|sub\s*vendor\s+location|rfi\s+no|itp\s+ref|page\s+\d+)\s*:?$/i.test(clean)) return true;
    if (/^tpi\s*(?:arco|adnoc|inspection)/i.test(lower)) return true;
    if (/^(?:inspection\s+location|vendor\s+location|sub\s*vendor|mr\.|ms\.|tel\.|mob\.)/i.test(lower)) return true;
    if (/^(?:and\s+(?:was|also|all)\b|as\s+per\s+approved\b|one\s+(?:sample|per)\b|per\s+type\b|on\s+sample\b)/i.test(lower)) return true;
    if (/^(?:static|telecom|electrical|rota(?:t)?ing\s+equip|instrument|pipe\/fitting\/?\s*plates?|welding\/ndt|painting|valve|others|accepted(?:\s+with\s+comments)?|rejected|cancelled|hold\s+list|definitions|document\s+review\s+sheet|comment\s+resolution\s+sheet|transmittal(?:\s*\(acknowledgment\))?|reviewed\s+by|approved\s+by|equipment\s+name\s+document\s+no|approve\s*\(a\)|hold\s*\(h\)|witness\s*\(w\)|implementation\s+contractor\/vendor|contact\s+name)/i.test(lower)) return true;
    if (/^(?:vendor\s*name(?:\s*&.*)?|sub[\s\-]*supplier(?:\s*&.*)?|sub[\s\-]*vendor(?:\s*&.*)?|supplier\s*name|client\s*name|customer\s*name|company\s*name|epc\s*contractor|project\s*name|project\s*no\.?|po\s*no\.?|purchase\s*order|notification\s*no\.?|itp\s*no\.?|itp\s*status|itp\s*pos\.?|scope\s+of\s+inspection|tested\s+component|applicable\s+documents|document\s+number|approval\s+status|qty|title|note|signature|verified\s+by|requested\s+by)$/i.test(lower)) return true;
    if (/(?:^|\b)(?:tested\s+component\s+wood\s+cpy|itp\s+no\.?\s+itp\s+status\s+itp\s+pos|applicable\s+documents\s*\/\s*references)/i.test(lower)) return true;
    if (/(?:^|\s)(?:ph:|mob:|e-mail\s*:|@ksb\.com|doc\s+class\s*-|security\s+code\s*:|issued\s+for\s+(?:approval|review|construction)|this\s+document\s+is\s+intended\s+for\s+use)/i.test(lower)) return true;
    if (clause === '3.2' && /^(?:tpi|tpi\s*certification|certification|contractor\s*po|material\s*cert|arco|adnoc)/i.test(lower)) return true;
    return false;
  }

  private cleanActivityDescription(raw: string): string {
    return String(raw || '')
      .replace(/\s+/g, ' ')
      // Strip trailing RFI dates like "13th ,14th , 15th , 16th & 17th July 2026" or partial "15th" before comma
      .replace(/\s+\d{1,2}(?:st|nd|rd|th)?(?:\s*[,&\/\-]\s*\d{1,2}(?:st|nd|rd|th)?)*\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s',]*\d{2,4}.*$/i, '')
      .replace(/\s+\d{1,2}(?:st|nd|rd|th)$/i, '')
      // Strip trailing uppercase intervention columns like "W 10% W 10% W 10%" or "W W W" or "R R R" (case-sensitive!)
      .replace(/\s+(?:[WHRM]|RW|WR)(?:\s+\d{1,3}%)?(?:\s+(?:[WHRM]|RW|WR)(?:\s+\d{1,3}%)?){0,4}$/, '')
      .replace(/\(Vendor:.*|\(Sub-Vendor:.*|Vendor Location:.*|Meladoor.*|Sub Vendor Location:.*|Specialised Coating.*/gi, '')
      .replace(/[\s\-:;,]+$/g, '')
      .trim();
  }

  /**
   * Normalize an array of activities to standard InspectAI format
   */
  public normalizeActivityList(activities: any[]): any[] {
    const seen = new Set<string>();
    const seenNames = new Set<string>();
    const result: any[] = [];

    for (const a of activities) {
      let clauseNumber = (a.clauseNumber || a.clause || a.itp_step_no || a.step || a.clause_no || '').toString()
        .replace(/©/g, '(c)')
        .replace(',', '.')
        .replace(/\s+/g, '')
        .trim();
      const rawName = (a.activityName || a.activityDescription || a.activity || a.description || a.desc || a.name || (clauseNumber ? `Clause ${clauseNumber}` : '')).toString();
      const activityName = this.cleanActivityDescription(rawName);

      if (this.isGarbageActivityText(activityName, clauseNumber)) continue;

      // If clauseNumber is missing, auto-assign sequential scope number
      if (!clauseNumber) {
        clauseNumber = `Scope-${result.length + 1}`;
      }

      // Deduplicate by clause (or exact name when both are non-placeholder)
      const nameKey = activityName.toLowerCase();
      const isPlaceholderName = /^clause\s+/i.test(nameKey);
      if (seen.has(clauseNumber) || (!isPlaceholderName && seenNames.has(nameKey))) continue;
      seen.add(clauseNumber);
      if (!isPlaceholderName) seenNames.add(nameKey);

      result.push({
        clauseNumber,
        activityName,
        acceptanceCriteria: a.acceptanceCriteria || a.acceptance_criteria || 'Conform to approved ITP & project specifications',
        interventionTPIA: a.interventionTPIA || a.interventionPoint || a.intervention || 'W',
        isMandatoryInRFI: a.isMandatoryInRFI !== undefined ? Boolean(a.isMandatoryInRFI) : true,
      });
    }

    return result;
  }

  /**
   * Helper to merge and normalize AI extraction with heuristic extraction
   */
  public mergeAndNormalizeAiData(extractedData: any, aiExtracted: any, documentType: string): any {
    const merged = { ...extractedData, ...aiExtracted };
    // Never leave raw unfiltered AI activities on merged when normalizeActivityList rejects them
    merged.activities = Array.isArray(extractedData.activities) ? this.normalizeActivityList(extractedData.activities) : [];

    // 1. Normalize activities (supporting either `activities` or `clauses` returned by AI)
    const rawActs = aiExtracted.activities || aiExtracted.activities_requested || aiExtracted.clauses || aiExtracted.scopes || [];
    if (Array.isArray(rawActs) && rawActs.length > 0) {
      const normActs = this.normalizeActivityList(rawActs);
      if (normActs.length > 0) {
        if (!extractedData.activities || extractedData.activities.length === 0) {
          merged.activities = normActs;
        } else {
          // Merge unique clauses and unique activity names so specific checks (e.g. Residual magnetism) are preserved
          const existingClauses = new Set<string>();
          const existingNames = new Set<string>();
          const baseList = this.normalizeActivityList(extractedData.activities);
          for (const a of baseList) {
            const num = (a.clauseNumber || a.clause || '').replace(',', '.').trim();
            if (num) existingClauses.add(num);
            if (a.activityName && !/^clause\s+/i.test(a.activityName)) existingNames.add(a.activityName.toLowerCase());
          }
          for (const a of normActs) {
            const existingIdx = baseList.findIndex(b => b.clauseNumber === a.clauseNumber);
            if (existingIdx !== -1) {
              // Upgrade placeholder name ("Clause 6.1") with full AI name & criteria
              if (/^clause\s+/i.test(baseList[existingIdx].activityName) && !/^clause\s+/i.test(a.activityName)) {
                baseList[existingIdx].activityName = a.activityName;
              }
              if (a.acceptanceCriteria && baseList[existingIdx].acceptanceCriteria?.startsWith('Conform to approved')) {
                baseList[existingIdx].acceptanceCriteria = a.acceptanceCriteria;
              }
              continue;
            }
            const nameKey = a.activityName.toLowerCase();
            if (!existingClauses.has(a.clauseNumber) && (!existingNames.has(nameKey) || /^clause\s+/i.test(nameKey))) {
              baseList.push(a);
              existingClauses.add(a.clauseNumber);
              if (!/^clause\s+/i.test(nameKey)) existingNames.add(nameKey);
            }
          }
          merged.activities = baseList;
        }
      }
    }

    // For ITP documents, keep `clauses` and `activities` synchronized so both importers work seamlessly
    if (documentType === 'ITP') {
      const existingClauses: any[] = Array.isArray(extractedData.clauses) ? extractedData.clauses : [];
      const actSource: any[] = Array.isArray(merged.activities) && merged.activities.length > 0
        ? merged.activities
        : existingClauses;
      merged.clauses = actSource.map((a: any) => {
        const num = (a.clauseNumber || a.clause || '').toString().replace(',', '.').trim();
        const prev = existingClauses.find((c: any) => (c.clauseNumber || '').replace(',', '.').trim() === num);
        return {
          clauseNumber: num,
          activityDescription: a.activityName || a.activityDescription || prev?.activityDescription || `Clause ${num}`,
          activityName: a.activityName || a.activityDescription || prev?.activityDescription || `Clause ${num}`,
          referenceDocument: prev?.referenceDocument || a.referenceDocument || '',
          verifyingRecord: prev?.verifyingRecord || a.verifyingRecord || '',
          acceptanceCriteria: a.acceptanceCriteria || prev?.acceptanceCriteria || `Conform to approved ITP & project specifications (Clause ${num})`,
          interventionTPIA: a.interventionTPIA || prev?.interventionTPIA || 'W',
        };
      });
      if (!merged.activities || merged.activities.length === 0) {
        merged.activities = this.normalizeActivityList(merged.clauses);
      }
    }

    // 2. Normalize items if present — never leave raw un-normalized aiExtracted.items on merged
    merged.items = Array.isArray(extractedData.items) ? [...extractedData.items] : [];
    const rawItems = aiExtracted.items || [];
    if (Array.isArray(rawItems) && rawItems.length > 0) {
      const normItems = rawItems
        .map((i: any, idx: number) => ({
          poItemNo: (i.poItemNo || i.itemNo || i.item_no || i.itemNumber || `'${idx + 1}`).toString(),
          tagNumber: (
            i.tagNumber || i.tagNo || i.tag_no || i.tag || i.equipmentTag || i.tag_number || ''
          ).toString().trim(),
          serialNumber: (i.serialNumber || i.serialNo || i.serial_no || '').toString().trim(),
          itemName: i.itemName || i.description || i.desc || i.item_name || 'Component',
          orderedQty: Number(i.orderedQty || i.quantity || i.qty) || 1,
          presentedQty: Number(i.presentedQty || i.quantity || i.qty) || 1,
          acceptedThisVisit: Number(i.acceptedThisVisit || i.quantity || i.qty) || 1,
          acceptedToDate: Number(i.acceptedToDate || i.quantity || i.qty) || 1,
          itpStep: (i.itpStep || i.itp_step || '').toString(),
        }))
        .filter((i: any) => i.tagNumber && i.tagNumber !== '-' && i.tagNumber !== 'N/A');

      if (normItems.length > 0) {
        if (merged.items.length === 0) {
          merged.items = normItems;
        } else {
          const existingTags = new Set(merged.items.map((i: any) => String(i.tagNumber || '').trim().toLowerCase()));
          for (const ni of normItems) {
            if (!existingTags.has(ni.tagNumber.toLowerCase())) {
              merged.items.push(ni);
              existingTags.add(ni.tagNumber.toLowerCase());
            }
          }
        }
      }
    }

    // 3. Keep top-level metadata fields with intelligent fallback
    if (aiExtracted.projectName && !merged.projectName) merged.projectName = aiExtracted.projectName;
    if (aiExtracted.projectNumber && !merged.projectNumber) merged.projectNumber = aiExtracted.projectNumber;
    if (aiExtracted.poNumber && !merged.poNumber) merged.poNumber = aiExtracted.poNumber;
    if (aiExtracted.poRevision && !merged.poRevision) merged.poRevision = aiExtracted.poRevision;

    // Stakeholders: Client, Contractor, Vendor
    const clientVal = aiExtracted.client || aiExtracted.clientName || aiExtracted.customerName;
    if (clientVal) {
      if (!merged.customerName) merged.customerName = clientVal;
      if (!merged.clientName) merged.clientName = clientVal;
    }
    const contractorVal = aiExtracted.contractor || aiExtracted.contractorName || aiExtracted.epcContractor;
    if (contractorVal) {
      if (!merged.contractorName) merged.contractorName = contractorVal;
      if (!merged.epcContractor) merged.epcContractor = contractorVal;
    }
    const vendorVal = aiExtracted.vendor || aiExtracted.vendorName || aiExtracted.supplierName;
    if (vendorVal) {
      if (!merged.supplierName) merged.supplierName = vendorVal;
      if (!merged.vendorName) merged.vendorName = vendorVal;
    }

    // Dates & Location
    const dateVal = aiExtracted.inspectionDate || aiExtracted.inspectionDates;
    if (dateVal && (!merged.inspectionDates || merged.inspectionDates.length < 3 || /MOV|PCV|FCV/i.test(merged.inspectionDates))) {
      merged.inspectionDates = dateVal;
    }
    if (aiExtracted.location && !merged.inspectionLocation) merged.inspectionLocation = aiExtracted.location;
    if (aiExtracted.contactPerson && !merged.contactPerson) merged.contactPerson = aiExtracted.contactPerson;

    // ITP & RFI numbers
    if (aiExtracted.itpNumber && !merged.itpReference) merged.itpReference = aiExtracted.itpNumber;
    if (aiExtracted.itpRevision && !merged.itpRevision) merged.itpRevision = aiExtracted.itpRevision;
    if (aiExtracted.rfiNumber && !merged.rfiNumber) merged.rfiNumber = aiExtracted.rfiNumber;

    // Applicable documents, standards, and drawings
    if (aiExtracted.standards && Array.isArray(aiExtracted.standards) && aiExtracted.standards.length > 0) {
      merged.standards = aiExtracted.standards;
    }
    if (aiExtracted.drawings && Array.isArray(aiExtracted.drawings) && aiExtracted.drawings.length > 0) {
      merged.drawings = aiExtracted.drawings;
    }
    if (aiExtracted.applicableDocuments && Array.isArray(aiExtracted.applicableDocuments) && aiExtracted.applicableDocuments.length > 0) {
      merged.applicableDocuments = aiExtracted.applicableDocuments;
    }

    return merged;
  }

  /**
   * Parse RFI document text to extract structured fields
   */
  public parseRFI(
    text: string,
    layoutPages?: Array<{ pageNumber: number; rows: Array<{ y: number; items: Array<{ x: number; str: string }> }> }>,
    tables?: string[][][]
  ): any {
    const result: any = { documentType: 'RFI' };

    // Clean hyphenated word wraps like "P30339B-30-99-52-\n4607" -> "P30339B-30-99-52-4607"
    const cleanText = text.replace(/([A-Za-z0-9]+-)\s*[\r\n]+\s*([A-Za-z0-9]+)/g, '$1$2');

    // 1. Project Name (e.g. Lower Zakum LTDP-1 EPC Works for EPS-2 and PDP Project, EPCM FOR BAB...)
    const projNameMatch = cleanText.match(/(Lower\s*Zakum[\s\S]*?Project)/i) ||
                          cleanText.match(/(EPCM\s+FOR\s+[A-Za-z0-9\s&]+?PROJECT)/i) ||
                          cleanText.match(/(EPC\s+for\s+[A-Za-z0-9\s&()\-]+?Package\s*\d+)/i) ||
                          cleanText.match(/(?:Project\s*Name|Subject)\s*[:,\s]+\s*([^\r\n,]+)/i);
    if (projNameMatch) result.projectName = projNameMatch[1].replace(/\s+/g, ' ').trim();

    // 2. Project number: COMPANY PROJECT NO or Contractor PROJECT No or P30350 / P30339B
    const projMatch = cleanText.match(/COMPANY\s*PROJECT\s*NO[.:\-\s]*\s*([A-Za-z0-9\-]+)/i) ||
                      cleanText.match(/Contractor\s*PROJECT\s*No[.:\-\s]*\s*([A-Za-z0-9\-]+)/i) ||
                      cleanText.match(/PROJECT\s*No[.:,]*\s*(P\d{4,6}[A-Z]?)/i) ||
                      cleanText.match(/(?:Project\s*No[.:,]*|Project:)\s*(P\d{4,6}\w*)/i) ||
                      cleanText.match(/\b(P\d{4,6}[A-Z]?)\b/);
    if (projMatch) result.projectNumber = projMatch[1].trim();

    // 3. Client / Operating Company Name (e.g. ADNOC, ADNOC OFFSHORE, ADNOC ONSHORE, ARAMCO)
    const clientMatch = cleanText.match(/(ADNOC\s*(?:OFFSHORE|ONSHORE|GAS|SOUR\s*GAS)?)/i) ||
                        cleanText.match(/(?:Client|Company)\s*[:\-\s]+\s*([A-Za-z0-9\s&()\-]+?)(?=\s+Contractor|\s+Vendor|,|\r|\n|$)/i);
    if (clientMatch) {
      result.clientName = (clientMatch[1] || clientMatch[0]).trim();
      result.customerName = result.clientName;
    }

    // 4. Contractor Name (e.g. CPECC, NMDC, NPCC, Archirodon, Petrofac, Technip)
    const contractorMatch = cleanText.match(/\b(CPECC|NMDC|NPCC|ARCHIRODON|PETROFAC|TECHNIP|SAIPEM|MCDERMOTT)\b/i) ||
                            cleanText.match(/Contractor\s*[:\-\s]+\s*([A-Za-z0-9\s&()\-]+?)(?=\s+Vendor|,|\r|\n|$)/i);
    if (contractorMatch) {
      result.contractorName = (contractorMatch[1] || contractorMatch[0]).trim();
      result.epcContractor = result.contractorName;
    }

    // 5. RFI / Notification number: matches "Notification No: NOI-...", "NOTIFICATION N°: P5 DBN...", "RFI-P30350...", etc.
    const woodNotifMatch = cleanText.match(/NOTIFICATION\s*N[°o.]?\s*[:\-]\s*([^\t\r\n]+?)(?=\t|Rev\.?\s*N|$)/i);
    const explicitRfi = cleanText.match(/\b(RFI-[A-Za-z0-9\-_]+)\b/i) ||
                        cleanText.match(/\b(NOI-[A-Za-z0-9\-_]+)\b/i);
    if (woodNotifMatch && woodNotifMatch[1].trim().length >= 5) {
      result.rfiNumber = woodNotifMatch[1].replace(/\s+/g, ' ').trim();
    } else if (explicitRfi) {
      result.rfiNumber = explicitRfi[1].trim();
    } else {
      const notifMatch = cleanText.match(/(?:Notification|NOI|RFI)\s*(?:No|Number|#)?[.:,\s]*\s*([A-Za-z0-9\-_\s/]+?)(?=\s+Rev|\s+Equipment|\s+Materials|,|\n\s*\n|$)/i);
      if (notifMatch) {
        result.rfiNumber = notifMatch[1].replace(/[\r\n\t]+/g, ' ').trim();
      }
    }

    // 5b. MR Number (Material Requisition) & Sub-vendor
    const mrMatch = cleanText.match(/MR\s*(?:number|no\.?)\s*[:\-]\s*([^\t\r\n]+)/i);
    if (mrMatch) result.mrNumber = mrMatch[1].replace(/\s+/g, ' ').trim();

    const subVendorMatch = cleanText.match(/Sub[\-\s]*vendor(?:\s*Name)?\s*[:\-]\s*([^\t\r\n]+)/i);
    if (subVendorMatch) result.subVendor = subVendorMatch[1].replace(/\s+/g, ' ').trim();

    // 6. PO Number: e.g. "PO NO: 2745-2024-73004-AC", "PURCHASE ORDER N°: (LOA No.: 608200- PAB012)", or "PO.No.: P-AiP5-12-IC15-003"
    const poMatch = cleanText.match(/PURCHASE\s*ORDER\s*N[°o.]?\s*[:\-]\s*\(?\s*(?:LOA\s*No\.?\s*[:\-]?\s*)?([A-Za-z0-9][A-Za-z0-9\-\s\/]{3,32}?)(?=\)|Rev|Date|\t|\r|\n|$)/i) ||
                    cleanText.match(/PO\.?\s*NO\.?\s*[:]\s*([A-Za-z0-9\-\/]+)/i) ||
                    cleanText.match(/VENDOR\s+PO\.?\s+NO\.?[.:,\s]*\s*([A-Za-z0-9\-]+)/i) ||
                    cleanText.match(/CONTRACTOR\s+PO[.:,\s]*\s*([A-Za-z0-9\-\/]+)/i) ||
                    cleanText.match(/PO\.?\s+NO\.?[.:,\s]*\s*(P-[A-Za-z0-9\-]+|\d{4,}[\w\-]*)/i);
    if (poMatch) result.poNumber = poMatch[1].replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim();

    const custPoMatch = cleanText.match(/P\.?O\.?\s*No[.:\s]*\s*([0-9]{5,}[\w\-]*)/i);
    if (custPoMatch) result.customerPoNumber = custPoMatch[1].trim();

    // 7. Supplier / Vendor
    const supplierMatch = cleanText.match(/(?:STEELSTRONG\s*VALVES\s*(?:\(INDIA\)\s*PVT\.?\s*LTD\.?)?|KSB\s*MIL\s*CONTROLS\s*LIMITED|SUNDYNE\s*INTERNATIONAL)/i) ||
                          cleanText.match(/Vendor\s*Name(?:\s*&\s*Address)?\s*[:\-]+\s*([^\t\r\n,]+)/i) ||
                          cleanText.match(/Manufacturer\s*&\s*Factory\s*[:\-]+\s*([^\r\n,]+)/i) ||
                          cleanText.match(/Supplier\s*[:]+\s*([^\r\n,]+)/i);
    if (supplierMatch) {
      const candSupplier = (supplierMatch[1] || supplierMatch[0]).replace(/^[:\-&\s]+/, '').trim();
      if (candSupplier.length >= 2 && /[A-Za-z]{2,}/.test(candSupplier)) {
        result.supplierName = candSupplier;
        result.vendorName = candSupplier;
      }
    }

    // 8. Inspection dates (Prefer Required Date / Inspection Dates over document issue Date)
    const monthsPattern = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
    const woodReqRange = cleanText.match(/Required\s*date\s*of\s*Inspection\s*[:\-]\s*From\s*\(date\)\s*[:\-]\s*([0-9]{1,2}[\/\-][0-9]{1,2}[\/\-][0-9]{2,4})[\s\S]{0,60}?to\s*\(date\)\s*[:\-]\s*([0-9]{1,2}[\/\-][0-9]{1,2}[\/\-][0-9]{2,4})/i);
    const dateRegex = new RegExp(`(?:Inspection\\s*Date[s]?\\s*[:\\-\\s]+|Required\\s*date[^:\\r\\n]*[:\\-\\s]+|Date[s]?:?\\s*)([0-9]{1,2}(?:st|nd|rd|th)?(?:\\s*[,&/\\-]\\s*[0-9]{1,2}(?:st|nd|rd|th)?)*\\s*${monthsPattern}['\\s]*[0-9]{2,4}|[0-9]{1,2}[\\-/][0-9]{1,2}[\\-/][0-9]{2,4})`, 'i');
    const dateMatch = cleanText.match(dateRegex);
    if (woodReqRange) {
      result.inspectionDates = `${woodReqRange[1].trim()} to ${woodReqRange[2].trim()}`;
    } else if (dateMatch && !/MOV|PCV|FCV/i.test(dateMatch[1])) {
      result.inspectionDates = dateMatch[1].trim();
    } else {
      const fallbackDate = cleanText.match(/(\d{1,2}(?:st|nd|rd|th)?\s*[,&]\s*\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*['\s]*\d{2,4})/i);
      if (fallbackDate) result.inspectionDates = fallbackDate[1].trim();
    }

    // 9. Location: Place of witness, Shop Address, or Vendor address
    const shopAddrMatch = cleanText.match(/Shop\s*Address\s*[:\-]\s*([^\r\n]+)/i);
    const witnessMatch = cleanText.match(/Place\s*of\s*Witness[\s\S]*?Address\s*([^\r\n]+(?:\r?\n[^\r\n]+){0,2})/i);
    if (shopAddrMatch) {
      result.inspectionLocation = shopAddrMatch[1].replace(/\s+/g, ' ').trim();
    } else if (witnessMatch) {
      result.inspectionLocation = witnessMatch[1].replace(/\s+/g, ' ').replace(/Subject.*$/i, '').trim();
    } else {
      const locMatch = text.match(/(Meladoor[^.]*India\.?)/i) || text.match(/(Survey\s*No[^.\n]+India\.?)/i);
      if (locMatch) result.inspectionLocation = locMatch[1].trim();
    }

    // 10. ITP Reference & Revision: e.g. "2745-73004AC-X002-005", "P30339B-30-99-52-4607", "SDOC-30201_..."
    const itpFullDocMatch = cleanText.match(/(P\d+[A-Z]?-\d+-\d+-\d+-\d+)(?:\s*(?:REV\.?\s*([A-Z0-9]+))?)/i);
    const sdocMatch = cleanText.match(/\b(SDOC-[A-Za-z0-9_\-\/]+(?:\s*\([^)\r\n]+\))?)/i) ||
                      cleanText.match(/\b([A-Z]{2,8}-QAP\/[A-Z0-9_\-\/]+)\b/i);
    const itpDocMatch = cleanText.match(/ITP\s*No[.:\s]*\s*(?!Status\b|Pos\b|Activity\b)([A-Za-z0-9\-_\/]+)/i) ||
                        cleanText.match(/(P\d+[A-Z]?-\d+-\d+-\d+-\d+)/) ||
                        cleanText.match(/ITP\s*(?:Ref\.?|NO)[.:,\s]*\s*(?!Status\b|Pos\b)([A-Za-z0-9\-_ \/]+?)(?=\s+ITP Activity|\s+Activity|\s+Witness|\s+Review|\s+REF|\s+REV|\s+VENDOR|,|\r|\n|$)/i);
    const itpQapMatch = cleanText.match(/([A-Z0-9]+-[A-Z0-9]+-[0-9]+(?:-[A-Z0-9]+)?\s*QAP\s*R\d+\/[A-Z0-9]+)/i);

    if (itpFullDocMatch) {
      result.itpReference = itpFullDocMatch[1].replace(/\s+/g, ' ').trim();
      if (itpFullDocMatch[2] && !result.itpRevision) {
        result.itpRevision = itpFullDocMatch[2].trim();
      }
    } else if (sdocMatch) {
      result.itpReference = sdocMatch[1].replace(/\s+/g, ' ').trim();
    } else if (itpDocMatch) {
      result.itpReference = itpDocMatch[1].trim();
    } else if (itpQapMatch) {
      result.itpReference = itpQapMatch[1].trim();
    }

    // Extract ITP revision if present in RFI
    const revMatch = cleanText.match(/ITP\s*No[\s\S]{0,60}?\bRev\s*#?\s*:\s*([0-9A-Za-z]+)/i) ||
                     cleanText.match(/\bITP\b[\s\S]{0,60}?\bRev(?:ision)?\.?\s*[:\-]?\s*([0-9]+|[A-Z])\b/i) ||
                     cleanText.match(/\b(R\d+\/[A-Z0-9]+)\b/i) ||
                     cleanText.match(/\bRev(?:ision)?\.?\s*[:\-]?\s*([0-9]+|[A-Z])\b/i);
    if (revMatch) {
      result.itpRevision = revMatch[1].trim();
    }

    // 11. Materials / Equipment description: validate correctly per RFI
    const isInvalidMat = (s: string) => !s || /(Certification|3\.2|3\.1|Inspection Details|Annexure|CONTRACTOR|INTERNAL)/i.test(s);
    const matCandidates: string[] = [];

    const poDescMatch = cleanText.match(/PO\s+Description\s*([^\r\n,]+)/i);
    if (poDescMatch && !isInvalidMat(poDescMatch[1])) matCandidates.push(poDescMatch[1].trim());

    const matRfiHeader = cleanText.match(/REQUEST\s+FOR\s+INSPECTION\s*\(RFI\)\s*([A-Za-z0-9\s\(\)]+?)(?=\s+RFI\s+No|\n|$)/i);
    if (matRfiHeader && !isInvalidMat(matRfiHeader[1])) matCandidates.push(matRfiHeader[1].trim());

    const matEquipHeader = cleanText.match(/Equipment\s*[\/&]\s*Materials?\s*[\/&]\s*Activities[\s\S]*?Request for Inspection\s*\(RFI\)[\s\S]*?\n\s*([^\r\n]+)/i);
    if (matEquipHeader && !isInvalidMat(matEquipHeader[1])) {
      let desc = matEquipHeader[1].replace(/-\s*\d+\s*Tag\s*Nos\.?/i, '').trim();
      matCandidates.push(desc);
    }

    const matSupply = cleanText.match(/SUPPLY\s+OF\s+([A-Za-z0-9\s]+?)(?=\s+Document|\s+Rev|\n|$)/i);
    if (matSupply && !isInvalidMat(matSupply[1])) matCandidates.push('SUPPLY OF ' + matSupply[1].trim());

    const matGeneric = cleanText.match(/(?:Materials?|Equipment)\s*(?:Inspected)?\s*[:,\s]+\s*([^\r\n,]+)/i);
    if (matGeneric && !isInvalidMat(matGeneric[1])) matCandidates.push(matGeneric[1].trim());

    if (matCandidates.length > 0) {
      let chosen = matCandidates[0].replace(/\s+/g, ' ').trim();
      if (/VALVE WITH ACTUATOR/i.test(chosen) && !/CONTROL VALVES/i.test(chosen)) {
        chosen = `CONTROL VALVES (${chosen})`;
      }
      result.materialDescription = chosen;
    } else {
      result.materialDescription = '';
    }

    // 12. Activities - Extract strictly as per RFI / Notification of Inspection
    // Trim off attached Transmittal / CRS / bundled ITP pages (after the primary RFI body) so ITP clauses don't pollute RFI scope
    const rawRfiScopeNormalized = cleanText.replace(/(\d+(?:\.\d+)*)\s*©/g, '$1 (c)');
    const attachmentCut = rawRfiScopeNormalized.search(/\n\s*(?:TRANSMITTAL\s*\(ACKNOWLEDGMENT\)|COMMENT\s+RESOLUTION\s+SHEET\s*\(CRS\)|DOCUMENT\s+REVIEW\s+SHEET|THIS\s+DOCUMENT\s+IS\s+INTENDED\s+FOR\s+USE\s+BY\s+ADNOC)/i);
    const rfiNormalizedText = attachmentCut > 250 ? rawRfiScopeNormalized.slice(0, attachmentCut) : rawRfiScopeNormalized;
    // Stitch wrapped clause descriptions where PDF line-wraps split a single activity onto continuation lines
    const rawRfiLines = rfiNormalizedText.split(/\r?\n/);
    const stitchedRfiLines: string[] = [];
    const clauseLineStartRe = /^\s*(?:Clause\s+)?\d{1,2}(?:\.\d{1,3}){1,3}(?:\s*\([a-zA-Z0-9]+\))?(?:\s|$|[-–:])|^\s*\d{1,2}\s*\([a-zA-Z0-9]+\)/i;
    const stopContinuationRe = /^\s*(?:\d{1,2}(?:st|nd|rd|th)\b|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|Inspection\s+Location|Inspection\s+Class|Inspection\s+Date|Tag\s*No\.?|Vendor\s+Location|Sub\s*Vendor|Specialised|Witness\s*[-:]|Review\s*[-:]|Hold\s*[-:]|And\s+all|Activities\b|Remarks|Date\b|Phone|Tel|Mob|Mr\.|Ms\.|E-mail|---\s*PAGE)/i;

    for (const ln of rawRfiLines) {
      const trimmed = ln.trim();
      if (!trimmed) {
        stitchedRfiLines.push('');
        continue;
      }
      if (
        stitchedRfiLines.length > 0 &&
        clauseLineStartRe.test(stitchedRfiLines[stitchedRfiLines.length - 1]) &&
        !clauseLineStartRe.test(trimmed) &&
        !stopContinuationRe.test(trimmed) &&
        stitchedRfiLines[stitchedRfiLines.length - 1].length < 220
      ) {
        stitchedRfiLines[stitchedRfiLines.length - 1] += ' ' + trimmed;
      } else {
        stitchedRfiLines.push(trimmed);
      }
    }
    const stitchedText = stitchedRfiLines.join('\n');
    const activities: any[] = [];

    const detectTpiFromLine = (line: string, fallback = 'W'): string => {
      const tpiParen = line.match(/(?:3\.2\s*TPI|TPIA|TPI|ADNOC)\s*[:=]\s*(H|WR|RW|W|R|M|A)\b/i);
      if (tpiParen) {
        const val = tpiParen[1].toUpperCase();
        return val === 'WR' ? 'RW' : val;
      }
      const trailingCol = line.match(/\s+(H|RW|WR|W|R)(?:\s+\d+%)?(?:\s+(?:H|RW|WR|W|R)(?:\s+\d+%)?){1,3}$/);
      if (trailingCol) {
        const val = trailingCol[1].toUpperCase();
        return val === 'WR' ? 'RW' : val;
      }
      return fallback;
    };

    const addRfiActivity = (rawClause: string, rawDesc: string, tpi = 'W') => {
      const clause = rawClause.replace(/©/g, '(c)').replace(',', '.').replace(/\s+/g, '').trim();
      if (!clause || clause === '10.00' || clause.includes(':')) return;
      const cleaned = this.cleanActivityDescription(rawDesc);
      if (this.isGarbageActivityText(cleaned, clause)) return;

      const existingIdx = activities.findIndex(a => a.clauseNumber === clause);
      if (existingIdx !== -1) {
        if (/^clause\s+/i.test(activities[existingIdx].activityName) || cleaned.length > activities[existingIdx].activityName.length) {
          activities[existingIdx].activityName = cleaned;
        }
        return;
      }
      activities.push({
        clauseNumber: clause,
        activityName: cleaned,
        acceptanceCriteria: 'Conform to approved ITP & project specifications',
        interventionTPIA: tpi,
        isMandatoryInRFI: true,
      });
    };

    // Pass 0 (Tabular Wood/NOI RFI tables): e.g. columns "ITP no. | ITP Status | ITP Pos. | Scope of Inspection | QTY | Date | Tested Component | WOOD | CPY | IA"
    const tableDates: string[] = [];
    const tableComponents: string[] = [];
    const addTabularActivity = (clauseRaw: string, scopeRaw: string, tpiRaw = 'W', extraItpNo = '', extraRev = '', qtyRaw = '', dateRaw = '', compRaw = '') => {
      const clause = String(clauseRaw || '').replace(/©/g, '(c)').replace(',', '.').replace(/\s+/g, '').trim();
      const scope = String(scopeRaw || '').replace(/\s+/g, ' ').trim();
      if (!clause || !/^\d{1,2}(?:\.\d{1,3}){1,3}(?:\([a-z0-9]+\))?$/i.test(clause)) return;
      if (!scope || this.isGarbageActivityText(scope, clause)) return;
      if (extraItpNo && (!result.itpReference || /^(?:Status|Pos|ITP)$/i.test(result.itpReference))) {
        result.itpReference = extraItpNo.replace(/\s+/g, ' ').trim();
      }
      if (extraRev && !result.itpRevision) result.itpRevision = extraRev.trim();
      if (dateRaw && !tableDates.includes(dateRaw)) tableDates.push(dateRaw);
      if (compRaw && !tableComponents.includes(compRaw)) tableComponents.push(compRaw);
      const tpiNorm = /^(H|RW|WR|W|R|M|A)$/i.test(tpiRaw.trim()) ? (tpiRaw.trim().toUpperCase() === 'WR' ? 'RW' : tpiRaw.trim().toUpperCase()) : 'W';
      addRfiActivity(clause, scope, tpiNorm);
    };

    if (layoutPages && layoutPages.length > 0) {
      for (const page of layoutPages) {
        const headerIdx = page.rows.findIndex((r, ri) => {
          const rowTxt = r.items.map(i => i.str).join(' ');
          const twoRowTxt = ri + 1 < page.rows.length
            ? `${rowTxt} ${page.rows[ri + 1].items.map(i => i.str).join(' ')}`
            : rowTxt;
          return /(?:ITP\s*Pos\.?|ITP\s*Step|ITP\s*Act)/i.test(twoRowTxt) &&
                 /(?:Scope\s*of\s*Inspection|Activity|Activities)/i.test(twoRowTxt);
        });
        if (headerIdx === -1) continue;
        const headerBandItems = [
          ...page.rows[headerIdx].items,
          ...(headerIdx + 1 < page.rows.length && /Tested\s*Component|Component|CPY|WOOD|Status/i.test(page.rows[headerIdx + 1].items.map(i => i.str).join(' '))
            ? page.rows[headerIdx + 1].items
            : []),
        ];
        const findHdrX = (pat: RegExp, fb: number) => headerBandItems.find(it => pat.test(it.str))?.x ?? fb;
        const itpNoX = findHdrX(/ITP\s*no/i, 20);
        const itpStatusX = findHdrX(/ITP\s*Status|Status/i, itpNoX + 90);
        const itpPosX = findHdrX(/ITP\s*Pos|ITP\s*Step|Clause/i, itpStatusX + 35);
        const scopeX = findHdrX(/Scope\s*of\s*Inspection|Activity|Activities/i, itpPosX + 40);
        const qtyX = findHdrX(/^QTY|Qty/i, scopeX + 110);
        const dateX = findHdrX(/^Date/i, qtyX + 35);
        const compX = findHdrX(/Tested\s*Component|Component/i, dateX + 55);
        const tpiX = findHdrX(/^(?:WOOD|CPY|IA|TPIA|TPI)$/i, compX + 60);

        const headerEndIdx = headerIdx + (headerBandItems.length > page.rows[headerIdx].items.length ? 1 : 0);
        const headerBottomY = page.rows[headerEndIdx].y;
        const dataRows = page.rows.slice(headerEndIdx + 1).filter(r => {
          const t = r.items.map(i => i.str).join(' ').trim();
          return t && !/^(?:APPLICABLE\s+DOCUMENTS|DOCUMENT\s+NUMBER|Page\s+\d+\s+of)/i.test(t);
        });
        const stopAtIdx = page.rows.findIndex((r, idx) => idx > headerEndIdx && /APPLICABLE\s+DOCUMENTS|DOCUMENT\s+NUMBER/i.test(r.items.map(i => i.str).join(' ')));
        const boundedRows = stopAtIdx !== -1 ? page.rows.slice(headerEndIdx + 1, stopAtIdx) : dataRows;

        const clauseRe = /^\d{1,2}(?:\.\d{1,3}){1,3}(?:\s*\([a-zA-Z0-9]+\))?$/;
        const anchors: Array<{ y: number; clause: string }> = [];
        for (const dr of boundedRows) {
          const cItem = dr.items.find(it => it.x >= itpPosX - 20 && it.x < scopeX - 10 && clauseRe.test(it.str.replace(/\s+/g, '')));
          if (cItem) {
            anchors.push({ y: dr.y, clause: cItem.str.replace(/\s+/g, '') });
          }
        }
        for (let ai = 0; ai < anchors.length; ai++) {
          const a = anchors[ai];
          const topY = ai > 0 ? (anchors[ai - 1].y + a.y) / 2 : Math.min(a.y + 20, headerBottomY - 1);
          const botY = ai + 1 < anchors.length ? (a.y + anchors[ai + 1].y) / 2 : a.y - 35;
          const band = boundedRows.filter(r => r.y <= topY && r.y >= botY);
          const itpParts: string[] = [];
          const statusParts: string[] = [];
          const scopeParts: string[] = [];
          const qtyParts: string[] = [];
          const dateParts: string[] = [];
          const compParts: string[] = [];
          const tpiTokens: string[] = [];
          for (const br of band) {
            for (const it of br.items) {
              if (it.x < itpStatusX - 10) itpParts.push(it.str);
              else if (it.x < itpPosX - 15) statusParts.push(it.str);
              else if (it.x >= scopeX - 15 && it.x < qtyX - 10) scopeParts.push(it.str);
              else if (it.x >= qtyX - 10 && it.x < dateX - 10) qtyParts.push(it.str);
              else if (it.x >= dateX - 10 && it.x < compX - 10) dateParts.push(it.str);
              else if (it.x >= compX - 10 && it.x < tpiX - 10) compParts.push(it.str);
              else if (it.x >= tpiX - 15 && /^(H|RW|WR|W|R|M|A)$/i.test(it.str.trim())) tpiTokens.push(it.str.trim());
            }
          }
          addTabularActivity(
            a.clause,
            scopeParts.join(' '),
            tpiTokens[0] || 'W',
            itpParts.join(''),
            statusParts.join(' '),
            qtyParts.join(' '),
            dateParts.join(' '),
            compParts.join(' ')
          );
        }
      }
    }

    // Also inspect structured tables extracted by pdf-parse / docx for the same "ITP Pos. + Scope of Inspection" schema
    if (activities.length === 0 && Array.isArray(tables) && tables.length > 0) {
      for (const tbl of tables) {
        if (!Array.isArray(tbl) || tbl.length < 2) continue;
        const hdrRowIdx = tbl.findIndex(row => {
          const joined = (row || []).join(' ');
          return /(?:ITP\s*Pos\.?|ITP\s*Step|Clause)/i.test(joined) && /(?:Scope\s*of\s*Inspection|Activity|Activities)/i.test(joined);
        });
        if (hdrRowIdx === -1) continue;
        const hdr = tbl[hdrRowIdx].map(c => String(c || '').toLowerCase());
        const cPos = hdr.findIndex(h => /itp\s*pos|itp\s*step|clause/.test(h));
        const cScope = hdr.findIndex(h => /scope\s*of\s*inspection|activit/.test(h));
        const cItp = hdr.findIndex(h => /itp\s*no/.test(h));
        const cStatus = hdr.findIndex(h => /itp\s*status/.test(h));
        const cDate = hdr.findIndex(h => /^date/.test(h));
        const cComp = hdr.findIndex(h => /component/.test(h));
        const cTpi = hdr.findIndex(h => /\b(?:wood|cpy|tpia|tpi|ia)\b/.test(h));
        if (cPos === -1 || cScope === -1) continue;
        for (const r of tbl.slice(hdrRowIdx + 1)) {
          addTabularActivity(
            r[cPos] || '',
            r[cScope] || '',
            cTpi !== -1 ? (r[cTpi] || 'W') : 'W',
            cItp !== -1 ? (r[cItp] || '') : '',
            cStatus !== -1 ? (r[cStatus] || '') : '',
            '',
            cDate !== -1 ? (r[cDate] || '') : '',
            cComp !== -1 ? (r[cComp] || '') : ''
          );
        }
      }
    }

    // Inline collapsed Wood/NOI table fallback (handles .doc/.docx or single-line PDF text extraction where cells are flattened with spaces/tabs)
    if (activities.length === 0) {
      const flatText = cleanText.replace(/\s+/g, ' ');
      const woodRowRe = /\b((?:SDOC-[A-Za-z0-9_\-\/]+|[A-Z]{2,10}-[A-Za-z0-9_\-\/]{8,})(?:\s*\([^)\r\n]{4,60}\))?)\s+(?:Rev\.?\s*)?([A-Za-z0-9]{1,3})\s+(\d{1,2}(?:\.\d{1,3}){1,3}(?:\s*\([a-z0-9]+\))?)\s+([A-Za-z][^\r\n]{4,180}?)(?=\s+\d+\s*(?:Set|Sets|Nos|No|Pcs|Pc|Ea|Unit|Units|Lot|Lots|Mtr|Kg|Item)\b|\s+\d{1,2}\/\d{1,2}\/\d{2,4}|\s+[WHRM](?:\s+[WHRM\-]){1,3}|$)/gi;
      let wm;
      while ((wm = woodRowRe.exec(flatText)) !== null) {
        const tailChunk = flatText.slice(wm.index + wm[0].length, wm.index + wm[0].length + 120);
        const dateInTail = tailChunk.match(/\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/);
        const compInTail = tailChunk.match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\s+([A-Za-z][A-Za-z0-9\s\-]{2,40}?)(?=\s+[WHRM\-](?:\s+[WHRM\-]){1,3}|\s+SDOC-|$)/i);
        const tpiInTail = tailChunk.match(/\s+(H|RW|WR|W|R)\s+(?:H|RW|WR|W|R|-)\b/i);
        addTabularActivity(
          wm[3],
          wm[4],
          tpiInTail ? tpiInTail[1] : 'W',
          wm[1],
          wm[2],
          '',
          dateInTail ? dateInTail[1] : '',
          compInTail ? compInTail[1].trim() : ''
        );
      }
    }

    if (tableDates.length > 0 && !result.inspectionDates) {
      result.inspectionDates = tableDates.join(', ');
    }
    if (tableComponents.length > 0 && !result.materialDescription) {
      result.materialDescription = tableComponents.join(', ');
    }

    const usedTabularNoi = activities.length > 0;

    if (!usedTabularNoi) {
      // Format A: Multi-level clauses (e.g. "5.2.2", "6.1(a)", "6.3(c)", "19.5", "4.1(a) - Assembled Valve...")
      const stepRegex = /(?:^|\n)\s*(?:Clause\s+)?(\d{1,2}(?:[.,]\d{1,2}){1,3}(?:\s*\([a-zA-Z0-9]+\))?|\d{1,2}\s*\([a-zA-Z0-9]+\))\s*[-–:]?\s*([A-Za-z][^\n\r]+)/gi;
      let sm;
      while ((sm = stepRegex.exec(stitchedText)) !== null) {
        addRfiActivity(sm[1], sm[2], detectTpiFromLine(sm[2], 'W'));
      }

      // Format B: Fallback inline search for decimal/subclause patterns (same-line separator only; never cross newlines)
      const activityRegex = /(?:Clause\s+)?(\d{1,2}(?:\.\d{1,2}){1,3}(?:\s*\([a-z0-9]+\))?)(?:[ \t]*[-–:][ \t]*|\t+|[ \t]+(?=[A-Z]))([A-Za-z][^\r\n,]{3,140}?)(?=[ \t]+\d+[ \t]*(?:Set|Nos|Pcs|Ea)\b|[ \t]+\d{1,2}\/\d{1,2}\/\d{2,4}|[ \t]+[WHRM](?:[ \t]+[WHRM\-]){1,3}|,|\r|\n|$)/gi;
      let am;
      while ((am = activityRegex.exec(stitchedText)) !== null) {
        if (!am[2].includes('mm/y') && !/^(?:Witness|Review|Hold)\s*[-–:]/i.test(am[2])) {
          addRfiActivity(am[1], am[2], detectTpiFromLine(am[2], 'W'));
        }
      }
    }

    // Format C: Explicit Witness / Review / Hold clause lists (e.g. "Witness- 6.1, 6.2(b), 6.3(c), 8.7" or "Review- 6.4(d), 8.1")
    const wrRegex = /(Witness|Hold|Review)\s*[-–:]\s*([\d.,()\s©a-zA-Z/\r\n]{2,260}?)(?=\b(?:Review|Witness|Hold|Inspection|Remarks|And\s+all|Vendor|Place)\b|\n\s*\n|$)/gi;
    let wrMatch;
    while ((wrMatch = wrRegex.exec(rfiNormalizedText)) !== null) {
      const label = wrMatch[1].toLowerCase();
      const tpi = label.startsWith('h') ? 'H' : (label.startsWith('r') ? 'R' : 'W');
      const listChunk = wrMatch[2];
      const clauseTokenRe = /(\d{1,2}(?:\.\d{1,2}){1,3}(?:\s*\([a-z0-9]+\))?)/gi;
      let tok;
      while ((tok = clauseTokenRe.exec(listChunk)) !== null) {
        const cNum = tok[1].replace(/\s+/g, '').trim();
        const matchingSubClauses = activities.filter(
          a => a.clauseNumber === cNum || a.clauseNumber.startsWith(cNum + '(')
        );
        if (matchingSubClauses.length === 0) {
          addRfiActivity(cNum, `Clause ${cNum}`, tpi);
        } else {
          for (const found of matchingSubClauses) {
            found.interventionTPIA = tpi;
          }
        }
      }
    }

    // Format D: Scope of Inspection block (only when no numbered RFI activities exist yet, to catch unnumbered bullet scopes)
    if (activities.length === 0) {
      const scopeMatch = rfiNormalizedText.match(/(?:Scope\s*of\s*Inspection|Inspection\s*Activities|Activities\s*to\s*be\s*witnessed|Stage\s*of\s*Inspection)[\s\S]{0,1200}?(?=\b(?:APPLICABLE\s+DOCUMENTS|DOCUMENT\s+NUMBER|Approval\s+Status|Attachments|Attendees|Signatures|Place\s*of\s*Witness|Inspection\s*Notification|Inspection\s+Location|Implementation\s+Contractor|Contact\s+Name|Vendor\/Sub-vendor|Note:|Remarks:|TRANSMITTAL|COMMENT\s+RESOLUTION|$))/i);
      if (scopeMatch) {
        const scopeLines = scopeMatch[0]
          .split(/\r?\n/)
          .map(l => l.trim())
          .filter(l => l.length > 3);

        for (const line of scopeLines) {
          if (/^(?:Scope\s*of\s*Inspection|Inspection\s*Activities|Activities\s*to\s*be\s*witnessed|Stage\s*of\s*Inspection|Tested\s*Component|QTY\b|ITP\s*no|ITP\s*Status|ITP\s*Pos)/i.test(line)) continue;
          if (/^(?:Contractor|Vendor|Manufacturer|Sub[\s\-]*supplier|Place of|Date|PO No|Job No|Project|Client|Notification|RFI)/i.test(line)) continue;
          if (/^(?:Please find|We request|Kindly|This is to|Dear Sir)/i.test(line)) continue;

          const cleanName = line.replace(/^[\s\-•*▪►\d+.)([\]]+/, '').trim();
          if (cleanName.toLowerCase().includes('confidential') || cleanName.toLowerCase().includes('page ')) continue;
          if (this.isGarbageActivityText(cleanName)) continue;

          // Only accept real decimal clauses (e.g. 3.9.5, 5.2.2) or subclauses (6.1(a)); never turn bare section indices "1", "2" into Clause 1 / Clause 2
          const clauseM = line.match(/^(\d{1,2}(?:\.\d{1,3}){1,3}(?:\s*\([a-z0-9]+\))?|\d{1,2}\s*\([a-z0-9]+\))/i);
          const clause = clauseM ? clauseM[1].replace(/\s+/g, '') : `Scope-${activities.length + 1}`;
          addRfiActivity(clause, cleanName, 'W');
        }
      }
    }

    if (activities.length > 0) result.activities = this.normalizeActivityList(activities);

    // 11. Items extraction supporting multiple RFI styles:
    const months = /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;
    const isTagNumber = (s: string) => {
      if (!s || s.length < 5 || s.length > 40) return false;
      if (/^(?:rfi|itp|po|project|item|sl|rev|qap|iso|vendor|p30)/i.test(s)) return false;
      if (months.test(s)) return false;
      if (s.endsWith('-') || s.startsWith('-')) return false;
      // Must contain at least two letters (e.g. PCV, FCV, MOV) and not be pure numbers
      if (!/[a-z]{2,}/i.test(s)) return false;
      return /^\d{2}-\d{2}-[A-Za-z0-9\-]+$/.test(s) || /^\d{2}-[A-Za-z]{2,5}-[A-Za-z0-9\-]+$/.test(s);
    };

    const items: any[] = [];

    // Format 1: Explicit "Tag No.:" lines (Primary RFI item style)
    const tagLines = text.split(/\r?\n/).filter(l => /Tag\s*No[.:]/i.test(l));
    for (const line of tagLines) {
      const tagMatch = line.match(/Tag\s*No[.:]*\s*([0-9]{2}-[0-9]{2}-[A-Za-z0-9\-]+|[0-9]{2}-[A-Za-z]{2,5}-[A-Za-z0-9\-]+)/i);
      if (tagMatch) {
        const rawTag = tagMatch[1].trim();
        if (isTagNumber(rawTag) && !items.some(i => i.tagNumber === rawTag)) {
          const poItemMatch = line.match(/(?:PO\s*SL\s*No[.:]*|PO\s*Item[.:]*|Item\s*No[.:]*)\s*([0-9]+)/i);
          const ksbRefMatch = line.match(/(?:KSB\s*Ref[.:\sNo]*|Job\s*No[.:]*|Ref\s*No[.:]*)\s*([A-Za-z0-9\-]+)/i);
          const valveSlMatch = line.match(/(?:Valve\s*SL\s*No[.:]*|Valve\s*Serial[.:]*|Serial\s*No[.:]*)\s*([0-9A-Za-z]+)/i);

          items.push({
            poItemNo: poItemMatch ? `'${poItemMatch[1].trim()}` : "'1",
            tagNumber: rawTag,
            serialNumber: valveSlMatch ? valveSlMatch[1].trim() : '',
            jobNo: ksbRefMatch ? ksbRefMatch[1].trim() : '',
            itemName: result.materialDescription || '',
            sizeInch: '',
            rating: '',
            bodyMaterial: '',
            orderedQty: 1,
            presentedQty: 1,
            acceptedThisVisit: 1,
            acceptedToDate: 1,
          });
        }
      }
    }

    // Format 2: Table / Annexure style (e.g. RFI-109 table) - ONLY if Format 1 found no items
    if (items.length === 0) {
      const pattern2 = /[''`](\d+)\s+([0-9]{2}-[0-9]{2}-[A-Za-z]+(?:\s*-\s*)?[0-9A-Za-z\-]+)\s+([0-9]+)\s+([A-Za-z0-9]+)\s+([^\n]*)/g;
      let match;
      while ((match = pattern2.exec(text)) !== null) {
        const rawTag = match[2].replace(/\s+/g, '');
        if (isTagNumber(rawTag) && !items.some(i => i.tagNumber === rawTag)) {
          const details = match[5].trim();
          const sizeMatch = details.match(/(\d+['"])/);
          const ratingMatch = details.match(/(ASME\s*#?\d+\s*\w*)/i);
          const matMatch = details.match(/(Gr\s*\w+|WCC|LCC|CF8M)/i);
          const seriesMatch = details.match(/(\d{5})/);

          items.push({
            poItemNo: `'${match[1]}`,
            tagNumber: rawTag,
            serialNumber: match[3],
            jobNo: match[4],
            itemName: result.materialDescription || '',
            sizeInch: sizeMatch ? sizeMatch[1] : '',
            rating: ratingMatch ? ratingMatch[1] : '',
            bodyMaterial: matMatch ? matMatch[1] : '',
            valveSeries: seriesMatch ? seriesMatch[1] : '',
            orderedQty: 1,
            presentedQty: 1,
            acceptedThisVisit: 1,
            acceptedToDate: 1,
          });
        }
      }
    }

    // Format 3: Delimited row style (CSV / Excel / Word table tabs)
    if (items.length === 0) {
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const parts = line.split(/[,;\t]/).map(p => p.trim().replace(/^["']|["']$/g, ''));
        if (parts.length >= 2) {
          const tagIdx = parts.findIndex(p => isTagNumber(p));
          if (tagIdx !== -1) {
            const rawTag = parts[tagIdx];
            if (!items.some(i => i.tagNumber === rawTag)) {
              const itemNo = tagIdx > 0 && /^\d+$/.test(parts[0]) ? parts[0] : `${items.length + 1}`;
              const serialNo = (parts[tagIdx + 1] && !parts[tagIdx + 1].toLowerCase().includes('valve')) ? parts[tagIdx + 1] : '';
              const desc = parts.find(p => /valve|pipe|fitting|flange/i.test(p)) || 'Control Valve';
              items.push({
                poItemNo: `'${itemNo}`,
                tagNumber: rawTag,
                serialNumber: serialNo,
                jobNo: '',
                itemName: desc,
                sizeInch: "24''",
                rating: 'ASME #600 RF',
                bodyMaterial: 'Gr WCC',
                orderedQty: 1,
                presentedQty: 1,
                acceptedThisVisit: 1,
                acceptedToDate: 1,
              });
            }
          }
        }
      }
    }

    // Format 4: Generic Tag detection if items still empty:
    if (items.length === 0) {
      const tagRegex = /\b(\d{2}-\d{2}-[A-Za-z]{2,4}\s*-\s*\d{4}\s*-\s*\d{2}[A-Za-z]?)\b/g;
      let match;
      while ((match = tagRegex.exec(text)) !== null) {
        const tag = match[1].replace(/\s+/g, '');
        if (isTagNumber(tag) && !items.some(i => i.tagNumber === tag)) {
          items.push({
            poItemNo: "'1",
            tagNumber: tag,
            serialNumber: '',
            jobNo: '',
            itemName: 'Control Valve',
            sizeInch: "24''",
            rating: 'ASME #600 RF',
            bodyMaterial: 'Gr WCC',
            orderedQty: 1,
            presentedQty: 1,
            acceptedThisVisit: 1,
            acceptedToDate: 1,
          });
        }
      }
    }

    // Format 5: Generic placeholder detection (e.g. "Ball & Seat (for all)", offering qty: 3600, "The final annexure (detailed offer list) will be shared at the time of inspection")
    // When RFI does NOT have individual item details, we flag it so materials can be picked up from the Offer list!
    const placeholderMatch = cleanText.match(/(?:Ball\s*&\s*Seat(?:\s*\(for\s*all\))?|Trims(?:\s*\(for\s*all\))?)/i);
    const qtyMatch = cleanText.match(/Offering\s*qty[\s\S]{0,30}?(\d{2,})/i) || cleanText.match(/(\d{3,})\s+(?:The\s+final\s+annexure|detailed\s+offer)/i);
    const annexureNote = cleanText.includes('detailed offer list') || cleanText.includes('final annexure') || cleanText.includes('shared at the time of inspection');

    if (items.length === 0 && (placeholderMatch || annexureNote)) {
      const genericName = placeholderMatch ? placeholderMatch[0].trim() : 'Ball & Seat (for all)';
      const totalOfferingQty = qtyMatch ? parseInt(qtyMatch[1], 10) : 3600;
      items.push({
        poItemNo: "'1",
        tagNumber: genericName,
        itemName: genericName,
        orderedQty: totalOfferingQty,
        presentedQty: totalOfferingQty,
        acceptedThisVisit: totalOfferingQty,
        acceptedToDate: totalOfferingQty,
        isPlaceholder: true,
        remarks: 'The final annexure (detailed offer list) will be shared at the time of inspection.',
      });
      result.rfiHasNoDetails = true;
    }

    if (items.length > 0) {
      result.items = items;
      result.tagNumbers = items.map(i => i.tagNumber);
      if (items.some(i => i.isPlaceholder)) {
        result.rfiHasNoDetails = true;
      }
    } else {
      result.rfiHasNoDetails = true;
    }

    // Contact persons
    const contacts: string[] = [];
    const contactRegex = /Mr\.\s+([A-Z][a-z]+\s+[A-Z][a-z]*(?:\s+[A-Z])?)/g;
    let match;
    while ((match = contactRegex.exec(text)) !== null) {
      if (!contacts.includes(match[1])) contacts.push(match[1]);
    }
    if (contacts.length > 0) result.contactPersons = contacts;

    return result;
  }

  /**
   * Helper to parse CSV or tab-delimited text line with quotes
   */
  public parseCsvLine(line: string): string[] {
    if (line.includes('\t')) {
      return line.split('\t').map(cell => {
        const t = cell.trim();
        if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
          return t.slice(1, -1).replace(/""/g, '"').trim();
        }
        return t;
      });
    }
    const result: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (!inQuotes && cur.trim().length === 0) {
          inQuotes = true;
        } else if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (inQuotes && (i + 1 >= line.length || line[i + 1] === ',' || line[i + 1] === ';')) {
          inQuotes = false;
        } else {
          cur += '"';
        }
      } else if ((ch === ',' || ch === ';') && !inQuotes) {
        result.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    result.push(cur.trim());
    return result;
  }

  /**
   * Parse ITP document text to extract clauses, reference documents, and activities
   */
  public parseITP(
    text: string,
    layoutPages?: Array<{ pageNumber: number; rows: Array<{ y: number; items: Array<{ x: number; str: string }> }> }>
  ): any {
    const result: any = { documentType: 'ITP' };

    // Clean hyphenated word wraps
    const cleanText = text.replace(/([A-Za-z0-9]+-)\s*[\r\n]+\s*([A-Za-z0-9]+)/g, '$1$2');

    // ITP / Document Number (prefer full project ITP code like P30339B-30-99-52-4607 over partial numbers)
    const adnocDoc = cleanText.match(/ADNOC\s+(?:Offshore|Onshore)\s+Document\s+No\.?\s*[:\s]*\s*([A-Za-z0-9\-_]+)/i) ||
                     cleanText.match(/Contractor\s+Document\s+No\.?\s*[:\s]*\s*([A-Za-z0-9\-_]+)/i);
    const fullProjectItpMatch = cleanText.match(/\b(P\d+[A-Z]?-\d+-\d+-\d+-\d+)\b/) ||
                                cleanText.match(/\b(PNC105-[A-Za-z0-9\-]+)\b/i);
    const genericItpMatch = cleanText.match(/ITP\s*NO[.:,\s]*\s*([A-Za-z0-9\-_ \/]+?)(?=\s+REF|\s+REV|\s+VENDOR|,|\r|\n|$)/i);

    if (fullProjectItpMatch) {
      result.itpNumber = fullProjectItpMatch[1].trim();
    } else if (adnocDoc && !/^TITLE$/i.test(adnocDoc[1])) {
      result.itpNumber = adnocDoc[1].trim();
    } else if (genericItpMatch) {
      result.itpNumber = genericItpMatch[1].trim();
    }

    // Revision (avoid matching across newlines into CTA-VD transmittal IDs or matching "Review")
    const revMatch = cleanText.match(/\bRevision[ \t]*[:][ \t]*([A-Za-z0-9]+)\b/i) ||
                     cleanText.match(/\bRev\.?[ \t]*No\.?[ \t]*[:][ \t]*([A-Za-z0-9]+)\b/i) ||
                     cleanText.match(/\bRev\.[ \t]*:[ \t]*([A-Za-z0-9]+)\b/i) ||
                     cleanText.match(/\bRev[ \t]+([0-9]{1,2}|[A-Z])\b/);
    if (revMatch) {
      result.revision = revMatch[1].trim();
      result.itpRevision = result.revision;
    }

    // Project Name / Subject
    const projMatch = cleanText.match(/(Lower\s*Zakum[\s\S]*?Project)/i) ||
                      cleanText.match(/(INSPECTION\s*&\s*TEST\s*PLAN\s*FOR\s*[^\r\n]+)/i);
    if (projMatch) result.projectName = projMatch[1].replace(/\s+/g, ' ').trim();

    // Item / Package Description
    const itemDescMatch = cleanText.match(/Item\s+Description\s*[:\s]*([^\r\n]+)/i) ||
                          cleanText.match(/PO\s+Description\s*[:\s]*([^\r\n]+)/i);
    if (itemDescMatch) result.itemDescription = itemDescMatch[1].trim();

    // Equipment Tag No
    const tagMatch = cleanText.match(/Equipment\s+Tag\s+No\.?\s*[:\s]*([^\r\n]+)/i);
    if (tagMatch) result.equipmentTagNo = tagMatch[1].trim();

    // Supplier / Vendor
    const supplierMatch = cleanText.match(/Vendor\s+Name\s*[:\s]*([^\r\n]+)/i) ||
                          cleanText.match(/Supplier[:\s]*([^\r\n]+)/i) ||
                          cleanText.match(/(SUNDYNE\s+INTERNATIONAL|STEELSTRONG\s+VALVES)/i);
    if (supplierMatch) result.supplier = (supplierMatch[1] || supplierMatch[0]).trim();

    // Client / Operating Company Name (e.g. ADNOC, ADNOC OFFSHORE, ADNOC ONSHORE)
    const clientMatch = cleanText.match(/(ADNOC\s*(?:OFFSHORE|ONSHORE|GAS|SOUR\s*GAS)?)/i) ||
                        cleanText.match(/(?:Client|Company)\s*[:\-\s]+\s*([A-Za-z0-9\s&()\-]+?)(?=\s+Contractor|\s+Vendor|,|\r|\n|$)/i);
    if (clientMatch) {
      result.clientName = (clientMatch[1] || clientMatch[0]).trim();
      result.customerName = result.clientName;
    }

    // Contractor Name (e.g. NMDC, NPCC, CPECC, Archirodon)
    const contractorMatch = cleanText.match(/\b(NMDC|NPCC|CPECC|ARCHIRODON|PETROFAC|TECHNIP|SAIPEM|MCDERMOTT)\b/i) ||
                            cleanText.match(/Contractor\s*[:\-\s]+\s*([A-Za-z0-9\s&()\-]+?)(?=\s+Vendor|,|\r|\n|$)/i);
    if (contractorMatch) {
      result.contractorName = (contractorMatch[1] || contractorMatch[0]).trim();
      result.epcContractor = result.contractorName;
    }

    // Applicable Codes & Standards Extraction (e.g. ASME B16.34, API 598, ISO 15848, NACE MR0175, ASTM A961)
    const knownStandards: Array<{ code: string; desc: string }> = [
      { code: 'ASME B16.34', desc: 'Valves - Flanged, Threaded and Welding End' },
      { code: 'API 598', desc: 'Valve Inspection and Testing' },
      { code: 'API 6D', desc: 'Specification for Pipeline and Piping Valves' },
      { code: 'ASME VIII Div. 1', desc: 'Boiler and Pressure Vessel Code (Section VIII)' },
      { code: 'ISO 15848-1', desc: 'Industrial Valves - Measurement and Test Procedures for Fugitive Emissions' },
      { code: 'ISO 15848-2', desc: 'Production Acceptance Test of Industrial Valves for Fugitive Emissions' },
      { code: 'NACE MR0175', desc: 'Petroleum and Natural Gas Industries Materials for H2S-Containing Environments' },
      { code: 'ISO 15156', desc: 'Materials for Use in H2S-Containing Environments in Oil and Gas Production' },
      { code: 'ASTM A961', desc: 'Common Requirements for Steel Flanges, Forged Fittings, Valves and Parts' },
      { code: 'ASTM A216', desc: 'Standard Specification for Steel Castings, Carbon, Suitable for Fusion Welding' },
      { code: 'ASTM A350', desc: 'Standard Specification for Carbon and Low-Alloy Steel Forgings' },
      { code: 'MSS SP-55', desc: 'Quality Standard for Steel Castings for Valves, Flanges and Fittings' },
      { code: 'MSS SP-61', desc: 'Pressure Testing of Valves' },
      { code: 'BS EN 10204', desc: 'Metallic Products - Types of Inspection Documents (3.1 / 3.2)' },
      { code: 'ISO 9001', desc: 'Quality Management Systems - Requirements' },
    ];

    const extractedStandards: Array<{ docNo: string; rev: string; description: string }> = [];
    for (const std of knownStandards) {
      const re = new RegExp(`\\b${std.code.replace('.', '\\.')}\\b`, 'i');
      if (re.test(cleanText)) {
        extractedStandards.push({
          docNo: std.code,
          rev: '',
          description: std.desc,
        });
      }
    }
    // Also extract generic standard codes mentioned like ASTM A..., API ..., ISO ...
    const customStdRegex = /\b((?:ASTM\s+[A-Z][0-9]+|API\s+[0-9]+[A-Z]?|ISO\s+[0-9]+(?:-[0-9]+)?|ASME\s+[A-Z0-9\.]+))\b/gi;
    let cm;
    while ((cm = customStdRegex.exec(cleanText)) !== null) {
      const code = cm[1].replace(/\s+/g, ' ').trim();
      if (!extractedStandards.some(s => s.docNo.toLowerCase() === code.toLowerCase())) {
        extractedStandards.push({ docNo: code, rev: '', description: '' });
      }
    }
    if (extractedStandards.length > 0) result.standards = extractedStandards;

    // Applicable Project Drawings & Specifications Extraction
    const extractedDrawings: Array<{ docNo: string; rev: string; description: string; statusNmdc?: string; statusCompany?: string }> = [];
    const drawingRegex = /\b((?:2745-[A-Za-z0-9\-]+|P\d+[A-Z]?-[0-9\-]+|AD-27-[A-Za-z0-9\-]+|AGES-[A-Za-z0-9\-]+))\b/g;
    let dm;
    while ((dm = drawingRegex.exec(cleanText)) !== null) {
      const dNo = dm[1].trim();
      if (dNo !== result.itpNumber && !extractedDrawings.some(d => d.docNo === dNo)) {
        extractedDrawings.push({
          docNo: dNo,
          rev: '',
          description: dNo.includes('SP') ? 'Specification' : (dNo.includes('SP-07') || dNo.includes('SP-0013') ? 'Procedure' : 'Drawing / Technical Doc'),
          statusNmdc: 'Approved',
          statusCompany: 'Approved',
        });
      }
    }
    if (extractedDrawings.length > 0) result.drawings = extractedDrawings;

    // Consolidated applicable documents array
    result.applicableDocuments = [
      ...extractedStandards.map(s => ({ docNo: s.docNo, revision: s.rev, description: s.description, type: 'STANDARD' })),
      ...extractedDrawings.map(d => ({ docNo: d.docNo, revision: d.rev, description: d.description, type: 'DRAWING' }))
    ];

    // Standard ITP clause criteria & reference documents mapping
    const standardCriteriaMap: Record<string, { ref: string; record: string }> = {
      '19.1': { ref: 'Drawing 2745-73004AC-J005-019, NACE MR0175, AD-27-I-50420', record: 'Material certificate type 3.2' },
      '19.2': { ref: 'Sundyne supplier procedure', record: 'HT report' },
      '19.3': { ref: 'Approved NDT procedure, ASME VIII Div.1 Appendix 7', record: 'RT Report' },
      '19.4': { ref: 'API 598', record: 'Hydrostatic Test Report' },
      '19.5': { ref: 'Approved NDT procedure, ASME VIII Div.1 Appendix 7, Drawing 2745-73004AC-J005-019', record: 'PT Report' },
      '19.6': { ref: 'Approved Drawing 2745-73004AC-J005-019, PMI procedure, ASME VIII Div.1 Appendix 7', record: 'PMI Report' },
      '19.7': { ref: 'Manual valve drawing 2745-73004AC-J005-011, Sundyne procedure 2745-J-SP-0013, AD-27-I-50420', record: 'FAT report' },
      '19.8': { ref: 'ISO 15848 Part 1 & 2', record: 'FET report' },
      '19.9': { ref: 'Approved Drawing 2745-73004AC-J036-008', record: 'Visual & Dimensional certificate' },
      '19.10': { ref: 'Approved Painting procedure AD-27-D-10124 (Addendum to AGES-SP-07-004)', record: 'Surface preparation inspection report' },
      '19.11': { ref: 'FROSIO level 2 or NACE level 2, AD-27-D-10124', record: 'Painting Certificate' },
      '19.12': { ref: 'Approved Painting procedure AD-27-D-10124', record: 'Painting Adhesion Test report' },
      '19.13': { ref: 'Sundyne supplier documentation', record: 'Final inspection clearance report' },
    };

    // Extract clause activities (supporting 2-4 level clauses: 3.1, 5.2.2, 6.1(a), 19.5, plus tabular rows)
    const itpNormalizedText = cleanText.replace(/(\d+(?:\.\d+)*)\s*©/g, '$1 (c)');
    const clauses: any[] = [];
    const isCommentNoise = (s: string) =>
      /^(?:kindly\s+note|please\s+note|incorporated|same\s+is|and\s+(?:same|was|also)|have\s+already|not\s+applicable|as\s+per\s+ages|as\s+per\s+approved|one\s+(?:sample|per)\b|per\s+type\b|on\s+sample\b|specified\s+in\s+clause|page\s+\d+)/i.test(s.trim()) ||
      s.trim().length < 4;

    const pushItpClause = (rawClause: string, rawDesc: string, tpi = 'W') => {
      const clauseNum = rawClause.replace(/©/g, '(c)').replace(',', '.').replace(/\s+/g, '').trim();
      if (!clauseNum || /^\d{2}\.\d{4}$/.test(clauseNum)) return;
      const desc = this.cleanActivityDescription(rawDesc);
      if (!desc || isCommentNoise(desc) || this.isGarbageActivityText(desc, clauseNum)) return;
      const std = standardCriteriaMap[clauseNum];
      const criteriaStr = std ? `${std.ref}. Verifying record: ${std.record}` : `Conform to approved ITP & project specifications (Clause ${clauseNum})`;
      if (!clauses.some(c => c.clauseNumber === clauseNum)) {
        clauses.push({
          clauseNumber: clauseNum,
          activityDescription: desc,
          activityName: desc,
          referenceDocument: std ? std.ref : '',
          verifyingRecord: std ? std.record : '',
          acceptanceCriteria: criteriaStr,
          interventionTPIA: tpi,
        });
      }
    };

    // Pass 0 (Preferred for table-based ITP PDFs): Coordinate-aware column parsing from pdfjs layoutPages
    if (layoutPages && layoutPages.length > 0) {
      for (const page of layoutPages) {
        const pageTopText = page.rows.slice(0, 12).map(r => r.items.map(i => i.str).join(' ')).join(' ');
        if (/COMMENT\s+RESOLUTION\s+SHEET|ARCO\s+COMMENTS/i.test(pageTopText)) continue;

        const headerRowIdx = page.rows.findIndex(r => {
          const rowText = r.items.map(i => i.str).join(' ');
          return /(?:Act\.?\s*No|Sl\.?\s*No|Clause\s*No)/i.test(rowText) &&
                 /(?:Activity\s*Description|Inspection\s*Activity|Activity)/i.test(rowText);
        });
        if (headerRowIdx === -1) continue;

        // Detect column boundaries across header row + adjacent multi-line header rows
        const headerBand = page.rows.slice(Math.max(0, headerRowIdx - 2), Math.min(page.rows.length, headerRowIdx + 3));
        const findColX = (pat: RegExp, fallback: number): number => {
          for (const hr of headerBand) {
            const it = hr.items.find(i => pat.test(i.str));
            if (it) return it.x;
          }
          return fallback;
        };

        const descX = findColX(/(?:Activity\s*Description|Inspection\s*Activity|Activity)/i, 55);
        const extX = findColX(/(?:Extent|Examina|Frequency)/i, 200);
        const refX = findColX(/(?:Reference\s*Doc|Ref\.?\s*Doc)/i, 250);
        const critX = findColX(/(?:Acceptance\s*Criteria|Criteria)/i, 360);
        const verifX = findColX(/(?:Verifying|Verify|Record)/i, 460);
        const tpiZoneStart = findColX(/(?:Sub\s*Vendor|Quality\s*Intervention|TPIA|KSB|Vendor|Witness)/i, 520);
        const tpiaColX = findColX(/TPIA/i, -1);

        const rawDataRows = page.rows.slice(headerRowIdx + 1).filter(r => {
          const txt = r.items.map(i => i.str).join(' ').trim();
          if (!txt) return false;
          if (/^(?:Page\s+\d+\s+of|Security\s+Code|ADNOC\s+Classification|Notification\s+Period|where\s+3\.2|certification|Onshore|required\))/i.test(txt)) return false;
          if (/^(?:Extent\s+of|Reference\s+Document|Verifying|Document|Remarks)$/i.test(txt)) return false;
          return true;
        });

        const clauseRe = /^(\d{1,2}(?:\.\d{1,3}){1,3}(?:\s*\([a-zA-Z0-9]+\))?)$/;
        const anchors: Array<{ idx: number; y: number; clauseNumber: string }> = [];
        for (let ri = 0; ri < rawDataRows.length; ri++) {
          const firstItem = rawDataRows[ri].items.find(it => it.x < descX - 4);
          if (!firstItem) continue;
          const normC = firstItem.str.replace(/©/g, '(c)').replace(/\s+/g, '');
          if (clauseRe.test(normC)) {
            anchors.push({ idx: ri, y: rawDataRows[ri].y, clauseNumber: normC });
          }
        }
        if (anchors.length === 0) continue;

        for (let ai = 0; ai < anchors.length; ai++) {
          const anchor = anchors[ai];
          const prevAnchorY = ai > 0 ? anchors[ai - 1].y : page.rows[headerRowIdx].y;
          const nextAnchorY = ai + 1 < anchors.length ? anchors[ai + 1].y : -9999;
          const bandTopY = ai > 0 ? (prevAnchorY + anchor.y) / 2 : anchor.y + 22;
          const bandBottomY = ai + 1 < anchors.length ? (anchor.y + nextAnchorY) / 2 : anchor.y - 32;

          const bandRows = rawDataRows.filter(r => r.y <= bandTopY && r.y >= bandBottomY);
          const descParts: string[] = [];
          const refParts: string[] = [];
          const critParts: string[] = [];
          const verifParts: string[] = [];
          const tpiCandidates: Array<{ x: number; code: string }> = [];

          for (const br of bandRows) {
            const leftClause = br.items.find(it => it.x < descX - 4 && /^\d{1,2}$/.test(it.str));
            if (leftClause) continue; // skip section header row
            for (const it of br.items) {
              const s = it.str.replace(/\s+/g, ' ').trim();
              if (!s) continue;
              if (it.x >= descX - 5 && it.x < extX - 15) {
                descParts.push(s);
              } else if (it.x >= refX - 10 && it.x < critX - 5) {
                refParts.push(s);
              } else if (it.x >= critX - 5 && it.x < verifX - 15) {
                critParts.push(s);
              } else if (it.x >= verifX - 15 && it.x < tpiZoneStart - 15) {
                verifParts.push(s);
              } else if (it.x >= tpiZoneStart - 15) {
                const tokM = s.match(/^(H|RW|WR|W10%|W|R|M|A)$/i);
                if (tokM) tpiCandidates.push({ x: it.x, code: tokM[1].toUpperCase() === 'WR' ? 'RW' : tokM[1].toUpperCase() });
              }
            }
          }

          let desc = descParts.join(' ').replace(/\s+/g, ' ').trim();
          desc = desc.replace(/\(c\)/gi, '(c)').trim();
          if (!desc || desc.length < 3 || isCommentNoise(desc) || this.isGarbageActivityText(desc, anchor.clauseNumber)) continue;

          let chosenTpi = 'W';
          if (tpiaColX > 0) {
            const tpiaHit = tpiCandidates.find(c => Math.abs(c.x - tpiaColX) <= 30);
            if (tpiaHit) chosenTpi = tpiaHit.code;
            else if (tpiCandidates.length > 0) chosenTpi = tpiCandidates[tpiCandidates.length - 1].code;
          } else if (tpiCandidates.length > 0) {
            chosenTpi = tpiCandidates[tpiCandidates.length - 1].code;
          }

          const refDoc = refParts.join(' ').replace(/\s+/g, ' ').trim();
          const critText = critParts.join(' ').replace(/\s+/g, ' ').trim();
          const verifText = verifParts.join(' ').replace(/\s+/g, ' ').trim();
          const std = standardCriteriaMap[anchor.clauseNumber];
          const fullCriteria = [critText || refDoc || std?.ref, verifText ? `Verifying record: ${verifText}` : (std?.record ? `Verifying record: ${std.record}` : '')]
            .filter(Boolean)
            .join('. ') || `Conform to approved ITP & project specifications (Clause ${anchor.clauseNumber})`;

          if (!clauses.some(c => c.clauseNumber === anchor.clauseNumber)) {
            clauses.push({
              clauseNumber: anchor.clauseNumber,
              activityDescription: desc,
              activityName: desc,
              referenceDocument: refDoc || std?.ref || '',
              verifyingRecord: verifText || std?.record || '',
              acceptanceCriteria: fullCriteria,
              interventionTPIA: chosenTpi,
            });
          }
        }
      }
    }

    // Fallback when coordinate layout did not yield clauses: Pass 1 & Pass 2 text regexes
    if (clauses.length === 0) {
      // Pass 1: Standard inline "5.2.2 - Activity Description" or "19.5 Visual & Dimensional..."
      const clauseRegex = /(?:^|\n)\s*(\d{1,2}(?:[\.,]\d{1,2}){1,3}(?:\s*\([a-zA-Z0-9]+\))?|\d{1,2}\s*\([a-zA-Z0-9]+\))\s*[-–:]?\s*([A-Za-z][^\n\r]{4,160})/gi;
      let match;
      while ((match = clauseRegex.exec(itpNormalizedText)) !== null) {
        pushItpClause(match[1], match[2], 'W');
      }

      // Pass 2: Tabular ITP rows where clause appears with percentage / intervention marker (e.g. "3.1 100% W" or "6.1(a) 100% H W R")
      const itpLines = itpNormalizedText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (let i = 0; i < itpLines.length; i++) {
        const m = itpLines[i].match(/^(\d{1,2}(?:\.\d{1,2}){1,3}(?:\s*\([a-z0-9]+\))?)\s+(?:\d{1,3}%\s*)?([HWRM])(?:\s+[HWRM\-\/NA]+)*$/i);
        if (m) {
          const cNum = m[1].replace(/\s+/g, '');
          if (clauses.some(c => c.clauseNumber === cNum)) continue;
          const descParts: string[] = [];
          for (let j = i + 1; j < Math.min(i + 6, itpLines.length); j++) {
            const nxt = itpLines[j];
            if (/^(\d{1,2}(?:\.\d{1,2}){1,3}|Page\s+\d+\s+of)/i.test(nxt)) break;
            if (/^(?:[HWRM]\s+){2,}/i.test(nxt)) break;
            if (nxt.length >= 4 && !/^\d{1,3}%$/.test(nxt)) {
              descParts.push(nxt);
              if (descParts.join(' ').length >= 80) break;
            }
          }
          if (descParts.length > 0) {
            pushItpClause(cNum, descParts.join(' ').slice(0, 150), m[2].toUpperCase());
          }
        }
      }
    }

    result.clauses = clauses;
    if (clauses.length > 0) {
      result.activities = this.normalizeActivityList(clauses.map(c => ({ ...c, isMandatoryInRFI: false })));
    }

    return result;
  }

  /**
   * Parse calibration certificate text
   */
  public parseCalibration(text: string): any {
    const result: any = { documentType: 'CALIBRATION_CERTIFICATE' };
    const certMatch = text.match(/(?:Certificate\s*No\.?|Cert\s*#?)\s*([A-Za-z0-9\-_/]+)/i);
    if (certMatch) result.certificateNumber = certMatch[1].trim();
    const instMatch = text.match(/(?:Instrument|Gauge|Device|Equipment)\s*(?:Name|Type|Description)?[.:\s]*([^\r\n]{3,60})/i);
    if (instMatch) result.instrumentName = instMatch[1].trim();
    const calDateMatch = text.match(/(?:Calibration\s*Date|Cal\s*Date)[.:\s]*([0-9\-\/\.]{8,12})/i);
    if (calDateMatch) result.calibrationDate = calDateMatch[1].trim();
    const expDateMatch = text.match(/(?:Due\s*Date|Expiry\s*Date|Valid\s*Upto)[.:\s]*([0-9\-\/\.]{8,12})/i);
    if (expDateMatch) result.expiryDate = expDateMatch[1].trim();
    return result;
  }

  /**
   * Parse customer offer list / letter to identify offered items and inspection activities
   */
  public parseOfferList(
    text: string,
    existingItems: any[] = [],
    existingActivities: any[] = [],
    tables: string[][][] = []
  ): any {
    const result: any = {
      documentType: 'OFFER_LIST',
      matchedItemIds: [] as string[],
      matchedItems: [] as any[],
      omittedItemIds: [] as string[],
      omittedItems: [] as any[],
      newItems: [] as any[],
      matchedActivityIds: [] as string[],
      matchedActivities: [] as any[],
      omittedActivityIds: [] as string[],
      omittedActivities: [] as any[],
      newActivities: [] as any[],
      offeredTags: [] as string[],
      offeredClauses: [] as string[],
      rfiHasNoDetails: false,
      allOfferItemsAsPrimary: false,
      summary: '',
    };

    const cleanText = String(text || '');
    const norm = (s: any) => String(s || '').toLowerCase().replace(/[\s\-_()]/g, '');

    // 1. Offer letter reference and metadata
    const refMatch =
      cleanText.match(/Supplier\s*Document\s*No\.?\s*[:.]?\s*([A-Za-z0-9\-_/]+)/i) ||
      cleanText.match(/(?:Offer\s*(?:Ref(?:erence)?|Letter\s*(?:No|Ref)|No\.?|Number)|Ref\.?\s*No\.?)\s*[:.]?\s*(?!LIST\b|LETTER\b|ANNEXURE\b)([A-Za-z0-9\-_/]+)/i);
    if (refMatch) result.offerReference = refMatch[1].trim();

    const dateMatch = cleanText.match(/(?:Offer\s*Date|P\.?O\.?\s*Date|Date)\s*[:.]\s*(\d{1,2}(?:st|nd|rd|th)?[\s\-\/\.]+[A-Za-z0-9]+[\s\-\/\.]+\d{2,4})/i);
    if (dateMatch) result.offerDate = dateMatch[1].trim();

    const custMatch = cleanText.match(/Customer(?:\s*Name)?\s*(?!PO\b|Purchase)[.:]\s*([^\r\n,]+)/i);
    if (custMatch) result.customerName = custMatch[1].trim();

    const poMatch =
      cleanText.match(/Customer\s*(?:Purchase\s*Order|PO)\s*(?:No\.?)?\s*[:.]?\s*([A-Za-z0-9\-\/]+)/i);
    if (poMatch) result.poNumber = poMatch[1].trim();

    const projMatch = cleanText.match(/^Project\s*[:.]\s*([^\r\n]+)/im);
    if (projMatch) result.projectName = projMatch[1].trim();

    const companyMatch = cleanText.match(/(STEELSTRONG\s*VALVES[^\r\n,]*)/i) ||
                         cleanText.match(/^(?:Company|Vendor)?\s*([A-Za-z0-9\s().]+?PVT\.?\s*LTD\.?)/im);
    if (companyMatch) result.supplierName = companyMatch[1].trim();

    const soMatch = cleanText.match(/Sales\s*Order\s*Number[.:,\s]*\s*([A-Za-z0-9\-]+)/i);
    if (soMatch) result.salesOrderNumber = soMatch[1].trim();

    // 2. Parse multi-page / multi-table rows from structured PDF tables and/or raw text lines
    const extractOfferRows = (rowStream: string[][]) => {
      const standardItems: any[] = [];
      const annexureItems: any[] = [];
      const seenAnnexTags = new Set<string>();
      let hasReferAnnexureNote = false;

      let tableMode: 'NONE' | 'STANDARD' | 'ANNEXURE' = 'NONE';
      let currentGroup = '';
      let colSl = -1, colSo = -1, colItem = -1, colDrawing = -1, colDesc = -1, colQty = -1, colMat = -1;

      const colVal = (parts: string[], idx: number, fallback = '') =>
        idx >= 0 && idx < parts.length && parts[idx] !== undefined && parts[idx] !== null
          ? String(parts[idx]).replace(/\s+/g, ' ').trim()
          : fallback;

      const makeItemFromSpecs = (
        slStr: string,
        soNo: string,
        tagRaw: string,
        serialRaw: string,
        fullItemName: string,
        mat: string,
        qty: number,
        groupName = ''
      ) => {
        const sizeMatch = fullItemName.match(/\b(\d+(?:\/\d+)?["']|\d+(?:\.\d+)?["']|\d+\s*NB)\b/i);
        const sizeInch = sizeMatch ? sizeMatch[1].replace(/\s+/g, '') : '';
        const ratingMatch = fullItemName.match(/\b(#\d+\s*CL|\d{3,4}#|\bCL\s*\d+|ASME\s*#?\d+)\b/i);
        const ratingText = ratingMatch?.[1] || '';
        const rating = ratingText
          ? (ratingText.endsWith('#') ? `ASME #${ratingText.replace('#', '')} RF` : ratingText)
          : '';
        const seriesMatch = fullItemName.match(/\b(FBV(?:\/[A-Za-z0-9\-]+)?|TBV(?:\/[A-Za-z0-9\-]+)?|DBB(?:\/[A-Za-z0-9\-]+)?)\b/i);
        const valveSeries = seriesMatch ? seriesMatch[1] : groupName;

        return {
          poItemNo: `'${slStr}`,
          jobNo: soNo || groupName,
          areaLocation: groupName,
          tagNumber: tagRaw || `PART-${slStr}`,
          serialNumber: serialRaw,
          itemName: fullItemName,
          sizeInch,
          rating,
          valveSeries,
          bodyMaterial: mat,
          orderedQty: qty,
          presentedQty: qty,
          acceptedThisVisit: qty,
          acceptedToDate: qty,
        };
      };

      for (const rawRow of rowStream) {
        const parts = rawRow.map(c => String(c || '').replace(/\s+/g, ' ').trim());
        const nonEmpty = parts.filter(Boolean);
        if (nonEmpty.length === 0) continue;

        const rowJoined = nonEmpty.join(' ');
        const rowLower = rowJoined.toLowerCase();

        // Skip PDF page markers and header/footer chrome
        if (/^--\s*\d+\s*of\s*\d+\s*--$/i.test(rowJoined) || /^page\s+\d+\s+of\s+\d+$/i.test(rowJoined)) {
          continue;
        }
        if (/^annexure\s+project\b/i.test(rowJoined) || /^inspection\s+offer\s+list$/i.test(rowJoined)) {
          continue;
        }

        const lower = parts.map(p => p.toLowerCase());

        // Check for Annexure / SAP BOM table header (e.g., "Steam Spool - 1 | SAP Code | Material Grade | Qty")
        const isAnnexHeader =
          lower.some(p => p.includes('sap code') || p.includes('material code') || p.includes('part code') || p.includes('stock code')) ||
          (lower.some(p => p.includes('material grade')) && lower.some(p => p === 'qty' || p.includes('quantity')));

        if (isAnnexHeader) {
          tableMode = 'ANNEXURE';
          colDrawing = lower.findIndex(p => p.includes('sap code') || p.includes('material code') || p.includes('part code') || p.includes('stock code') || p === 'code');
          colMat = lower.findIndex(p => p.includes('material grade') || p === 'material' || p.includes('moc') || p.includes('grade'));
          colQty = lower.findIndex(p => p.includes('offer qty') || p.includes('offered qty') || p === 'qty' || p.includes('quantity'));
          colDesc = lower.findIndex(p => p.includes('description') || p.includes('desc') || p.includes('spool') || p.includes('component') || p.includes('item'));
          if (colDesc === -1) colDesc = 0;
          const firstCell = parts[0] || '';
          if (firstCell && !/^(description|item|sl|sr|no\.?)/i.test(firstCell)) {
            currentGroup = firstCell;
          }
          continue;
        }

        // Check for Standard Offer List table header (do NOT break; allow later Annexure pages!)
        const isStandardHeader =
          lower.some(p => p.includes('sl no') || p.includes('sr no') || p.includes('item description') || p.includes('offer qty') || (p.includes('so no') && p.includes('item'))) ||
          (lower.some(p => p.includes('description')) && lower.some(p => p === 'qty' || p.includes('quantity')));

        if (isStandardHeader) {
          tableMode = 'STANDARD';
          colSl = lower.findIndex(p => p.includes('sl no') || p.includes('sr no') || p === 'sl' || p.includes('item no') || p === 'pos');
          colSo = lower.findIndex(p => p.includes('so no') || p.includes('sales order') || p.includes('so #'));
          colItem = lower.findIndex(p => p === 'item' || p.includes('item type') || p.includes('part name'));
          colDesc = lower.findIndex(p => p.includes('item description') || p.includes('description') || p.includes('desc'));
          colDrawing = lower.findIndex(p => !p.includes('description') && (p.includes('drawing') || p.includes('drg') || p.includes('part no') || p === 'ref. no.' || p === 'ref no' || p.includes('sap')));
          colQty = lower.findIndex(p => p.includes('offer qty') || p.includes('offered qty') || p === 'qty' || p.includes('quantity'));
          colMat = lower.findIndex(p => p.includes('material') || p.includes('moc') || p.includes('grade'));
          continue;
        }

        if (tableMode === 'ANNEXURE') {
          if (lower.some(p => p === 'total' || p.startsWith('total ') || p.includes('comments') || p.includes('inspection notes'))) {
            continue;
          }

          // Group / spool subheader row (single cell without SAP code + trailing qty)
          if (nonEmpty.length === 1 && !/\s+[A-Z]{1,4}\d{4,10}\s+.*\d+\s*$/.test(nonEmpty[0])) {
            if (/spool|section|group|skid|module|assembly/i.test(nonEmpty[0]) || nonEmpty[0].length <= 40) {
              currentGroup = nonEmpty[0];
            }
            continue;
          }

          let desc = '';
          let sapCode = '';
          let mat = '';
          let qtyStr = '';

          if (parts.length === 1) {
            // Single-space-joined PDF text line: "<Desc> <SAPCode> [Material Grade] <Qty>"
            const mFull = parts[0].match(/^(.+?)\s+([A-Z]{1,4}\d{4,10}(?:-[A-Za-z0-9]+)?)\s+(.*?)\s+(\d+)\s*$/);
            const mNoMat = !mFull ? parts[0].match(/^(.+?)\s+([A-Z]{1,4}\d{4,10}(?:-[A-Za-z0-9]+)?)\s+(\d+)\s*$/) : null;
            if (mFull) {
              desc = mFull[1].trim();
              sapCode = mFull[2].trim();
              mat = mFull[3].trim();
              qtyStr = mFull[4].trim();
            } else if (mNoMat) {
              desc = mNoMat[1].trim();
              sapCode = mNoMat[2].trim();
              qtyStr = mNoMat[3].trim();
            }
          } else {
            desc = colVal(parts, colDesc);
            sapCode = colVal(parts, colDrawing);
            mat = colVal(parts, colMat);
            qtyStr = colVal(parts, colQty, '');

            // Handle plain-text PDF row where empty Material Grade collapsed: [Desc, SAPCode, Qty]
            if (
              nonEmpty.length === 3 &&
              colQty >= 3 &&
              parts.length === 3 &&
              /^\d+$/.test(parts[2]) &&
              !/^\d+$/.test(parts[1])
            ) {
              desc = parts[0];
              sapCode = parts[1];
              mat = '';
              qtyStr = parts[2];
            }

            // Fallback positional mapping on continuation pages (e.g., Page 3 without repeated header)
            if (!sapCode && parts.length >= 3) {
              const sapIdx = parts.findIndex((p, idx) => idx > 0 && /^[A-Z]{1,4}\d{4,10}$/i.test(p));
              if (sapIdx !== -1) {
                desc = parts.slice(0, sapIdx).join(' ').trim();
                sapCode = parts[sapIdx];
                const last = parts[parts.length - 1];
                if (parts.length - 1 > sapIdx && /^\d+$/.test(last)) {
                  qtyStr = last;
                  mat = parts.slice(sapIdx + 1, parts.length - 1).join(' ').trim();
                } else {
                  mat = parts.slice(sapIdx + 1).join(' ').trim();
                }
              }
            }
          }

          if (!desc || (!sapCode && !/^\d+$/.test(qtyStr))) continue;

          const slStr = `${annexureItems.length + 1}`;
          const qty = parseInt(qtyStr.replace(/[^0-9]/g, ''), 10) || 1;
          const baseTag = sapCode || `PART-${slStr}`;
          let uniqueTag = baseTag;
          if (seenAnnexTags.has(uniqueTag.toLowerCase())) {
            uniqueTag = currentGroup ? `${baseTag} (${currentGroup})` : `${baseTag}-${slStr}`;
          }
          seenAnnexTags.add(uniqueTag.toLowerCase());

          annexureItems.push(
            makeItemFromSpecs(slStr, currentGroup, uniqueTag, sapCode, desc, mat, qty, currentGroup)
          );
          continue;
        }

        if (tableMode === 'STANDARD') {
          if (parts.length < 3) continue;
          if (lower.some(p => p === 'total' || p.includes('comments') || p.includes('inspection notes'))) {
            continue;
          }

          if (rowLower.includes('refer annex')) {
            hasReferAnnexureNote = true;
          }

          const slStr = colVal(parts, colSl, `${standardItems.length + 1}`) || `${standardItems.length + 1}`;
          if (!/^\d+$/.test(slStr)) continue;

          const soNo = colVal(parts, colSo);
          const itemType = colVal(parts, colItem);
          const drawingRef = colVal(parts, colDrawing);
          const desc = colVal(parts, colDesc);
          const qtyStr = colVal(parts, colQty, '1') || '1';
          const qty = parseInt(qtyStr.replace(/[^0-9]/g, ''), 10) || 1;
          const mat = colVal(parts, colMat);

          const cleanDrawingRef = /^(na|n\/a|-)$/i.test(drawingRef) ? '' : drawingRef;
          const fullItemName = desc ? (itemType && !desc.toLowerCase().includes(itemType.toLowerCase()) ? `${itemType} - ${desc}` : desc) : (itemType || 'Component');

          standardItems.push(
            makeItemFromSpecs(
              slStr,
              soNo,
              cleanDrawingRef || fullItemName || `PART-${slStr}`,
              cleanDrawingRef,
              fullItemName,
              /refer\s+annex/i.test(mat) ? '' : mat,
              qty
            )
          );
        }
      }

      return { standardItems, annexureItems, hasReferAnnexureNote };
    };

    const textRows = cleanText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean)
      .map(line => {
        const csvParts = this.parseCsvLine(line);
        if (csvParts.length === 1 && /\s{2,}/.test(line)) {
          return line.split(/\s{2,}/).map(s => s.trim());
        }
        return csvParts;
      });

    const tableRows: string[][] = Array.isArray(tables) && tables.length > 0
      ? tables.flatMap(tbl => (Array.isArray(tbl) ? tbl : []))
      : [];

    const fromTables = tableRows.length > 0 ? extractOfferRows(tableRows) : { standardItems: [], annexureItems: [], hasReferAnnexureNote: false };
    const fromText = extractOfferRows(textRows);

    const bestAnnexure = fromTables.annexureItems.length >= fromText.annexureItems.length
      ? fromTables.annexureItems
      : fromText.annexureItems;
    const bestStandard = fromTables.standardItems.length >= fromText.standardItems.length
      ? fromTables.standardItems
      : fromText.standardItems;

    let parsedOfferItems: any[] = bestAnnexure.length > 0
      ? bestAnnexure
      : bestStandard;

    // Fallback: if a Hydraulic Test Report or Test Dossier was uploaded as Offer List (or has no Offer table rows),
    // synthesize offered spool/component items directly from the Hydraulic Test Reports.
    if (parsedOfferItems.length === 0 && /HYDRAULIC\s*TEST\s*REPORT|RADIOGRAPHIC\s*EXAMINATION\s*REPORT/i.test(cleanText)) {
      const ev = this.parseTestEvidenceText(cleanText);
      if (ev.customerName && !result.customerName) result.customerName = ev.customerName;
      if (ev.projectNumber && !result.projectName) result.projectName = ev.projectNumber;
      const seenOfferTags = new Set<string>();
      (ev.testReports || []).forEach((tr: any, idx: number) => {
        const desc = String(tr?.itemDescription || '').trim();
        if (!desc) return;
        const slStr = String(idx + 1);
        const drg = String(tr?.drawingNo || ev.drawingNumber || '').trim();
        const tag = String(tr?.tagNumber || tr?.reportNumber || `PART-${slStr}`).trim();
        const uniqueTag = seenOfferTags.has(tag.toLowerCase()) ? `${tag} - ${desc.replace(/^Steam Piping\s*-\s*/i, '')}` : tag;
        seenOfferTags.add(uniqueTag.toLowerCase());
        parsedOfferItems.push({
          poItemNo: `'${slStr}`,
          jobNo: String(tr?.projectNo || ev.projectNumber || '').trim(),
          areaLocation: drg,
          tagNumber: uniqueTag,
          serialNumber: String(tr?.reportNumber ? `Report ${tr.reportNumber}` : '').trim(),
          itemName: drg ? `${desc} (${drg})` : desc,
          sizeInch: '',
          rating: tr?.testPressure ? `${tr.testPressure} ${tr.pressureUnit || 'BAR G'}`.trim() : '',
          valveSeries: desc,
          bodyMaterial: String(tr?.materialGrade || '').trim(),
          orderedQty: 1,
          presentedQty: 1,
          acceptedThisVisit: 1,
          acceptedToDate: 1,
        });
      });
      if (parsedOfferItems.length > 0) {
        result.allOfferItemsAsPrimary = true;
      }
    }

    return this.matchOfferListData(result, parsedOfferItems, cleanText, existingItems, existingActivities);
  }

  /**
   * Normalize AI-extracted Offer List (e.g. from scanned PDFs) through the same matching pipeline.
   */
  public parseOfferListFromAi(aiOffer: any, existingItems: any[] = [], existingActivities: any[] = []): any {
    const result: any = {
      documentType: 'OFFER_LIST',
      offerReference: aiOffer?.offerReference || '',
      customerName: aiOffer?.customerName || '',
      poNumber: aiOffer?.poNumber || '',
      projectName: aiOffer?.projectName || '',
      supplierName: aiOffer?.supplierName || '',
      matchedItemIds: [] as string[],
      matchedItems: [] as any[],
      omittedItemIds: [] as string[],
      omittedItems: [] as any[],
      newItems: [] as any[],
      matchedActivityIds: [] as string[],
      matchedActivities: [] as any[],
      omittedActivityIds: [] as string[],
      omittedActivities: [] as any[],
      newActivities: [] as any[],
      offeredTags: [] as string[],
      offeredClauses: [] as string[],
      rfiHasNoDetails: false,
      allOfferItemsAsPrimary: false,
      summary: '',
    };

    const seenTags = new Set<string>();
    const rawItems = Array.isArray(aiOffer?.items) ? aiOffer.items : [];
    const parsedOfferItems: any[] = [];
    rawItems.forEach((raw: any, idx: number) => {
      const slStr = String(raw?.poItemNo || idx + 1).replace(/^['"`]/, '').trim() || `${idx + 1}`;
      const baseTag = String(raw?.tagNumber || raw?.tagNo || raw?.serialNumber || raw?.itemName || `PART-${slStr}`).trim();
      if (!baseTag) return;
      const groupName = String(raw?.areaLocation || '').trim();
      let uniqueTag = baseTag;
      if (seenTags.has(uniqueTag.toLowerCase())) {
        uniqueTag = groupName ? `${baseTag} (${groupName})` : `${baseTag}-${slStr}`;
      }
      seenTags.add(uniqueTag.toLowerCase());

      const qty = Math.max(1, parseInt(String(raw?.quantity ?? raw?.presentedQty ?? 1).replace(/[^0-9]/g, ''), 10) || 1);
      parsedOfferItems.push({
        poItemNo: `'${slStr}`,
        jobNo: String(raw?.jobNo || groupName || aiOffer?.projectNumber || '').trim(),
        areaLocation: groupName,
        tagNumber: uniqueTag,
        serialNumber: String(raw?.serialNumber || raw?.tagNumber || baseTag).trim(),
        itemName: String(raw?.itemName || raw?.description || baseTag).trim(),
        sizeInch: String(raw?.sizeInch || '').trim(),
        rating: String(raw?.rating || '').trim(),
        valveSeries: groupName,
        bodyMaterial: String(raw?.bodyMaterial || '').trim(),
        orderedQty: qty,
        presentedQty: qty,
        acceptedThisVisit: qty,
        acceptedToDate: qty,
      });
    });

    const clauseText = Array.isArray(aiOffer?.clauses) ? aiOffer.clauses.join(' ') : '';
    const syntheticText = [
      aiOffer?.offerReference,
      aiOffer?.customerName,
      aiOffer?.poNumber,
      aiOffer?.projectName,
      clauseText,
      parsedOfferItems.map(i => `${i.tagNumber} ${i.itemName} ${i.bodyMaterial}`).join('\n'),
    ].filter(Boolean).join('\n');

    return this.matchOfferListData(result, parsedOfferItems, syntheticText, existingItems, existingActivities);
  }

  private matchOfferListData(
    result: any,
    parsedOfferItems: any[],
    cleanText: string,
    existingItems: any[] = [],
    existingActivities: any[] = []
  ): any {
    const norm = (s: any) => String(s || '').toLowerCase().replace(/[\s\-_()]/g, '');

    // 3. Determine if RFI has NO material details
    const isGenericPlaceholder = (item: any) => {
      if (!item) return true;
      if (item.isPlaceholder) return true;
      const tag = (item.tagNumber || '').toLowerCase().trim();
      const name = (item.itemName || '').toLowerCase().trim();
      return (
        !tag ||
        tag === '-' ||
        tag === 'na' ||
        tag.includes('for all') ||
        tag.includes('ball & seat') ||
        tag.includes('annexure') ||
        tag.includes('annexture') ||
        tag.includes('offer list') ||
        name.includes('for all') ||
        name.includes('annexure') ||
        name.includes('annexture') ||
        name.includes('offer list')
      );
    };

    const rfiHasNoDetails = !existingItems || existingItems.length === 0 || existingItems.every(isGenericPlaceholder);
    result.rfiHasNoDetails = rfiHasNoDetails;

    // 4. CLAUSE: If no material details available in RFI, pick up from Offer List!
    if (rfiHasNoDetails && parsedOfferItems.length > 0) {
      result.allOfferItemsAsPrimary = true;
      result.newItems = parsedOfferItems;
      result.matchedItems = [];
      result.matchedItemIds = [];
      const totalQty = parsedOfferItems.reduce((acc, it) => acc + (it.presentedQty || 0), 0);
      result.summary = `No detailed materials available in RFI. Found ${parsedOfferItems.length} items with complete specifications in Offer List (Total Qty: ${totalQty}). Populating inspection materials from Offer List.`;
    } else {
      // RFI has real materials: match existing items against offer list
      const matchedItemIds = new Set<string>();

      for (const item of existingItems) {
        let isOffered = false;

        if (item.tagNumber) {
          const itemTagNorm = norm(item.tagNumber);
          if (parsedOfferItems.some(poi => norm(poi.tagNumber) === itemTagNorm)) {
            isOffered = true;
          } else if (cleanText.toLowerCase().includes(item.tagNumber.toLowerCase())) {
            isOffered = true;
          }
        }

        if (!isOffered && item.serialNumber && item.serialNumber.length >= 4) {
          if (cleanText.toLowerCase().includes(item.serialNumber.toLowerCase())) {
            isOffered = true;
          }
        }

        if (!isOffered && item.poItemNo) {
          const cleanPo = String(item.poItemNo || '').replace(/['"`]/g, '').trim();
          if (cleanPo && parsedOfferItems.some(poi => String(poi.poItemNo || '').replace(/['"`]/g, '').trim() === cleanPo)) {
            isOffered = true;
          }
        }

        if (isOffered) {
          matchedItemIds.add(item.id);
          result.matchedItems.push(item);
          if (item.tagNumber && !result.offeredTags.includes(item.tagNumber)) {
            result.offeredTags.push(item.tagNumber);
          }
        } else {
          result.omittedItems.push(item);
        }
      }

      result.matchedItemIds = Array.from(matchedItemIds);
      result.omittedItemIds = result.omittedItems.map((i: any) => i.id);

      for (const poi of parsedOfferItems) {
        if (!existingItems.some((ei: any) => norm(ei.tagNumber) === norm(poi.tagNumber))) {
          result.newItems.push(poi);
        }
      }
    }

    // 5. Match Activities from Offer comments / inspection notes
    const matchedActIds = new Set<string>();

    for (const act of existingActivities || []) {
      let isOffered = false;
      const actNameLower = String(act?.activityName || '').toLowerCase();
      const clauseNorm = String(act?.clauseNumber || '').toLowerCase().replace(',', '.');

      if (actNameLower.includes('visual') || actNameLower.includes('dimension') || clauseNorm === '19.5' || clauseNorm === '19.9') {
        if (cleanText.toLowerCase().includes('visual') || cleanText.toLowerCase().includes('dimension')) {
          isOffered = true;
        }
      }

      if (actNameLower.includes('pmi') || actNameLower.includes('positive material') || clauseNorm === '19.6' || clauseNorm === '19.61') {
        if (cleanText.toLowerCase().includes('pmi') || cleanText.toLowerCase().includes('positive material')) {
          isOffered = true;
        }
      }

      if (!isOffered && clauseNorm) {
        if (cleanText.includes(clauseNorm)) {
          isOffered = true;
        }
      }

      if (isOffered) {
        matchedActIds.add(act.id);
        result.matchedActivities.push(act);
        if (act.clauseNumber && !result.offeredClauses.includes(act.clauseNumber)) {
          result.offeredClauses.push(act.clauseNumber);
        }
      } else {
        result.omittedActivities.push(act);
      }
    }

    result.matchedActivityIds = Array.from(matchedActIds);
    result.omittedActivityIds = result.omittedActivities.map((a: any) => a.id);

    if (!result.summary) {
      result.summary = `Auto-selected ${result.matchedItemIds.length} item(s) and ${result.matchedActivityIds.length} activity/activities from offer letter.`;
    }

    return result;
  }

  /**
   * Deterministic parser for text-based Hydrostatic, NDE (LPI/RT/PMI), and Calibration Test Reports.
   * Used when GEMINI_API_KEY is absent or as a structured baseline alongside AI extraction.
   */
  public parseTestEvidenceText(rawText: string): any {
    const text = String(rawText || '').replace(/\r/g, '');

    // Split multi-page Hydraulic / NDE reports cleanly: prefer "CS & QA Format No:" page header when repeated, else report title
    const reportBlocks: string[] = (() => {
      const formatHeaderRe = /CS\s*&\s*QA\s*Format\s*No:/gi;
      const fmtMatches: number[] = [];
      let m: RegExpExecArray | null;
      while ((m = formatHeaderRe.exec(text)) !== null) {
        fmtMatches.push(m.index);
      }
      const indices: number[] = fmtMatches.length >= 2 ? fmtMatches : [];
      if (indices.length === 0) {
        const splitRe = /HYDRAULIC\s*TEST\s*REPORT|RADIOGRAPHIC\s*EXAMINATION\s*REPORT/gi;
        while ((m = splitRe.exec(text)) !== null) {
          if (indices.length === 0 || m.index - indices[indices.length - 1] > 350) {
            indices.push(m.index);
          }
        }
      }
      if (indices.length <= 1) return [text];
      const blocks: string[] = [];
      for (let i = 0; i < indices.length; i++) {
        const end = i + 1 < indices.length ? indices[i + 1] : text.length;
        const slice = text.slice(indices[i], end).trim();
        if (slice.length > 40) blocks.push(slice);
      }
      return blocks.length > 0 ? blocks : [text];
    })();

    const projectMatch = text.match(/(?:TTL\s*Contract\s*Number|Project\s*(?:No\.?|Number)?|Proj\.?)[ \t]*[:\-]?[ \t]*([A-Z]{1,4}-?\d{3,6})/i) ||
      text.match(/\b(C-\d{4})\b/);
    const clauseMatch = text.match(/(?:ITP|QAP)[ \t]*(?:Clause|Sl\.?[ \t]*No\.?)?[ \t]*[:\-]?[ \t]*(\d+(?:\.\d+)+)/i) ||
      text.match(/QAP[ \t]*[:\-]?[ \t]*([A-Z0-9\/\-]{6,})/i);
    const drawingMatch = text.match(/(?:Drawing|Drg|Dwg)\.?(?:[ \t]*Number|[ \t]*No\.?)?[ \t]*[:\-][ \t]*([A-Z0-9][A-Z0-9\-\/]+(?:[ \t]+R\d+|[ \t]*Rev\.?[ \t]*[A-Z0-9]+)?)/i);
    const stdMatchGlobal = text.match(/(?:Testing[ \t]*(?:Standard|Procedure)|Procedure[ \t]*No\.?|Ref\.?[ \t]*Code\/Std\.?)[ \t]*[:\-][ \t]*([A-Z0-9\/\-\.][A-Za-z0-9\/\-\. ]{2,40}?(?:R\d+|Rev\.?[ \t]*\d+|Art\.?[ \t]*\d+)?)(?:\r|\n|$)/i);
    const extractTag = (src: string): string => {
      const mTurbine = src.match(/Turbine[ \t]*Tag[ \t]*[:\-][ \t]*([^\r\n]{4,60})/i);
      if (mTurbine) return mTurbine[1].trim();
      const mEquip = src.match(/(?:Equipment[ \t]*Tag|Tag[ \t]*No\.?)[ \t]*[:\-][ \t]*([^\r\n]{4,60})/i);
      if (mEquip && !/^&[ \t]*ITP|^No\.?$/i.test(mEquip[1].trim())) return mEquip[1].trim();
      return '';
    };
    const globalTag = extractTag(text);

    const extractGaugeAndDue = (block: string): { gauges: string[]; dueDate: string } => {
      const gauges: string[] = [];
      const bLines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const inlineG = block.match(/(?:Pressure[ \t]*Gauge[ \t]*(?:Number|No\.?|ID|Serial(?:[ \t]*No\.?)?)?|Gauge[ \t]*(?:Number|No\.?|ID))[ \t]*[:\-][ \t]*([^\r\n]+)/i);
      if (inlineG && inlineG[1].trim() && !/^(calibration|due|date|testing|standard|13\)|q\.a)/i.test(inlineG[1].trim())) {
        inlineG[1].split(',').map(s => s.trim()).filter(s => s && /\d/.test(s)).forEach(s => {
          if (!gauges.includes(s)) gauges.push(s);
        });
      }
      if (gauges.length === 0) {
        const lblIdx = bLines.findIndex(l => /Pressure[ \t]*Gauge[ \t]*Number/i.test(l));
        if (lblIdx !== -1) {
          for (let k = lblIdx + 1; k < Math.min(bLines.length, lblIdx + 8); k++) {
            const cand = bLines[k];
            if (/^\d{2}-\d{2}-\d{4}$/.test(cand) || /^SBC\/|^ASME|^Hydraulic/i.test(cand)) continue;
            const toks = cand.split(/[,;\s]+/).map(s => s.trim()).filter(s => /^(?:KPG[A-Z0-9]{4,}|[A-Z]-\d{3,6}-\d{3,6}|\d+-\d{3,6}-\d{3,6})$/i.test(s));
            toks.forEach(s => { if (!gauges.includes(s)) gauges.push(s); });
          }
        }
      }

      let dueDate = '';
      const inlineDue = block.match(/(?:Pr\.?[ \t]*Gauge[ \t]*Cal(?:ibration)?[ \t]*Due[ \t]*Date|Cal(?:ibration)?[ \t]*Due(?:[ \t]*Date)?|Valid[ \t]*Upto)[ \t]*[:\-][ \t]*(\d{2,4}[-\/.]\d{1,2}[-\/.]\d{2,4})/i);
      if (inlineDue) {
        dueDate = inlineDue[1].trim();
      } else {
        const dIdx = bLines.findIndex(l => /Calibration[ \t]*Due[ \t]*Date/i.test(l));
        if (dIdx !== -1) {
          for (let k = dIdx + 1; k < Math.min(bLines.length, dIdx + 6); k++) {
            const dm = bLines[k].match(/^(\d{2}-\d{2}-\d{4})$/);
            if (dm) { dueDate = dm[1]; break; }
          }
        }
      }
      return { gauges, dueDate };
    };

    const extractReportNo = (block: string, idx: number): string => {
      const m1 = block.match(/(?:Test|Inspection|Hydro(?:static)?|NDE)?[ \t]*Report[ \t]*(?:No\.?|Number|#)[ \t]*[:\-][ \t]*([A-Z0-9][A-Z0-9\/\-\.]{1,32})/i);
      if (m1 && !/^(customer|date|ttl|na|qad)$/i.test(m1[1].trim()) && /\d/.test(m1[1])) {
        return m1[1].trim();
      }
      const bLines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const rIdx = bLines.findIndex(l => /^Report[ \t]*(?:No\.?|Number)[ \t]*:/i.test(l));
      if (rIdx !== -1) {
        for (let k = rIdx + 1; k < Math.min(bLines.length, rIdx + 15); k++) {
          const dtNum = bLines[k].match(/\d{2}-\d{2}-\d{4}[\s\t]+(\d{3,6})\b/);
          if (dtNum) return dtNum[1];
          if (/^\d{3,6}$/.test(bLines[k])) return bLines[k];
        }
      }
      return `Report-${idx + 1}`;
    };

    const testReports: any[] = [];
    const instrumentMap = new Map<string, { instrumentName: string; serialNumber: string; certificateNo: string; calibratedDate: string; expiryDate: string }>();

    reportBlocks.forEach((block, idx) => {
      const bLines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const blockType = /hydraulic|hydro\b/i.test(block) ? 'Hydrostatic Test'
        : /radiograph|\brt\b/i.test(block) ? 'RT'
        : /lpi|liquid[ \t]*penetrant|dpt/i.test(block) ? 'LPI'
        : /\bpmi\b|positive[ \t]*material/i.test(block) ? 'PMI'
        : 'Inspection Test';

      const reportNo = extractReportNo(block, idx);

      // Item description (same-line only first, then Spool/Job Description fallback)
      let itemDesc = '';
      const inlineDesc = block.match(/Item[ \t]*Description[ \t]*[:\-][ \t]*([^\r\n]+)/i);
      if (inlineDesc && inlineDesc[1].trim() && !/^(PO[ \t]*Number|Drawing|NA|Witnessed)$/i.test(inlineDesc[1].trim())) {
        itemDesc = inlineDesc[1].trim();
      }
      if (!itemDesc) {
        const spoolLine = bLines.find(l => /^(?:Steam|Oil|Condensate|Gland|Drain|Lube)?[ \t]*(?:Piping[ \t]*-[ \t]*)?(?:Steam|Oil)[ \t]*Spool[^\n]*/i.test(l));
        if (spoolLine) itemDesc = spoolLine;
      }
      if (!itemDesc) {
        const jobDesc = block.match(/Job[ \t]*Description[ \t]*[:\-][ \t]*([^\r\n]+)/i);
        if (jobDesc) itemDesc = jobDesc[1].trim();
      }

      // Pressure: same-line first, then look ahead after Test Pressure label
      let testPressure: number | null = null;
      let pressureUnit = '';
      const pSpec = block.match(/Test[ \t]*Pressure[ \t]*(?:Actual|Specified)[ \t]*[:\-][ \t]*(\d+(?:\.\d+)?)[ \t]*(BAR[ \t]*G|kg\/cm[²2]?|kgf\/cm[²2]?|bar|psi|MPa)/i);
      if (pSpec) {
        testPressure = parseFloat(pSpec[1]);
        pressureUnit = pSpec[2].trim();
      } else {
        const pAny = block.match(/(\d+(?:\.\d+)?)[ \t]*(BAR[ \t]*G|kg\/cm[²2]?|kgf\/cm[²2]?|bar|psi|MPa)\b/i);
        if (pAny) {
          testPressure = parseFloat(pAny[1]);
          pressureUnit = pAny[2].trim();
        }
      }

      // Holding time
      let holdingTimeMin: number | null = null;
      const holdInline = block.match(/Hold(?:ing)?[ \t]*Time[ \t]*(?:Actual|specified)?[ \t]*[:\-][ \t]*(\d+(?:\.\d+)?)[ \t]*(min(?:ute)?s?|hrs?|hours?)/i) ||
        block.match(/(\d+)[ \t]*Minutes\b/i);
      if (holdInline) {
        const val = parseFloat(holdInline[1]);
        holdingTimeMin = holdInline[2] && /hr|hour/i.test(holdInline[2]) ? Math.round(val * 60) : Math.round(val);
      }

      // Testing standard per block
      let blockStd = '';
      const stdInline = block.match(/(?:Testing[ \t]*Standard|Ref\.?[ \t]*Code\/Std\.?)[ \t]*[:\-][ \t]*([^\r\n]+)/i);
      if (stdInline && stdInline[1].trim() && !/^(13\)|q\.a|hydraulic)/i.test(stdInline[1].trim())) {
        blockStd = stdInline[1].trim();
      } else {
        const stdLine = bLines.find(l => /^(?:SBC\/SOP\/[A-Z0-9 ]+|ASME[ \t]+Sec[^\n]+)$/i.test(l));
        if (stdLine) blockStd = stdLine;
      }

      const bDrg = block.match(/Drawing[ \t]*Number[ \t]*[:\-][ \t]*([A-Z0-9\-\/]+(?:[ \t]+R\d+)?)/i)?.[1]?.trim() || drawingMatch?.[1]?.trim() || '';
      const bProj = block.match(/(?:TTL[ \t]*Contract[ \t]*Number|Project[ \t]*(?:No\.?|Number)?)[ \t]*[:\-]?[ \t]*([A-Z]{1,4}-?\d{3,6})/i)?.[1]?.trim() || projectMatch?.[1] || '';
      const bTag = extractTag(block) || globalTag;
      const bMat = block.match(/Material[ \t]*[:\-][ \t]*([^\r\n]{4,120})/i)?.[1]?.trim() || '';
      const bDate = block.match(/(?:Test[ \t]*Date|Exam\.?[ \t]*Date)[ \t]*[:\-][ \t]*(\d{2}[-\/]\d{2}[-\/]\d{4})/i)?.[1] ||
        block.match(/Report[ \t]*Number[ \t]*[:\-][ \t]*[A-Z0-9\/\-\.]+[ \t]+(\d{2}[-\/]\d{2}[-\/]\d{4})/i)?.[1] ||
        bLines.find(l => /\d{2}-\d{2}-\d{4}[\s\t]+\d{3,6}\b/.test(l))?.match(/(\d{2}-\d{2}-\d{4})/)?.[1] || '';

      const { gauges, dueDate } = extractGaugeAndDue(block);
      for (const sn of gauges) {
        if (!instrumentMap.has(sn.toLowerCase())) {
          instrumentMap.set(sn.toLowerCase(), {
            instrumentName: 'Pressure Gauge',
            serialNumber: sn,
            certificateNo: reportNo ? `Ref Report ${reportNo}` : '',
            calibratedDate: '',
            expiryDate: dueDate,
          });
        }
      }

      testReports.push({
        reportNumber: reportNo,
        testType: blockType,
        itemDescription: itemDesc,
        projectNo: bProj,
        tagNumber: bTag,
        drawingNo: bDrg,
        testMedium: block.match(/(?:Test\s*Medium|Medium|Fluid)\s*[:\-]\s*(Water|DM\s*Water|Air|Nitrogen|Oil|N2)/i)?.[1] || (/hydro/i.test(blockType) ? 'Water' : ''),
        testPressure,
        pressureUnit,
        holdingTimeMin,
        leakageObserved: /no\s*visible\s*leakage/i.test(block) ? 'No visible leakage and pressure drop observed' : '',
        status: 'ACCEPTABLE',
        testDate: bDate,
        testingStandard: blockStd || stdMatchGlobal?.[1]?.trim() || '',
        gaugeSerialNumber: gauges.join(', '),
        gaugeCalDueDate: dueDate,
        materialGrade: /REFER\s*TEST/i.test(bMat) ? '' : bMat,
        heatNumber: '',
        remarks: '',
      });
    });

    const instruments = Array.from(instrumentMap.values());
    const firstValidClause = text.match(/(\d+\.\d+\.\d+)/)?.[1] || clauseMatch?.[1] || '';
    const custMatch = text.match(/Customer\s*[:\-]\s*\r?\n?\s*([^\r\n]+(?:\r?\n\([^\r\n]+\)[^\r\n]*)?)/i);

    return {
      itpClause: /^\d+(?:\.\d+)+$/.test(firstValidClause) ? firstValidClause : '',
      projectNumber: projectMatch?.[1] || '',
      customerName: custMatch ? custMatch[1].replace(/\s+/g, ' ').trim() : '',
      turbineTag: globalTag,
      drawingNumber: drawingMatch?.[1]?.trim() || '',
      testingStandard: testReports[0]?.testingStandard || stdMatchGlobal?.[1]?.trim() || '',
      summaryNotes: `Extracted ${testReports.length} test record(s) from embedded document text.`,
      testReports,
      instruments,
    };
  }
}
