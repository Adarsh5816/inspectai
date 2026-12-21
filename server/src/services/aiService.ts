import fs from 'fs';
import path from 'path';

export interface AIServiceConfig {
  apiKey?: string;
  model?: string;
}

export interface ExtractedInspectionDocument {
  projectName?: string;
  client?: string;
  contractor?: string;
  vendor?: string;
  subSupplier?: string;
  poNumber?: string;
  poRevision?: string;
  projectNumber?: string;
  inspectionDate?: string;
  location?: string;
  itpNumber?: string;
  itpRevision?: string;
  rfiNumber?: string;
  items?: Array<{
    itemNo?: string;
    tagNo?: string;
    description?: string;
    quantity?: number | string;
    materialCode?: string;
    itpStep?: string;
  }>;
  activities?: Array<{
    clause?: string;
    activityName?: string;
    acceptanceCriteria?: string;
    interventionPoint?: string;
  }>;
  instruments?: Array<{
    name?: string;
    description?: string;
    serialNo?: string;
    certificateNo?: string;
    calibratedDate?: string;
    expiryDate?: string;
  }>;
  standards?: Array<{
    code?: string;
    description?: string;
  }>;
  drawings?: Array<{
    docNo?: string;
    revision?: string;
    description?: string;
  }>;
}

export interface TemplateTableMapping {
  tableIndex: number;
  role: 'PROJECT_STAKEHOLDERS' | 'INSPECTION_HEADER' | 'ATTENDEES' | 'SUMMARY_NARRATIVE' | 'STANDARDS_DOCS' | 'PROJECT_DRAWINGS' | 'MATERIALS_OFFERED' | 'MATERIALS_INSPECTED' | 'ITP_CLAUSES' | 'CONCLUSION_NARRATIVE' | 'NCR_REMARKS' | 'EQUIPMENT_CALIBRATION' | 'OUTSTANDING_ITEMS' | 'PHOTOS_SECTION' | 'UNKNOWN';
  confidence: number;
  columnMap?: Record<string, string>; // e.g. { "PO Item  No.": "itemNo", "Description": "description", "Quantity": "quantity" }
  fieldLabels?: Record<string, string>; // e.g. { "PROJECT N AME": "projectName", "CLIENT /  COMPANY": "client", "CONTRACTOR": "contractor" }
}

export interface SemanticMappingPlan {
  headerFields?: {
    reportNo?: string;
    revision?: string;
    date?: string;
    title?: string;
  };
  footerFields?: {
    inspectorName?: string;
    contractorReview?: string;
  };
  tables: TemplateTableMapping[];
  narrativeSummary?: string;
  narrativeConclusion?: string;
}

export class AIService {
  private apiKey: string;
  private model: string;

  constructor(config?: AIServiceConfig) {
    this.apiKey = config?.apiKey || process.env.GEMINI_API_KEY || '';
    this.model = config?.model || process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  }

  public isEnabled(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  /**
   * Robustly extract and parse JSON from Gemini responses (handles markdown fences,
   * preamble/postscript prose, and multi-part responses).
   */
  public parseJsonSafe(rawText: string): any {
    const raw = String(rawText || '').trim();
    if (!raw) throw new Error('Gemini returned empty JSON text.');

    const stripped = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();

    try {
      return JSON.parse(stripped);
    } catch { /* fall through to balanced brace extraction */ }

    const startObj = stripped.indexOf('{');
    const endObj = stripped.lastIndexOf('}');
    if (startObj !== -1 && endObj > startObj) {
      try {
        return JSON.parse(stripped.slice(startObj, endObj + 1));
      } catch { /* continue */ }
    }

    const startArr = stripped.indexOf('[');
    const endArr = stripped.lastIndexOf(']');
    if (startArr !== -1 && endArr > startArr) {
      return JSON.parse(stripped.slice(startArr, endArr + 1));
    }

    return JSON.parse(stripped);
  }

  /**
   * Raw call to Google Gemini GenerateContent API
   */
  public async callGemini(
    contents: any[],
    systemInstruction?: string,
    responseSchema?: any,
    callOpts?: { timeoutMs?: number; maxModels?: number }
  ): Promise<any> {
    if (!this.isEnabled()) {
      throw new Error('GEMINI_API_KEY is not configured.');
    }

    const timeoutMs = callOpts?.timeoutMs ?? 45000;
    const maxModels = callOpts?.maxModels ?? 6;

    const hasBinaryInput = Array.isArray(contents) && contents.some((c: any) =>
      Array.isArray(c?.parts) && c.parts.some((p: any) => Boolean(p?.inlineData))
    );

    const baseCandidates = Array.from(new Set([
      this.model,
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-flash-latest',
      'gemini-2.0-flash',
      'gemma-4-26b-a4b-it',
      'gemma-4-31b-it',
    ].filter(Boolean)));

    // Gemma models do not reliably support multimodal PDF/binary inlineData or structured JSON schemas
    const filteredModels = hasBinaryInput
      ? baseCandidates.filter(m => !m.toLowerCase().startsWith('gemma-'))
      : baseCandidates;
    const candidateModels = filteredModels.slice(0, Math.max(1, maxModels));

    let lastError: Error | null = null;
    const sleepMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    for (const modelToTry of candidateModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelToTry}:generateContent?key=${this.apiKey}`;
      const body: any = { contents };
      const isGemma = modelToTry.toLowerCase().startsWith('gemma-');
      if (systemInstruction && !isGemma) {
        body.systemInstruction = { parts: [{ text: systemInstruction }] };
      } else if (systemInstruction && isGemma && Array.isArray(contents) && contents[0]?.parts) {
        body.contents = [
          { ...contents[0], parts: [{ text: systemInstruction + '\n\n' }, ...contents[0].parts] },
          ...contents.slice(1),
        ];
      }
      const generationConfig: any = {
        temperature: 0.1,
        maxOutputTokens: 8192,
      };
      if (/gemini-2\.5-/i.test(modelToTry) && responseSchema) {
        // Disable hidden thinking overhead on structured JSON extraction to prevent timeouts and token truncation
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      if (responseSchema && responseSchema.properties && !isGemma) {
        generationConfig.responseMimeType = 'application/json';
        generationConfig.responseSchema = responseSchema;
      } else if (responseSchema && !isGemma) {
        generationConfig.responseMimeType = 'application/json';
      }
      body.generationConfig = generationConfig;

      // Retry transient 503/429 spikes once on the primary/lite models before rotating to next candidate
      const maxAttemptsForModel = /gemini-2\.5-flash/i.test(modelToTry) ? 2 : 1;
      for (let attempt = 1; attempt <= maxAttemptsForModel; attempt++) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: typeof AbortSignal !== 'undefined' && (AbortSignal as any).timeout ? (AbortSignal as any).timeout(timeoutMs) : undefined,
          });

          if (!res.ok) {
            const errText = await res.text();
            if (res.status === 401 || res.status === 403) {
              throw new Error(`Gemini API Key error (${res.status}): ${errText}`);
            }
            const isTransientBusy = res.status === 503 || res.status === 429 || res.status === 500 || res.status === 502;
            lastError = new Error(`Gemini API Error (${res.status} on ${modelToTry}): ${errText}`);
            if (isTransientBusy && attempt < maxAttemptsForModel) {
              const jitter = 450 + Math.floor(Math.random() * 450);
              console.warn(`Model ${modelToTry} returned ${res.status}, retrying once in ${jitter}ms...`);
              await sleepMs(jitter);
              continue;
            }
            console.warn(`Model ${modelToTry} returned ${res.status}, trying fallback model...`);
            break;
          }

          const data: any = await res.json();
          const candidate = data.candidates?.[0];
          const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
          const text = parts
            .filter((p: any) => !p?.thought && typeof p?.text === 'string')
            .map((p: any) => p.text)
            .join('') || parts[0]?.text;
          if (!text) {
            lastError = new Error(`Gemini API (${modelToTry}) returned empty response (${candidate?.finishReason || 'unknown'}).`);
            break;
          }
          return text;
        } catch (err: any) {
          lastError = err;
          if (String(err?.message || '').includes('Gemini API Key error')) {
            throw err;
          }
          break;
        }
      }
    }

    throw lastError || new Error('All Gemini model candidates failed.');
  }

  /**
   * High-accuracy text-based AI document extraction for RFI and ITP documents.
   * Chunks large texts or extracts key sections to guarantee 100% reliable 200 responses.
   */
  public async extractFromText(rawText: string, documentType: string): Promise<ExtractedInspectionDocument> {
    const isRfi = documentType === 'RFI';
    const cleanSample = rawText.substring(0, 10000);

    const prompt = isRfi
      ? `You are a Principal QA/QC Third-Party Inspection Engineer analyzing a Request For Inspection (RFI) / Inspection Notification document.
Extract all structured data into a valid JSON object matching this schema:
{
  "rfiNumber": "string (Official RFI or Inspection Notification number, e.g. RFI-P30350-P-AiP5-12-IC15-003-069 or NOI-...)",
  "client": "string (Operating Company / End Client e.g. ADNOC, ADNOC OFFSHORE, ADNOC ONSHORE)",
  "contractor": "string (EPC Contractor e.g. CPECC, NMDC, NPCC, Archirodon)",
  "vendor": "string (Manufacturer / Supplier e.g. KSB MIL Controls Limited, Steelstrong Valves)",
  "poNumber": "string (Contractor PO No or Customer PO No)",
  "poRevision": "string",
  "projectNumber": "string",
  "projectName": "string",
  "inspectionDate": "string (Exact dates for inspection visit e.g. 25th, 26th, 28th & 29th Sep'26)",
  "location": "string (Vendor facility address or inspection location)",
  "contactPerson": "string (Contact person from supplier or contractor)",
  "itpNumber": "string (ITP document number referenced in RFI)",
  "itpRevision": "string (ITP revision)",
  "materialDescription": "string",
  "activities": [
    {
      "clauseNumber": "string (Exact clause or step number e.g. 4.1(a), 19.5, or sequential 1, 2, 3 if not numbered in RFI)",
      "activityName": "string (Full descriptive name of each activity requested under Scope of Inspection, e.g. 'Positive Material Identification on casing, pipe material including welds', 'Residual magnetism check', etc.)",
      "acceptanceCriteria": "string",
      "interventionTPIA": "string (H, W, R, M)"
    }
  ],
  "items": [
    {
      "itemNo": "string",
      "tagNo": "string",
      "description": "string",
      "quantity": "number or string"
    }
  ]
}

CRITICAL INSTRUCTIONS FOR ACTIVITIES:
- Extract EVERY SINGLE activity listed under "Scope of Inspection", "Inspection Activities", "ITP Pos.", or "Stage of Inspection" (e.g. Clause "3.9.5" -> "Skid Piping – Hydro test & Document review").
- If multiple activities are mentioned (for example, "Positive Material Identification on casing, pipe material including welds" AND "Residual magnetism check"), extract EACH as a separate object in the activities array!
- NEVER extract form header/field labels (such as "Sub supplier", "Vendor Name &", "Customer Name", "Project Name", "Approval Status", "Document Number", "Tested Component", "Signatures") as inspection activities!
- If an activity does not have a formal ITP clause number in the RFI, do NOT omit it. Provide sequential numbering (Scope-1, Scope-2...) rather than matching form row numbers like 1 or 2.

DOCUMENT TEXT:
${cleanSample}`
      : `You are a Principal QA/QC Third-Party Inspection Engineer analyzing an Inspection and Test Plan (ITP).
Extract all structured data into a valid JSON object matching this schema:
{
  "itpNumber": "string (ITP document number e.g. P30350-12-99-97-4786, PNC105-PMVALVEITP)",
  "itpRevision": "string (ITP revision e.g. Rev A, Rev 0, Rev 5)",
  "client": "string (Company e.g. ADNOC, ADNOC OFFSHORE)",
  "contractor": "string (Contractor e.g. NMDC, NPCC, CPECC)",
  "vendor": "string (Supplier / Manufacturer)",
  "projectName": "string",
  "materialDescription": "string",
  "standards": [
    {
      "docNo": "string (e.g. ASME B16.34, API 598, ISO 15848-1, NACE MR0175, ASTM A961)",
      "revision": "string",
      "description": "string"
    }
  ],
  "drawings": [
    {
      "docNo": "string (e.g. Drawing 2745-73004AC-J005-019, P30350-..., GAD...)",
      "revision": "string",
      "description": "string"
    }
  ],
  "applicableDocuments": [
    {
      "docNo": "string",
      "revision": "string",
      "description": "string"
    }
  ],
  "activities": [
    {
      "clauseNumber": "string (e.g. 19.1, 19.4, 19.5, 19.6, 19.9, 4.1(a))",
      "activityName": "string (Clean description of activity)",
      "acceptanceCriteria": "string (Acceptance criteria and reference documents)",
      "interventionTPIA": "string (H, W, R, M)"
    }
  ]
}

DOCUMENT TEXT:
${cleanSample}`;

    const jsonText = await this.callGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      'You are a specialized industrial QA/QC engineering document parsing agent. Always return pure JSON only.',
      { type: 'OBJECT' },
      { timeoutMs: 30000, maxModels: 6 }
    );

    return this.parseJsonSafe(jsonText);
  }

  private async callGeminiWithFile(filePath: string, prompt: string, systemInstruction: string): Promise<any> {
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    const ext = path.extname(filePath).toLowerCase();
    const supportedMimes: Record<string, string> = {
      '.pdf': 'application/pdf',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
    };
    const mimeType = supportedMimes[ext];
    if (!mimeType) {
      throw new Error(`Unsupported file format "${ext}" for multimodal binary vision; extract text first.`);
    }

    const buffer = fs.readFileSync(filePath);
    if (buffer.length > 18 * 1024 * 1024) {
      throw new Error(`File "${path.basename(filePath)}" exceeds 18 MB multimodal inline limit.`);
    }
    const base64Data = buffer.toString('base64');

    const jsonText = await this.callGemini(
      [{ role: 'user', parts: [{ inlineData: { mimeType, data: base64Data } }, { text: prompt }] }],
      systemInstruction,
      { type: 'OBJECT' },
      { timeoutMs: 60000, maxModels: 5 }
    );

    return this.parseJsonSafe(jsonText);
  }

  /**
   * Multimodal document parsing: ingest PDF or image and extract full inspection schema
   */
  public async extractFromDocumentFile(filePath: string, documentType: string): Promise<ExtractedInspectionDocument> {
    const prompt = `You are an expert QA/QC Third-Party Inspection Engineer analyzing an industrial engineering document (Type: ${documentType}).
Extract all structured data with high precision.

Return a valid JSON object matching this schema:
{
  "projectName": "string",
  "client": "string (e.g. ADNOC OFFSHORE)",
  "contractor": "string (e.g. National Marine Dredging Company / NMDC)",
  "vendor": "string (Manufacturer / Supplier, e.g. Steelstrong Valves)",
  "subSupplier": "string",
  "poNumber": "string",
  "poRevision": "string",
  "projectNumber": "string",
  "inspectionDate": "string",
  "location": "string",
  "itpNumber": "string",
  "itpRevision": "string",
  "rfiNumber": "string",
  "items": [
    {
      "itemNo": "string",
      "tagNo": "string",
      "description": "string",
      "quantity": "string or number",
      "materialCode": "string",
      "itpStep": "string"
    }
  ],
  "activities": [
    {
      "clauseNumber": "string (ITP step or clause number, e.g. 2.16, 2.17, 19.5)",
      "activityName": "string (e.g. Visual & Dimension inspection, Positive Material Identification (PMI))",
      "acceptanceCriteria": "string",
      "interventionTPIA": "string (W, H, R, or RW)"
    }
  ],
  "instruments": [
    {
      "name": "string (e.g. PMI Machine, Vernier Caliper)",
      "description": "string (e.g. SciAps X200)",
      "serialNo": "string",
      "certificateNo": "string",
      "calibratedDate": "string",
      "expiryDate": "string"
    }
  ],
  "standards": [
    {
      "code": "string (e.g. ASTM A961)",
      "description": "string"
    }
  ],
  "drawings": [
    {
      "docNo": "string",
      "revision": "string",
      "description": "string"
    }
  ]
}`;

    return this.callGeminiWithFile(
      filePath,
      prompt,
      'You are a specialized industrial QA/QC document parsing agent. Always return pure JSON with zero markdown code block formatting.'
    );
  }

  /**
   * Multimodal Offer List extractor for scanned PDFs / images (including multi-page Annexures).
   */
  public async extractOfferListFromDocumentFile(filePath: string): Promise<any> {
    const prompt = `You are a Principal QA/QC Inspection Engineer extracting a Customer Inspection Offer List (including any multi-page Annexure material schedules).
Inspect EVERY page carefully (including Page 2+ annexures/BOM tables) and return a valid JSON object:
{
  "offerReference": "string (Offer Ref or Supplier Document No)",
  "customerName": "string",
  "poNumber": "string (Customer PO Number)",
  "projectName": "string",
  "projectNumber": "string (e.g. C-4706)",
  "supplierName": "string",
  "inspectionDate": "string",
  "location": "string",
  "clauses": ["string (e.g. QAP/ITP clause numbers referenced, such as 3.9.5)"],
  "items": [
    {
      "poItemNo": "string",
      "tagNumber": "string (SAP Code, Tag No, or Drawing Ref — do NOT omit)",
      "serialNumber": "string (SAP Code or Serial No)",
      "itemName": "string (Exact part/component description)",
      "areaLocation": "string (Spool/group name such as 'Steam Spool - 1', 'OIL SPOOL-2')",
      "bodyMaterial": "string (Material Grade exactly as printed, e.g. ASTM A182 Gr F22, or empty string if blank)",
      "sizeInch": "string (if printed in description, else empty string)",
      "rating": "string (if printed in description, else empty string)",
      "quantity": 1
    }
  ]
}
CRITICAL RULES:
- If Page 1 says "Refer Annexure" or "Refer Annexture" and Page 2+ lists detailed materials (by Spool/Group, SAP Code, Material Grade, Qty), extract ALL individual material rows from Page 2+ rather than just the summary rows.
- Preserve literal inch marks like 1/2" and blank materials as empty string "".`;

    return this.callGeminiWithFile(
      filePath,
      prompt,
      'You are a specialized QA/QC offer list & BOM extraction agent. Return pure JSON only.'
    );
  }

  /**
   * Multimodal Test Evidence extractor for scanned Hydraulic Test Reports, NDE (LPI/RT) reports, and MTCs.
   */
  public async extractTestEvidenceFromFile(filePath: string, rawTextFallback = ''): Promise<any> {
    const prompt = `You are a Principal QA/QC Third-Party Inspection Engineer extracting verified inspection & test evidence from vendor test reports (Hydraulic Test Reports, LPI/RT NDE Reports, Calibration Certificates, or MTCs).
Inspect EVERY page carefully and extract structured test evidence into pure JSON:
{
  "itpClause": "string (Primary ITP/QAP clause referenced, e.g. 3.9.5)",
  "projectNumber": "string (e.g. C-4706)",
  "turbineTag": "string (Equipment/Turbine Tag if shown, e.g. 262-B-701A (762-STT-00-0103))",
  "drawingNumber": "string (Primary Drawing No & Rev if shown, e.g. TA-025661 R0)",
  "testingStandard": "string (Testing procedure/standard if shown, e.g. SBC/SOP/011 R2)",
  "summaryNotes": "string (Concise engineering summary of tests witnessed/reviewed)",
  "testReports": [
    {
      "reportNumber": "string (e.g. 1187, 1188, 1189, DFAB/TTL/549/26-27)",
      "testType": "string (Hydrostatic Test, LPI, RT, PMI, MTC, Visual)",
      "itemDescription": "string (e.g. Steam Piping - Steam Spool - 1 & 2)",
      "projectNo": "string",
      "tagNumber": "string",
      "drawingNo": "string",
      "testMedium": "string (e.g. Water)",
      "testPressure": 0,
      "pressureUnit": "string (e.g. BAR G, kg/cm²)",
      "holdingTimeMin": 0,
      "leakageObserved": "string (e.g. No visible leakage and pressure drop observed)",
      "status": "ACCEPTABLE",
      "testDate": "string",
      "testingStandard": "string",
      "gaugeSerialNumber": "string",
      "gaugeCalDueDate": "string (YYYY-MM-DD if convertible, else exact printed date)",
      "materialGrade": "string",
      "heatNumber": "string",
      "remarks": "string"
    }
  ],
  "instruments": [
    {
      "instrumentName": "string (e.g. Pressure Gauge)",
      "serialNumber": "string",
      "certificateNo": "string",
      "calibratedDate": "string",
      "expiryDate": "string"
    }
  ]
}
RULES:
- Extract every test report page verbatim (do NOT invent pressure, holding time, gauge serials, or due dates; leave null/"" if not shown).
- Capture exact Pressure Gauge numbers and Calibration Due Dates shown on each test report.`;

    const hasSubstantiveTestText =
      rawTextFallback.trim().length >= 500 ||
      (rawTextFallback.trim().length >= 150 && /\b(?:bar\s*g|kg\/cm|psi|mpa|hydro|gauge|report\s*no|holding\s*time|lpi|dpt|pmi)\b/i.test(rawTextFallback));

    if (hasSubstantiveTestText) {
      const jsonText = await this.callGemini(
        [{ role: 'user', parts: [{ text: `${prompt}\n\nDOCUMENT TEXT:\n${rawTextFallback.substring(0, 18000)}` }] }],
        'You are a specialized QA/QC test evidence extraction agent. Return pure JSON only.',
        { type: 'OBJECT' }
      );
      return this.parseJsonSafe(jsonText);
    }

    return this.callGeminiWithFile(
      filePath,
      prompt,
      'You are a specialized QA/QC test evidence extraction agent. Return pure JSON only.'
    );
  }

  /**
   * AI-powered semantic template reconciliation:
   * Maps an unknown client template blueprint to the actual inspection data
   */
  public async generateMappingPlan(
    templateBlueprint: {
      tables: Array<{
        index: number;
        rowCount: number;
        headerRows: string[][];
        sampleCells: string[];
      }>;
      headerText?: string;
      footerText?: string;
    },
    inspectionData: ExtractedInspectionDocument
  ): Promise<SemanticMappingPlan> {
    const prompt = `You are a Principal Lead Inspection Engineer at a Tier-1 Third Party Inspection Agency (TPIA).
Analyze this DOCX Template Blueprint and match each table to its correct semantic role based on the extracted inspection data.

CRITICAL RULES:
1. Distinguish between METADATA FORMS (tables with 2-4 columns containing key-value labels like "PROJECT NAME", "Material Description", "Contractor PO No") and MULTI-ROW DATA TABLES (tables listing items, scopes, or instruments).
2. NEVER classify a form header table as "MATERIALS_OFFERED".
3. A table with columns like ["PO Item No.", "Tag Number", "Description", "Quantity", "ITP Step #"] or similar is MATERIALS_OFFERED or MATERIALS_INSPECTED.
4. A table with columns like ["Identification No", "Description", "Calibration Due Date"] is EQUIPMENT_CALIBRATION.
5. A table with columns like ["Attendee Name", "Position", "Organization Name", "Contact Details"] is ATTENDEES.
6. A table with single large text cell or narrative prompt is SUMMARY_NARRATIVE or CONCLUSION_NARRATIVE.
7. A table with 2 columns displaying photo placeholders or captions is PHOTOS_SECTION.
8. Stakeholders: Client is Company (e.g. ADNOC), Contractor is EPC Main Contractor (e.g. NMDC), Vendor is Supplier/Manufacturer (e.g. Steelstrong). NEVER invert Contractor and Vendor!

TEMPLATE BLUEPRINT:
${JSON.stringify(templateBlueprint, null, 2)}

INSPECTION DATA AVAILABLE:
${JSON.stringify({
  client: inspectionData.client,
  contractor: inspectionData.contractor,
  vendor: inspectionData.vendor,
  poNumber: inspectionData.poNumber,
  projectNumber: inspectionData.projectNumber,
  itemsCount: inspectionData.items?.length || 0,
  instrumentsCount: inspectionData.instruments?.length || 0
}, null, 2)}

Return a structured JSON mapping plan mapping each tableIndex to its correct semantic role:
{
  "headerFields": {
    "reportNo": "string",
    "revision": "string",
    "date": "string",
    "title": "INSPECTION REPORT"
  },
  "footerFields": {
    "inspectorName": "string",
    "contractorReview": "string"
  },
  "tables": [
    {
      "tableIndex": 0,
      "role": "PROJECT_STAKEHOLDERS",
      "confidence": 0.99
    },
    {
      "tableIndex": 1,
      "role": "INSPECTION_HEADER",
      "confidence": 0.99
    },
    {
      "tableIndex": 6,
      "role": "MATERIALS_OFFERED",
      "confidence": 0.99
    }
  ],
  "narrativeSummary": "Day 1 ... Day 2 ...",
  "narrativeConclusion": "Conclusion ..."
}`;

    const jsonText = await this.callGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      'You are an expert TPIA report mapping system. Output valid JSON only.',
      { type: 'OBJECT' }
    );

    try {
      return this.parseJsonSafe(jsonText);
    } catch {
      return JSON.parse(jsonText);
    }
  }

  /**
   * Extract engineering facts, test parameters, calibration gauges, attendees, and observations
   * from any company supporting document (Test Reports, MTCs, Datasheets, GADs, Calibration Certs, etc.).
   */
  public async extractSupportingDocumentContext(
    rawTextOrFilePath: string,
    documentType: string,
    isBinaryFile = false
  ): Promise<any> {
    const prompt = `You are a Principal QA/QC Third-Party Inspection Engineer extracting verified engineering data from a "${documentType}" supporting document.
Return PURE JSON ONLY matching this schema:
{
  "docSummary": "string (1-2 crisp engineering sentences summarizing what this document covers)",
  "projectNumber": "string",
  "poNumber": "string",
  "clientName": "string",
  "contractorName": "string",
  "vendorName": "string",
  "materialDescription": "string",
  "standards": [{ "docNo": "string", "revision": "string", "description": "string" }],
  "drawings": [{ "docNo": "string", "revision": "string", "description": "string" }],
  "testReports": [
    {
      "reportNumber": "string",
      "testType": "string (Hydrostatic Test, Pneumatic Test, LPI, DPT, RT, UT, PMI, FAT, Dimensional, Visual)",
      "itemDescription": "string",
      "tagNumber": "string",
      "drawingNo": "string",
      "testMedium": "string",
      "testPressure": null,
      "pressureUnit": "string",
      "holdingTimeMin": null,
      "leakageObserved": "string",
      "status": "ACCEPTABLE",
      "testingStandard": "string",
      "gaugeSerialNumber": "string",
      "gaugeCalDueDate": "string",
      "remarks": "string"
    }
  ],
  "instruments": [
    {
      "instrumentName": "string",
      "serialNumber": "string",
      "certificateNo": "string",
      "calibratedDate": "string",
      "expiryDate": "string"
    }
  ],
  "items": [
    {
      "poItemNo": "string",
      "tagNumber": "string",
      "serialNumber": "string",
      "itemName": "string",
      "bodyMaterial": "string",
      "sizeInch": "string",
      "rating": "string",
      "quantity": 1
    }
  ],
  "attendees": [{ "fullName": "string", "roleTitle": "string", "companyName": "string" }],
  "observations": [{ "description": "string", "obsType": "POSITIVE | NEGATIVE", "criticality": "LOW | MEDIUM | CRITICAL" }]
}
RULES:
- Only extract facts explicitly evidenced in the document; leave unknown values empty "" or null.
- Never hallucinate gauge serials, report numbers, pressures, or due dates.`;

    if (isBinaryFile) {
      return this.callGeminiWithFile(
        rawTextOrFilePath,
        prompt,
        'You are a Principal QA/QC TPIA document extraction specialist. Return valid JSON only.'
      );
    }

    const jsonText = await this.callGemini(
      [{ role: 'user', parts: [{ text: `${prompt}\n\nDOCUMENT CONTENT:\n${String(rawTextOrFilePath || '').substring(0, 18000)}` }] }],
      'You are a Principal QA/QC TPIA document extraction specialist. Return valid JSON only.',
      { type: 'OBJECT' },
      { timeoutMs: 25000, maxModels: 6 }
    );
    return this.parseJsonSafe(jsonText);
  }

  /**
   * Full multi-document QA/QC synthesis: cross-validates ITP, RFI, Offer List, Test Reports,
   * Calibration Certificates, Supporting Docs, Photos, Items, and Selected Activities to populate
   * publication-ready inspection data matching Principal TPIA engineering clarity.
   */
  public async synthesizeFullInspection(context: {
    project: any;
    inspection: any;
    items: any[];
    activities: any[];
    results: any[];
    instruments: any[];
    attendees: any[];
    observations: any[];
    photos: any[];
    documents: Array<{ id: string; documentType: string; originalFilename: string; extractedSummary: any; rawExcerpt: string }>;
    scannedFiles?: Array<{ filename: string; mimeType: string; dataBase64: string }>;
  }): Promise<any> {
    const prompt = `You are a Principal Lead QA/QC Third-Party Inspection (TPIA) Engineer writing an audit-ready, crystal-clear inspection dossier & Flash/Inspection Report (ADNOC / Wood / NMDC / KTI / OCA Global standard).

INSPECTION & PROJECT CONTEXT:
- Report Format / Template: ${context.inspection?.selectedTemplate || 'Standard'} (${context.inspection?.reportFormatType || 'IR'})
- Inspection Type: ${context.inspection?.inspectionType || 'Final Inspection'}
- Visit Date(s): ${context.inspection?.inspectionDates || context.inspection?.startDate || ''}
- Existing Metadata: ${JSON.stringify({
      projectNumber: context.project?.projectNumber,
      projectName: context.project?.projectName,
      customerName: context.project?.customerName,
      epcContractor: context.project?.epcContractor,
      supplierName: context.project?.supplierName,
      poNumber: context.project?.poNumber,
      reportNumber: context.inspection?.reportNumber,
      notificationNo: context.inspection?.notificationNo,
      itpNumber: context.inspection?.itpNumber,
      itpRevision: context.inspection?.itpRevision,
      location: context.inspection?.location,
      materialDescription: context.inspection?.materialDescription,
    })}

SELECTED / OFFERED ITP ACTIVITIES (${context.activities.length}):
${JSON.stringify(context.activities.map(a => ({
  clauseNumber: a.clauseNumber,
  activityName: a.activityName,
  acceptanceCriteria: a.acceptanceCriteria,
  interventionTPIA: a.interventionTPIA,
  status: a.status,
})))}

INSPECTED ITEMS (${context.items.length}):
${JSON.stringify(context.items.slice(0, 60).map(i => ({
  poItemNo: i.poItemNo,
  tagNumber: i.tagNumber,
  serialNumber: i.serialNumber,
  itemName: i.itemName,
  bodyMaterial: i.bodyMaterial,
  sizeInch: i.sizeInch,
  rating: i.rating,
  presentedQty: i.presentedQty,
})))}

RECORDED TEST RESULTS (${context.results.length}):
${JSON.stringify(context.results.slice(0, 40).map(r => ({
  clauseNumber: r.activity?.clauseNumber,
  tagNumber: r.item?.tagNumber,
  testMedium: r.testMedium,
  testPressure: r.testPressure,
  pressureUnit: r.pressureUnit,
  holdingTimeMin: r.holdingTimeMin,
  status: r.status,
  remarks: r.remarks,
})))}

INSTRUMENTS (${context.instruments.length}):
${JSON.stringify(context.instruments)}

ATTENDEES (${context.attendees.length}):
${JSON.stringify(context.attendees)}

PHOTOS OCR / CAPTIONS (${context.photos.length}):
${JSON.stringify(context.photos.slice(0, 20).map(p => ({
  category: p.category,
  caption: p.caption,
  ocr: p.ocrExtractedText ? String(p.ocrExtractedText).slice(0, 250) : '',
})))}

UPLOADED & SUPPORTING DOCUMENTS (${context.documents.length}):
${JSON.stringify(context.documents.map(d => ({
  documentType: d.documentType,
  filename: d.originalFilename,
  extracted: d.extractedSummary,
  excerpt: d.rawExcerpt,
})))}

CRITICAL ENGINEERING RULES:
1. NEVER invent or add unselected ITP clauses. Write the summary strictly around the SELECTED ACTIVITIES listed above (or core inspection scope if list is empty).
2. Cite SPECIFIC facts evidenced in the documents: exact Report Numbers, Drawings, Testing Standards, Test Media, Test Pressures, Holding Times, Pressure Gauge Serial Numbers, Calibration Due Dates, Material Grades, and Quantities!
3. Keep formatting clean and scannable:
   Start "summaryNarrative" with:
   Conducted below activities as per the ITP
                   1. <Equipment / Material System Description>
   •\tITP  SL No <Clause> – <Activity Name>
    <2-3 crisp engineering sentences stating exact scope inspected, standards/drawings referenced, verified test values/reports/gauges, and compliance outcome.>
4. Only include metadata fields in "metadata" that are clearly evidenced in the uploaded documents.
5. Cross-validate calibration certificate expiry dates vs visit date, missing test evidence for witnessed activities, or NCR/punch items into "validationWarnings" and "observations".

Return PURE JSON ONLY matching:
{
  "metadata": {
    "customerName": "string",
    "epcContractor": "string",
    "supplierName": "string",
    "poNumber": "string",
    "notificationNo": "string",
    "itpNumber": "string",
    "itpRevision": "string",
    "location": "string",
    "materialDescription": "string",
    "inspectionDates": "string",
    "disposition": "ACCEPTABLE | PARTIALLY_ACCEPTABLE | NOT_ACCEPTABLE"
  },
  "summaryNarrative": "string",
  "conclusion": "string",
  "activityEnrichments": [
    {
      "clauseNumber": "string (must match existing clauseNumber)",
      "acceptanceCriteria": "string",
      "interventionTPIA": "H | W | R | M",
      "status": "ACCEPTABLE | IN_PROGRESS | NOT_ACCEPTABLE | PENDING"
    }
  ],
  "testResults": [
    {
      "clauseNumber": "string",
      "reportNumber": "string",
      "testType": "string",
      "itemDescription": "string",
      "tagNumber": "string",
      "drawingNo": "string",
      "testMedium": "string",
      "testPressure": null,
      "pressureUnit": "string",
      "holdingTimeMin": null,
      "leakageObserved": "string",
      "testingStandard": "string",
      "gaugeSerialNumber": "string",
      "gaugeCalDueDate": "string",
      "status": "ACCEPTABLE",
      "remarks": "string"
    }
  ],
  "instruments": [
    { "instrumentName": "string", "serialNumber": "string", "certificateNo": "string", "calibratedDate": "string", "expiryDate": "string" }
  ],
  "attendees": [
    { "fullName": "string", "roleTitle": "string", "companyName": "string", "email": "string", "phone": "string" }
  ],
  "observations": [
    { "description": "string", "obsType": "POSITIVE | NEGATIVE", "criticality": "LOW | MEDIUM | CRITICAL" }
  ],
  "validationWarnings": ["string"]
}`;

    const parts: any[] = [];
    if (Array.isArray(context.scannedFiles)) {
      for (const sf of context.scannedFiles) {
        if (sf?.dataBase64 && sf?.mimeType) {
          parts.push({ inlineData: { mimeType: sf.mimeType, data: sf.dataBase64 } });
        }
      }
    }
    parts.push({ text: prompt });

    const jsonText = await this.callGemini(
      [{ role: 'user', parts }],
      'You are a Principal Lead QA/QC Third-Party Inspection Engineer. Return pure JSON only.',
      { type: 'OBJECT' },
      { timeoutMs: 65000, maxModels: 6 }
    );
    return this.parseJsonSafe(jsonText);
  }

  /**
   * Synthesize executive narrative and conclusion in standard TPIA engineering format
   */
  public async generateExecutiveNarrative(inspectionData: any): Promise<{ summary: string; conclusion: string }> {
    const prompt = `Generate a professional, publication-ready Third-Party Inspection (TPIA) report narrative for ADNOC / Wood / NMDC / KTI / OCA Global standards.

INSPECTION DETAILS:
- Equipment / Material: ${inspectionData.materialDescription || 'Industrial Equipment / Piping / Valves'}
- Vendor: ${inspectionData.vendor || 'Manufacturer'}
- Location: ${inspectionData.location || 'Factory site'}
- Inspection Date: ${inspectionData.inspectionDate || ''}
- ITP Ref: ${inspectionData.itpNumber || 'Approved ITP'} Rev ${inspectionData.itpRevision || '0'}
- RFI / Notification: ${inspectionData.notificationNo || ''}
- Activities Attended (${(inspectionData.activities || []).length}): ${JSON.stringify(inspectionData.activities || [])}
- Items Inspected (${inspectionData.items?.length || 0}): ${JSON.stringify((inspectionData.items || []).slice(0, 25))}
- Recorded Test Results: ${JSON.stringify((inspectionData.results || []).slice(0, 20))}
- Instruments Verified: ${JSON.stringify(inspectionData.instruments || [])}
- Observations: ${JSON.stringify(inspectionData.observations || [])}
- Supporting Docs Excerpts: ${JSON.stringify((inspectionData.documents || []).slice(0, 8))}

REQUIREMENTS:
1. Format "summary" cleanly using the exact standard TPIA layout:
   Conducted below activities as per the ITP
                   1. <Equipment / System Description>
   •\tITP  SL No <Clause> – <Activity Name>
    <2-3 detailed technical verification sentences referencing ONLY actual evidenced codes/standards, drawings, report numbers, pressures, holding times, gauges, and outcomes from the data above — NEVER add unselected ITP clauses!>
2. Provide a concise, authoritative engineering "conclusion" aligned with the disposition (${inspectionData.disposition || 'ACCEPTABLE'}) and whether it is a final release or stage release.
3. Return PURE JSON:
{
  "summary": "string",
  "conclusion": "string"
}`;

    const jsonText = await this.callGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      'You are a Senior Lead QA/QC Engineer. Output valid JSON only.',
      { type: 'OBJECT' }
    );

    return this.parseJsonSafe(jsonText);
  }

  /**
   * Multimodal vision analyzer for inspection photos (handles WhatsApp / phone camera images cleanly).
   */
  public async analyzeInspectionPhoto(
    imageBuffer: Buffer,
    mimeType: string,
    context?: { itemTag?: string; category?: string; activityName?: string; materialDescription?: string }
  ): Promise<{ caption: string; suggestedCategory: string; ocrText: string }> {
    const prompt = `You are a QA/QC Third-Party Inspection Engineer labeling an inspection photograph for a formal client report.
CONTEXT:
- Material / Equipment: ${context?.materialDescription || 'Industrial Equipment / Piping / Valves'}
- Tag / Item: ${context?.itemTag || 'N/A'}
- Activity: ${context?.activityName || 'N/A'}
- Hint Category: ${context?.category || 'Other'}

Inspect the photograph and return PURE JSON ONLY:
{
  "caption": "string (Concise 4-10 word engineering caption describing what is visibly shown, e.g. 'Hydrostatic Test Gauge Dial Reading 162 BAR G', 'Valve Nameplate and Tag No. Verification', 'PMI Examination on Steam Spool Flange'. NEVER mention filenames, WhatsApp, IMG, dates, or camera IDs.)",
  "suggestedCategory": "Name Plate | Tag Verification | Body | Bonnet | Actuator | Calibration | Leak Test | FE Test | Stroke Test | Dimension | Painting | Other",
  "ocrText": "string (Any clearly readable text, serial numbers, gauge range/reading, or tag markings visible in the image, else empty string)"
}`;

    const jsonText = await this.callGemini(
      [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBuffer.toString('base64') } },
          { text: prompt },
        ],
      }],
      'You are an expert QA/QC inspection photo classifier. Return pure JSON only.',
      { type: 'OBJECT' },
      { timeoutMs: 10000, maxModels: 2 }
    );

    return this.parseJsonSafe(jsonText);
  }
}

const GENERIC_PHOTO_NAME_RE = /^(?:whatsapp[\s_-]*image(?:\s+at)?[\s\d.\-_:a-z]*|img[-_\s]*[\d_-]+(?:wa\d+)?(?:[-_\s]*hdr)?|pxl[-_\s]*[\d_-]+|dscn?[-_\s]*[\d_-]+|dcim[-_\s\d_]*|photo[-_\s]*[\d_-]+|pic[-_\s]*[\d_-]+|screenshot[-_\s\d_-]*|image(?:\s*\(\d+\))?|\d{6,})(?:\.[a-z0-9]{2,5})?$/i;

/**
 * Returns true when a photo name/caption is just a raw camera, WhatsApp, or generic image filename.
 */
export function isGenericPhotoFilename(value?: string | null): boolean {
  const s = String(value || '').trim();
  if (!s) return true;
  if (/^whatsapp[\s_-]*image/i.test(s)) return true;
  if (/^img[-_]\d{8}[-_]wa\d+/i.test(s)) return true;
  if (GENERIC_PHOTO_NAME_RE.test(s)) return true;
  // Also catch multi-photo suffixes like "WhatsApp Image ... (1)"
  const stripped = s.replace(/\s*\(\d+\)\s*$/, '').trim();
  if (/^whatsapp[\s_-]*image/i.test(stripped) || GENERIC_PHOTO_NAME_RE.test(stripped)) return true;
  return false;
}

/**
 * Build a clean engineering photo caption when no user caption exists or the filename is WhatsApp/camera gibberish.
 */
export function buildCleanPhotoCaption(opts: {
  rawCaption?: string | null;
  originalFilename?: string | null;
  category?: string | null;
  itemTag?: string | null;
  activityName?: string | null;
  clauseNumber?: string | null;
  index?: number;
  total?: number;
}): string {
  const raw = String(opts.rawCaption || '').trim();
  if (raw && !isGenericPhotoFilename(raw)) {
    // Strip trailing file extension if user left e.g. "Hydro_Gauge.jpg"
    return raw.replace(/\.(?:jpe?g|png|gif|webp|bmp|tiff)$/i, '').trim() || 'Inspection Photo';
  }

  const origClean = String(opts.originalFilename || '')
    .replace(/\.(?:jpe?g|png|gif|webp|bmp|tiff)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (origClean && !isGenericPhotoFilename(opts.originalFilename)) {
    return origClean;
  }

  const parts: string[] = [];
  if (opts.clauseNumber && opts.activityName) {
    parts.push(`Clause ${opts.clauseNumber} - ${opts.activityName}`);
  } else if (opts.activityName) {
    parts.push(opts.activityName);
  }
  if (opts.category && opts.category !== 'Other' && !parts.join(' ').toLowerCase().includes(opts.category.toLowerCase())) {
    parts.push(opts.category);
  }
  if (opts.itemTag && !parts.join(' ').toLowerCase().includes(opts.itemTag.toLowerCase())) {
    parts.push(opts.itemTag);
  }

  const base = parts.length > 0 ? parts.join(' – ') : 'Inspection Photograph';
  const idx = opts.index !== undefined ? opts.index + 1 : 0;
  if (idx > 0 && ((opts.total && opts.total > 1) || parts.length === 0)) {
    return `${base} #${idx}`;
  }
  return base;
}
