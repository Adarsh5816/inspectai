import fs from 'fs';
import path from 'path';
import * as XLSX from 'xlsx';
import prisma from '../db/prisma';
import { AIService } from './aiService';

export class DocumentService {
  /**
   * Extract raw text and metadata (page/sheet count) from various file formats:
   * .pdf, .docx, .doc, .xlsx, .xls, .csv
   */
  public async extractTextFromFile(filePath: string): Promise<{ rawText: string; pageCount: number; tables?: string[][][] }> {
    const absPath = path.resolve(filePath);
    const ext = path.extname(absPath).toLowerCase();

    if (ext === '.pdf') {
      const { PDFParse } = require('pdf-parse');
      const p = new PDFParse({ url: absPath });
      try {
        let pageCount = 1;
        try {
          const info = await p.getInfo();
          pageCount = info.total || 1;
        } catch { /* info optional */ }

        const textResult = await p.getText();
        let rawText = '';
        if (textResult.pages) {
          rawText = textResult.pages.map((pg: any) => pg.text || '').join('\n\n');
        } else if (typeof textResult === 'string') {
          rawText = textResult;
        } else {
          rawText = JSON.stringify(textResult);
        }

        let tables: string[][][] = [];
        try {
          const tableResult = await p.getTable();
          if (tableResult?.pages && Array.isArray(tableResult.pages)) {
            tables = tableResult.pages.flatMap((pg: any) => pg.tables || []);
          } else if (tableResult?.mergedTables && Array.isArray(tableResult.mergedTables)) {
            tables = tableResult.mergedTables;
          }
        } catch { /* table extraction optional */ }

        return { rawText, pageCount, tables };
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

    const absPath = path.resolve(filePath);

    try {
      const extractResult = await this.extractTextFromFile(absPath);
      rawText = extractResult.rawText;
      const pageCount = extractResult.pageCount;

      // Update page count
      if (pageCount > 0) {
        await prisma.document.update({ where: { id: documentId }, data: { pageCount } }).catch(() => {});
      }

      // Parse based on document type
      if (documentType === 'RFI') {
        extractedData = this.parseRFI(rawText);
        confidence = 0.92;
      } else if (documentType === 'ITP') {
        extractedData = this.parseITP(rawText);
        confidence = 0.90;
      } else if (documentType === 'CALIBRATION_CERTIFICATE') {
        extractedData = this.parseCalibration(rawText);
        confidence = 0.88;
      } else if (documentType === 'TEST_EVIDENCE' || documentType === 'OTHER') {
        extractedData = this.parseTestEvidence(rawText, documentType);
        confidence = 0.85;
      } else if (documentType === 'OFFER_LIST' || documentType === 'OFFER_LETTER') {
        extractedData = this.parseOfferList(rawText, [], [], extractResult.tables || []);
        confidence = 0.95;
      } else {
        extractedData = {
          documentType,
          textPreview: rawText.substring(0, 2000),
          totalLength: rawText.length,
        };
      }

      // Run AI document extraction across RFI, ITP, TEST_EVIDENCE, CALIBRATION_CERTIFICATE, OTHER, or sparse/scanned PDFs
      const hasApiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
      const isSparseText = rawText.trim().length < 100;
      const shouldRunAi = ['RFI', 'ITP', 'TEST_EVIDENCE', 'CALIBRATION_CERTIFICATE', 'OTHER'].includes(documentType);

      if (hasApiKey && (shouldRunAi || isSparseText)) {
        try {
          const aiService = new AIService();
          let aiExtracted: any = null;

          if (!isSparseText && rawText.length > 50) {
            // Fast, high-accuracy text extraction
            aiExtracted = await aiService.extractFromText(rawText, documentType);
          } else if (fs.existsSync(absPath)) {
            // Multimodal document file extraction (for scanned PDFs or images)
            aiExtracted = await aiService.extractFromDocumentFile(absPath, documentType);
          }

          if (aiExtracted && Object.keys(aiExtracted).length > 0) {
            extractedData = this.mergeAndNormalizeAiData(extractedData, aiExtracted, documentType);
            confidence = 0.98;
          }
        } catch (aiErr: any) {
          console.warn('AI document extraction notice (continuing with deterministic parsing):', aiErr?.message);
        }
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

    // Save extraction
    const extraction = await prisma.documentExtraction.create({
      data: {
        documentId,
        extractedData: JSON.stringify(extractedData),
        rawText: rawText.substring(0, 50000), // Limit stored text
        confidence,
      },
    });

    return { ...extraction, extractedData };
  }

  /**
   * Extract data directly from file without database persistence (useful for preview/testing)
   */
  public async extractDataFromPDF(filePath: string, documentType: string): Promise<any> {
    return this.extractDataFromFile(filePath, documentType);
  }

  public async extractDataFromFile(filePath: string, documentType: string): Promise<any> {
    const { rawText, tables } = await this.extractTextFromFile(filePath);
    let parsed: any = {};
    if (documentType === 'RFI') parsed = this.parseRFI(rawText);
    else if (documentType === 'ITP') parsed = this.parseITP(rawText);
    else if (documentType === 'CALIBRATION_CERTIFICATE') parsed = this.parseCalibration(rawText);
    else if (documentType === 'TEST_EVIDENCE' || documentType === 'OTHER') parsed = this.parseTestEvidence(rawText, documentType);
    else if (documentType === 'OFFER_LIST' || documentType === 'OFFER_LETTER') parsed = this.parseOfferList(rawText, [], [], tables || []);
    else parsed = { rawText };

    const hasApiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
    const isSparseText = rawText.trim().length < 100;
    const shouldRunAi = ['RFI', 'ITP', 'TEST_EVIDENCE', 'CALIBRATION_CERTIFICATE', 'OTHER'].includes(documentType);

    if (hasApiKey && (shouldRunAi || isSparseText)) {
      try {
        const aiService = new AIService();
        let aiExtracted: any = null;

        if (!isSparseText && rawText.length > 50) {
          aiExtracted = await aiService.extractFromText(rawText, documentType);
        } else if (fs.existsSync(filePath)) {
          aiExtracted = await aiService.extractFromDocumentFile(filePath, documentType);
        }

        if (aiExtracted && Object.keys(aiExtracted).length > 0) {
          parsed = this.mergeAndNormalizeAiData(parsed, aiExtracted, documentType);
        }
      } catch (aiErr: any) {
        console.warn('AI document extraction notice (continuing with deterministic parsing):', aiErr?.message);
      }
    }

    if (parsed.activities && Array.isArray(parsed.activities)) {
      parsed.activities = this.normalizeActivityList(parsed.activities);
    }

    return parsed;
  }

  /**
   * Normalize an array of activities to standard InspectAI format
   */
  public normalizeActivityList(activities: any[]): any[] {
    const seen = new Set<string>();
    const seenNames = new Set<string>();
    const result: any[] = [];

    for (const a of activities) {
      let clauseNumber = (a.clauseNumber || a.clause || a.itp_step_no || a.step || a.clause_no || '').toString().replace(',', '.').trim();
      const activityName = (a.activityName || a.activity || a.description || a.desc || a.name || (clauseNumber ? `Clause ${clauseNumber}` : '')).toString().trim();
      
      if (!activityName || activityName.length < 3) continue;
      if (clauseNumber === '3.2' || (clauseNumber.startsWith('3.2') && !clauseNumber.includes('('))) continue;

      // If clauseNumber is missing, auto-assign sequential scope number
      if (!clauseNumber) {
        clauseNumber = `Scope-${result.length + 1}`;
      }

      // Deduplicate by clause or exact activity name
      const nameKey = activityName.toLowerCase();
      if (seen.has(clauseNumber) || seenNames.has(nameKey)) continue;
      seen.add(clauseNumber);
      seenNames.add(nameKey);

      result.push({
        clauseNumber,
        activityName,
        acceptanceCriteria: a.acceptanceCriteria || a.acceptance_criteria || 'Conform to approved ITP & project specifications',
        interventionTPIA: a.interventionTPIA || a.interventionPoint || a.intervention || 'W',
        isMandatoryInRFI: true,
      });
    }

    return result;
  }

  /**
   * Helper to merge and normalize AI extraction with heuristic extraction
   */
  public mergeAndNormalizeAiData(extractedData: any, aiExtracted: any, documentType: string): any {
    const merged = { ...extractedData, ...aiExtracted };

    // 1. Normalize activities
    const rawActs = aiExtracted.activities || aiExtracted.activities_requested || aiExtracted.scopes || [];
    if (Array.isArray(rawActs) && rawActs.length > 0) {
      const normActs = this.normalizeActivityList(rawActs);
      if (normActs.length > 0) {
        if (!extractedData.activities || extractedData.activities.length === 0) {
          merged.activities = normActs;
        } else {
          // Merge unique clauses and unique activity names so specific checks (e.g. Residual magnetism) are preserved
          const existingClauses = new Set<string>();
          const existingNames = new Set<string>();
          for (const a of extractedData.activities) {
            const num = (a.clauseNumber || a.clause || '').replace(',', '.').trim();
            if (num) existingClauses.add(num);
            if (a.activityName) existingNames.add(a.activityName.toLowerCase());
          }
          for (const a of normActs) {
            if (!existingClauses.has(a.clauseNumber) && !existingNames.has(a.activityName.toLowerCase())) {
              extractedData.activities.push(a);
              existingClauses.add(a.clauseNumber);
              existingNames.add(a.activityName.toLowerCase());
            }
          }
          merged.activities = extractedData.activities;
        }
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
    // Guard supplier against label noise like "VENDOR & Location" or "NA"
    const cleanAiVendor = (v: any) => {
      const s = String(v || '').replace(/\s+/g, ' ').trim();
      return /^(&\s*Location|Vendor\s*&\s*Location|Vendor\s*Name\s*&?|Location|N\/?A|TBD)$/i.test(s) ? '' : s;
    };
    const vendorVal = cleanAiVendor(aiExtracted.vendor || aiExtracted.vendorName || aiExtracted.supplierName);
    if (vendorVal) {
      if (!merged.supplierName || /^(&\s*Location|Location)$/i.test(String(merged.supplierName).trim())) merged.supplierName = vendorVal;
      if (!merged.vendorName || /^(&\s*Location|Location)$/i.test(String(merged.vendorName).trim())) merged.vendorName = vendorVal;
    }

    // Sub-vendor, standards, instruments & test findings from supporting lab reports / certs
    if (aiExtracted.subVendor && !merged.subVendor) merged.subVendor = aiExtracted.subVendor;
    if (Array.isArray(aiExtracted.standards) && aiExtracted.standards.length > 0) {
      merged.standards = Array.from(new Set([...(merged.standards || []), ...aiExtracted.standards].filter(Boolean)));
    }
    if (Array.isArray(aiExtracted.instruments) && aiExtracted.instruments.length > 0) {
      const prevInst = Array.isArray(merged.instruments) ? merged.instruments : [];
      const seenSerials = new Set(prevInst.map((x: any) => String(x.serialNumber || x.instrumentName || '').toLowerCase()));
      for (const inst of aiExtracted.instruments) {
        const key = String(inst.serialNumber || inst.instrumentName || '').toLowerCase();
        if (key && !seenSerials.has(key)) {
          prevInst.push(inst);
          seenSerials.add(key);
        }
      }
      merged.instruments = prevInst;
    }
    if (aiExtracted.summaryNarrative && !merged.summaryNarrative) merged.summaryNarrative = aiExtracted.summaryNarrative;
    if (Array.isArray(aiExtracted.findings) && aiExtracted.findings.length > 0) {
      merged.findings = Array.from(new Set([...(merged.findings || []), ...aiExtracted.findings].filter(Boolean)));
    }

    // Dates & Location
    const dateVal = aiExtracted.inspectionDate || aiExtracted.inspectionDates;
    if (dateVal && (!merged.inspectionDates || merged.inspectionDates.length < 3 || /MOV|PCV|FCV/i.test(merged.inspectionDates))) {
      merged.inspectionDates = dateVal;
    }
    if (aiExtracted.location && !merged.inspectionLocation) merged.inspectionLocation = aiExtracted.location;
    if (aiExtracted.contactPerson && !merged.contactPerson) merged.contactPerson = aiExtracted.contactPerson;
    if (aiExtracted.inspectionAgency && !merged.inspectionAgency) merged.inspectionAgency = aiExtracted.inspectionAgency;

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
  public parseRFI(text: string): any {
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

    // 3. Client / Operating Company Name: check explicit Client / End User label first, then well-known operator names
    const explicitClientMatch = cleanText.match(/(?:End\s*Client|Operating\s*Company|Client|Company)\s*[:\-–]\s*([A-Za-z0-9\s&().,\-]+?)(?=\s+(?:EPC\s*)?Contractor|\s+Vendor|\s+Project|\s+PO\s*No|\s+RFI|\s+NOI|,|\r|\n|$)/i);
    const opClientMatch = cleanText.match(/\b(ADNOC\s*(?:GAS|OFFSHORE|ONSHORE|SOUR\s*GAS|REFINING)?)\b/i);
    const pickedClient = (explicitClientMatch && explicitClientMatch[1] && !/^(Name|Address|Details|N\/?A|TBD)$/i.test(explicitClientMatch[1].trim()))
      ? explicitClientMatch[1].replace(/\s+/g, ' ').trim()
      : (opClientMatch ? (opClientMatch[1] || opClientMatch[0]).replace(/\s+/g, ' ').trim() : '');
    if (pickedClient) {
      result.clientName = pickedClient;
      result.customerName = pickedClient;
    }

    // 4. Contractor Name (e.g. CPECC, NMDC, NPCC, Archirodon, Petrofac, Technip)
    const contractorMatch = cleanText.match(/\b(CPECC|NMDC|NPCC|ARCHIRODON|PETROFAC|TECHNIP|SAIPEM|MCDERMOTT)\b/i) ||
                            cleanText.match(/Contractor\s*[:\-\s]+\s*([A-Za-z0-9\s&()\-]+?)(?=\s+Vendor|,|\r|\n|$)/i);
    if (contractorMatch) {
      result.contractorName = (contractorMatch[1] || contractorMatch[0]).trim();
      result.epcContractor = result.contractorName;
    }

    // 4b. Inspection Agency / TPI Agency stated in the Notification (depends on the call — never hardcoded)
    const agencyMatch = cleanText.match(/(?:Inspection\s*Agency|TPI(?:A)?\s*(?:Agency|Company|Name|Body)?|Third[\s-]*Party\s*(?:Inspection)?\s*Agency|Inspection\s*Body)\s*[:\-–]\s*([A-Za-z0-9\s&().,\/\-]{2,80}?)(?=\s+(?:Notification|RFI|NOI|Date|Stage|Inspector)|\r|\n|$)/i);
    if (agencyMatch && agencyMatch[1]) {
      const candAgency = agencyMatch[1].replace(/\s+/g, ' ').trim();
      if (candAgency && !/^(Details|Name|N\/?A|TBD)$/i.test(candAgency)) {
        result.inspectionAgency = candAgency;
      }
    }

    // 5. RFI / Notification number: matches "P5-DBN-...", "RFI-...", "NOI-...", "NOI - P5-DBN-...", etc.
    const explicitRfi = cleanText.match(/\b(P5[-.]DBN[-.][A-Za-z0-9.\-_]+)\b/i) ||
                        cleanText.match(/\b(RFI-[A-Za-z0-9\-_]+)\b/i) ||
                        cleanText.match(/\b(NOI-[A-Za-z0-9\-_]+)\b/i) ||
                        cleanText.match(/(?:NOI|Notification|RFI)\s*(?:No\.?|Number|#)?\s*[:\-–]\s*([A-Z0-9][A-Za-z0-9.\-_\/]{4,})/i);
    if (explicitRfi) {
      result.rfiNumber = explicitRfi[1].trim();
      result.notificationNo = explicitRfi[1].trim();
    } else {
      const notifMatch = cleanText.match(/(?:Notification|NOI|RFI)\s*(?:No|Number|#)?[.:,\s]*\s*([A-Za-z0-9\-_\s/]+?)(?=\s+Rev|\s+Equipment|\s+Materials|,|\n\s*\n|$)/i);
      if (notifMatch) {
        result.rfiNumber = notifMatch[1].replace(/[\r\n\t]+/g, ' ').trim();
        result.notificationNo = result.rfiNumber;
      }
    }

    // 6. PO Number: e.g. "PO NO: 2745-2024-73004-AC" or "VENDOR PO NO.: P-AiP5-12-IC15-003"
    const poMatch = cleanText.match(/PO\s*NO[.:\s]*\s*([A-Za-z0-9\-\/]+)/i) ||
                    cleanText.match(/VENDOR\s+PO\s+NO[.:,\s]*\s*([A-Za-z0-9\-]+)/i) ||
                    cleanText.match(/CONTRACTOR\s+PO[.:,\s]*\s*(\S+)/i) ||
                    cleanText.match(/PO\s+NO[.:,\s]*\s*(P-[A-Za-z0-9\-]+|\d{4,}[\w\-]*)/i);
    if (poMatch) result.poNumber = poMatch[1].trim();

    const custPoMatch = cleanText.match(/P\.?O\.?\s*No[.:\s]*\s*([0-9]{5,}[\w\-]*)/i);
    if (custPoMatch) result.customerPoNumber = custPoMatch[1].trim();

    // 7. Supplier / Vendor
    const supplierMatch = cleanText.match(/(?:STEELSTRONG\s*VALVES\s*(?:\(INDIA\)\s*PVT\.?\s*LTD\.?)?|KSB\s*MIL\s*CONTROLS\s*LIMITED|SUNDYNE\s*INTERNATIONAL)/i) ||
                          cleanText.match(/Vendor\s*Name\s*[:\-\s]*([^\r\n,]+)/i) ||
                          cleanText.match(/Manufacturer\s*&\s*Factory\s*[:\-\s]*([^\r\n,]+)/i) ||
                          cleanText.match(/Supplier\s*[:,\s]+\s*([^\r\n,]+)/i);
    if (supplierMatch) {
      const candVendor = (supplierMatch[1] || supplierMatch[0]).replace(/\s+/g, ' ').trim();
      if (candVendor && !/^(&\s*Location|Location|N\/?A|TBD)$/i.test(candVendor)) {
        result.supplierName = candVendor;
        result.vendorName = candVendor;
      }
    }

    // 8. Inspection dates (Strict date parser: must contain month or valid date separator; EXCLUDES valve tag numbers!)
    const monthsPattern = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
    const dateRegex = new RegExp(`(?:Inspection\\s*Date[s]?\\s*[:\\-\\s]+|Date[s]?:?\\s*)([0-9]{1,2}(?:st|nd|rd|th)?(?:\\s*[,&/\\-]\\s*[0-9]{1,2}(?:st|nd|rd|th)?)*\\s*${monthsPattern}['\\s]*[0-9]{2,4}|[0-9]{1,2}[\\-/][0-9]{1,2}[\\-/][0-9]{2,4})`, 'i');
    const dateMatch = cleanText.match(dateRegex);
    if (dateMatch && !/MOV|PCV|FCV/i.test(dateMatch[1])) {
      result.inspectionDates = dateMatch[1].trim();
    } else {
      const fallbackDate = cleanText.match(/(\d{1,2}(?:st|nd|rd|th)?\s*[,&]\s*\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*['\s]*\d{2,4})/i);
      if (fallbackDate) result.inspectionDates = fallbackDate[1].trim();
    }

    // 9. Location: Place of witness or Vendor address
    const witnessMatch = cleanText.match(/Place\s*of\s*Witness[\s\S]*?Address\s*([^\r\n]+(?:\r?\n[^\r\n]+){0,2})/i);
    if (witnessMatch) {
      result.inspectionLocation = witnessMatch[1].replace(/\s+/g, ' ').replace(/Subject.*$/i, '').trim();
    } else {
      const locMatch = text.match(/(Meladoor[^.]*India\.?)/i) || text.match(/(Survey\s*No[^.\n]+India\.?)/i);
      if (locMatch) result.inspectionLocation = locMatch[1].trim();
    }

    // 10. ITP Reference & Revision: e.g. "2745-73004AC-X002-005", "P30339B-30-99-52-4607", "P30350-12-99-97-4786"
    const itpFullDocMatch = cleanText.match(/(P\d+[A-Z]?-\d+-\d+-\d+-\d+[\s\S]*?(?:ITP|INSPECTION\s*AND\s*TEST\s*PLAN)[^\r\n]*)/i);
    const itpDocMatch = cleanText.match(/ITP\s*No[.:\s]*\s*([A-Za-z0-9\-_]+)/i) ||
                        cleanText.match(/(P\d+[A-Z]?-\d+-\d+-\d+-\d+)/) ||
                        cleanText.match(/ITP\s*(?:Ref\.?|NO)[.:,\s]*\s*([A-Za-z0-9\-_ \/]+?)(?=\s+ITP Activity|\s+Activity|\s+Witness|\s+Review|\s+REF|\s+REV|\s+VENDOR|,|\r|\n|$)/i);
    const itpQapMatch = cleanText.match(/([A-Z0-9]+-[A-Z0-9]+-[0-9]+(?:-[A-Z0-9]+)?\s*QAP\s*R\d+\/[A-Z0-9]+)/i);

    if (itpFullDocMatch) {
      result.itpReference = itpFullDocMatch[1].replace(/\s+/g, ' ').trim();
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
    const activities: any[] = [];

    // Format A: Activities with clause numbers (e.g. "4.1 (a) - Assembled Valve - Body mount Leakage test", "19.5 Visual & Dimension (Trims) W RW RW RW")
    const stepRegex = /(?:^|\n)\s*(\d{1,2}(?:[\.,]\d{1,2})?(?:\s*\([a-zA-Z0-9]+\))?)\s*[-:]?\s*([A-Za-z][^\n\r]+?)(?=(?:\s*\(Vendor|\s*\(Sub|\s*Vendor:|\s*CPECC|\s*ADNOC|\s*3\.2\s*TPI|\s+[WHR]\s+[A-Za-z0-9\s]+|\r|\n|$))/gi;
    let sm;
    while ((sm = stepRegex.exec(cleanText)) !== null) {
      const clause = sm[1].replace(',', '.').replace(/\s+/g, '').trim();
      if (clause === '3.2' || (clause.startsWith('3.2') && !clause.includes('(')) || clause === '10.00' || clause.includes(':')) continue;
      
      let actName = sm[2].replace(/\s+/g, ' ').trim();
      actName = actName.replace(/\s+[WHR](?:\s+[WHR\w]+)*$/i, '').trim();
      actName = actName.replace(/\(Vendor:.*|\(Sub-Vendor:.*|Vendor Location:.*|Meladoor.*|Sub Vendor Location:.*|Specialised Coating.*/gi, '').trim();
      
      if (actName.toLowerCase().includes('am (ist)') || actName.toLowerCase().includes('pm (ist)')) continue;
      if (actName.length >= 3 && !activities.some(a => a.clauseNumber === clause)) {
        activities.push({
          clauseNumber: clause,
          activityName: actName,
          acceptanceCriteria: 'Conform to approved ITP & project specifications',
          interventionTPIA: 'W',
          isMandatoryInRFI: true,
        });
      }
    }

    // Format B: Fallback regex if Format A did not find any
    if (activities.length === 0) {
      const activityRegex = /(\d+\.\d+(?:\s*\([a-z0-9]+\))?)\s*[-–,\t]?\s*([A-Za-z][^\n,]{3,90})/g;
      let match;
      while ((match = activityRegex.exec(text)) !== null) {
        const clause = match[1].replace(/\s+/g, '').trim();
        if (clause === '3.2' || (clause.startsWith('3.2') && !clause.includes('('))) continue;
        const rawDesc = match[2]
          .replace(/\(Vendor:.*|\(Sub-Vendor:.*|Vendor Location:.*|Meladoor.*|Sub Vendor Location:.*|Specialised Coating.*/gi, '')
          .trim();
        if (rawDesc && !activities.some(a => a.clauseNumber === clause) && !rawDesc.includes('mm/y')) {
          activities.push({
            clauseNumber: clause,
            activityName: rawDesc,
            acceptanceCriteria: 'Conform to approved ITP & project specifications',
            interventionTPIA: 'W',
            isMandatoryInRFI: true,
          });
        }
      }
    }

    // Format C: Scope of Inspection block (catches bullets, dashes, unnumbered lines, and specific tests like "Residual magnetism check")
    const scopeMatch = cleanText.match(/(?:Scope\s*of\s*Inspection|Inspection\s*Activities|Activities\s*to\s*be\s*witnessed|Stage\s*of\s*Inspection)[\s\S]*?(?=\b(?:Attachments|Attendees|Signatures|Place\s*of\s*Witness|Witness|Review|Hold|Inspection\s*Notification|Note:|Remarks:|$))/i);
    if (scopeMatch) {
      const scopeLines = scopeMatch[0]
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l.length > 3);

      for (const line of scopeLines) {
        if (/^(?:Scope\s*of\s*Inspection|Inspection\s*Activities|Activities\s*to\s*be\s*witnessed|Stage\s*of\s*Inspection)/i.test(line)) continue;
        if (/^(?:Contractor|Vendor|Manufacturer|Place of|Date|PO No|Job No|Project|Client|Notification|RFI)/i.test(line)) continue;
        if (/^(?:Please find|We request|Kindly|This is to|Dear Sir)/i.test(line)) continue;

        const cleanName = line.replace(/^[\s\-•*▪►\d+.)([\]]+/, '').replace(/\s+[WHR]\s*$/i, '').trim();
        if (cleanName.length < 4 || cleanName.toLowerCase().includes('confidential') || cleanName.toLowerCase().includes('page ')) continue;

        const clauseMatch = line.match(/^(\d{1,2}(?:\.\d{1,2})?(?:\s*\([a-z0-9]+\))?|[a-z]\))/i);
        const clause = clauseMatch ? clauseMatch[1].replace(/\s+/g, '') : `Scope-${activities.length + 1}`;

        if (!activities.some(a => a.activityName.toLowerCase() === cleanName.toLowerCase() || (clauseMatch && a.clauseNumber === clause))) {
          activities.push({
            clauseNumber: clause,
            activityName: cleanName,
            acceptanceCriteria: 'Conform to approved ITP & project specifications',
            interventionTPIA: 'W',
            isMandatoryInRFI: true,
          });
        }
      }
    }

    if (activities.length > 0) result.activities = activities;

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
  public parseITP(text: string): any {
    const result: any = { documentType: 'ITP' };

    // Clean hyphenated word wraps
    const cleanText = text.replace(/([A-Za-z0-9]+-)\s*[\r\n]+\s*([A-Za-z0-9]+)/g, '$1$2');

    // ITP / Document Number
    const adnocDoc = cleanText.match(/ADNOC\s+Offshore\s+Document\s+No\.?\s*[:\s]*\s*([^\r\n]+)/i) ||
                     cleanText.match(/ADNOC\s+Onshore\s+Document\s+No\.?\s*[:\s]*\s*([^\r\n]+)/i) ||
                     cleanText.match(/Contractor\s+Document\s+No\.?\s*[:\s]*\s*([^\r\n]+)/i) ||
                     cleanText.match(/Document\s+No\.?\s*[:\s]*\s*([^\r\n]+)/i);
    const itpMatch = cleanText.match(/(P\d+[A-Z]?-\d+-\d+-\d+-\d+)/) ||
                     cleanText.match(/(PNC105-[A-Za-z0-9\-]+)/i) ||
                     cleanText.match(/ITP\s*NO[.:,\s]*\s*([A-Za-z0-9\-_ \/]+?)(?=\s+REF|\s+REV|\s+VENDOR|,|\r|\n|$)/i);

    if (adnocDoc) {
      result.itpNumber = adnocDoc[1].trim().split(/\s+/)[0];
    } else if (itpMatch) {
      result.itpNumber = (itpMatch[1] || itpMatch[2] || itpMatch[3]).trim();
    }

    // Revision
    const revMatch = cleanText.match(/\bRevision\s*[:\s]*([A-Za-z0-9]+)/i) ||
                     cleanText.match(/\bRev\.?\s*[:\s]*([A-Za-z0-9]+)/i) ||
                     cleanText.match(/\bRev\s+([A-Za-z0-9]+)\b/i) ||
                     cleanText.match(/Revision[:\s]*(\d+|[A-Z])/i);
    if (revMatch) result.revision = revMatch[1].trim();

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

    // Extract clause activities (supporting subclauses and decimal notation: 4.1(a), 4.1, 19.5, 19.6, etc.)
    const clauses: any[] = [];
    const clauseRegex = /(?:^|\n)\s*(\d{1,2}(?:[\.,]\d{1,2})?(?:\s*\([a-zA-Z0-9]+\))?)\s*[-:]?\s*([A-Za-z][^\n\r]{5,140})/gi;
    let match;
    while ((match = clauseRegex.exec(cleanText)) !== null) {
      const clauseNum = match[1].replace(',', '.').replace(/\s+/g, '').trim();
      let desc = match[2].trim().replace(/\s+/g, ' ');
      desc = desc.replace(/\s+[WHR]\s+[WHR\s]+$/i, '').trim();
      desc = desc.replace(/\(Vendor:.*|\(Sub-Vendor:.*|Vendor Location:.*|Meladoor.*|Sub Vendor Location:.*/gi, '').trim();

      const std = standardCriteriaMap[clauseNum];
      const criteriaStr = std ? `${std.ref}. Verifying record: ${std.record}` : `Conform to approved ITP & project specifications (Clause ${clauseNum})`;

      if (!clauses.some(c => c.clauseNumber === clauseNum)) {
        clauses.push({
          clauseNumber: clauseNum,
          activityDescription: desc,
          referenceDocument: std ? std.ref : '',
          verifyingRecord: std ? std.record : '',
          acceptanceCriteria: criteriaStr,
          interventionTPIA: 'W',
        });
      }
    }
    result.clauses = clauses;

    return result;
  }

  /**
   * Parse calibration certificate text
   */
  public parseCalibration(text: string): any {
    const result: any = { documentType: 'CALIBRATION_CERTIFICATE', instruments: [] as any[] };
    const certMatch = text.match(/(?:Certificate\s*No\.?|Cert\s*#?)\s*[:.]?\s*([A-Za-z0-9\-_/]+)/i);
    if (certMatch) result.certificateNumber = certMatch[1].trim();
    const instMatch = text.match(/(?:Instrument|Gauge|Device|Equipment|Description)\s*(?:Name|Type|Description)?[.:\s]*([^\r\n]{3,70})/i);
    if (instMatch) result.instrumentName = instMatch[1].trim();
    const serialMatch = text.match(/(?:Serial\s*(?:No|Number|#)|ID\s*No\.?|Asset\s*(?:No|ID))[.:\s]*([A-Za-z0-9\-_/]{2,40})/i);
    if (serialMatch) result.serialNumber = serialMatch[1].trim();
    const calDateMatch = text.match(/(?:Calibration\s*Date|Cal\s*Date)[.:\s]*([0-9A-Za-z\-\/\.]{6,15})/i);
    if (calDateMatch) result.calibrationDate = calDateMatch[1].trim();
    const expDateMatch = text.match(/(?:Due\s*Date|Next\s*Cal(?:ibration)?\s*Due|Expiry\s*Date|Valid\s*Upto)[.:\s]*([0-9A-Za-z\-\/\.]{6,15})/i);
    if (expDateMatch) result.expiryDate = expDateMatch[1].trim();
    if (result.instrumentName || result.certificateNumber || result.serialNumber) {
      result.instruments.push({
        instrumentName: result.instrumentName || 'Calibrated Instrument',
        serialNumber: result.serialNumber || result.certificateNumber || 'NA',
        certificateNo: result.certificateNumber || 'NA',
        expiryDate: result.expiryDate || 'Valid',
        calibrationDue: result.expiryDate || 'Valid',
      });
    }
    return result;
  }

  /**
   * Deterministic parser for supporting lab / witness test reports (hydrotest, IGC, PMI, RT, UT, etc.)
   * so standards, gauges/instruments, and test lab info are preserved even when AI quotas fluctuate.
   */
  public parseTestEvidence(text: string, documentType: string = 'TEST_EVIDENCE'): any {
    const clean = String(text || '');
    const result: any = {
      documentType,
      textPreview: clean.substring(0, 2000),
      totalLength: clean.length,
      standards: [] as any[],
      instruments: [] as any[],
      findings: [] as string[],
    };

    const stdMatches = clean.match(/\b(?:ASTM\s+[A-Z]?\d+(?:\s*Method\s*[A-Z])?|ASME\s+(?:B\d+\.\d+|Sec\.?\s*[IVX]+)|API\s+\d+[A-Z]?|BS\s+EN\s+\d+|ISO\s+\d+(?:-\d+)?|NACE\s+MR\d+)\b/gi) || [];
    const seenStd = new Set<string>();
    for (const s of stdMatches) {
      const code = s.replace(/\s+/g, ' ').trim();
      const key = code.toLowerCase();
      if (!seenStd.has(key)) {
        seenStd.add(key);
        result.standards.push({ docNo: code, revision: '', description: code });
      }
    }

    const labMatch = clean.match(/(?:Testing\s*(?:Lab|Laboratory)|Sub[\s-]*Vendor|NABL[\s\S]{0,40}?Lab(?:oratory)?)\s*[:\-]?\s*([A-Z][A-Za-z0-9\s&().,-]{4,80})/i);
    if (labMatch && !/^NA$/i.test(labMatch[1].trim())) {
      result.subVendor = labMatch[1].trim();
    }

    const instLines = clean.match(/(?:Pressure\s*Gauge|Digital\s*(?:Weighing\s*)?Balance|Microscope|PMI\s*Analyzer|UT\s*Flaw\s*Detector|Holiday\s*Detector|DFT\s*Gauge)[^\r\n]{0,120}/gi) || [];
    const seenInst = new Set<string>();
    for (const line of instLines.slice(0, 12)) {
      const serial = line.match(/(?:S\/N|Serial\s*(?:No\.?)?|ID\s*No\.?|Tag)\s*[:#\-]?\s*([A-Za-z0-9\-_/]{2,30})/i)?.[1]?.trim() || 'NA';
      const due = line.match(/(?:Due(?:\s*Date)?|Valid\s*(?:Up\s*to|Till))\s*[:\-]?\s*([0-9A-Za-z\-\/\.]{6,15})/i)?.[1]?.trim() || 'Valid';
      const name = line.split(/(?:S\/N|Serial|ID\s*No|Due|Valid)/i)[0].replace(/[:\-|]+$/g, '').trim();
      const key = `${name.toLowerCase()}|${serial.toLowerCase()}`;
      if (name && !seenInst.has(key)) {
        seenInst.add(key);
        result.instruments.push({ instrumentName: name, serialNumber: serial, certificateNo: 'NA', expiryDate: due, calibrationDue: due });
      }
    }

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

    const parsedOfferItems: any[] = bestAnnexure.length > 0
      ? bestAnnexure
      : bestStandard;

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

        // Check drawing reference or tag match
        if (item.tagNumber) {
          const itemTagNorm = norm(item.tagNumber);
          if (parsedOfferItems.some(poi => norm(poi.tagNumber) === itemTagNorm)) {
            isOffered = true;
          } else if (cleanText.toLowerCase().includes(item.tagNumber.toLowerCase())) {
            isOffered = true;
          }
        }

        // Check serial number match
        if (!isOffered && item.serialNumber && item.serialNumber.length >= 4) {
          if (cleanText.toLowerCase().includes(item.serialNumber.toLowerCase())) {
            isOffered = true;
          }
        }

        // Check PO item number match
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

      // Any offer items not present in RFI
      for (const poi of parsedOfferItems) {
        if (!existingItems.some((ei: any) => norm(ei.tagNumber) === norm(poi.tagNumber))) {
          result.newItems.push(poi);
        }
      }
    }

    // 5. Match Activities from Offer comments / inspection notes
    // e.g. "2.16 Visual & Dimension (SEAT RING & BALL)", "2.17 PMI (SEAT RING & BALL)"
    const matchedActIds = new Set<string>();

    for (const act of existingActivities || []) {
      let isOffered = false;
      const actNameLower = String(act?.activityName || '').toLowerCase();
      const clauseNorm = String(act?.clauseNumber || '').toLowerCase().replace(',', '.');

      // Check comments matching Visual & Dimension
      if (actNameLower.includes('visual') || actNameLower.includes('dimension') || clauseNorm === '19.5' || clauseNorm === '19.9') {
        if (cleanText.toLowerCase().includes('visual') || cleanText.toLowerCase().includes('dimension')) {
          isOffered = true;
        }
      }

      // Check comments matching PMI
      if (actNameLower.includes('pmi') || actNameLower.includes('positive material') || clauseNorm === '19.6' || clauseNorm === '19.61') {
        if (cleanText.toLowerCase().includes('pmi') || cleanText.toLowerCase().includes('positive material')) {
          isOffered = true;
        }
      }

      // Check generic clause mentions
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
}
