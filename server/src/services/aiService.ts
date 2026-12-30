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

  private isEnabled(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Raw call to Google Gemini GenerateContent API with stable model preference,
   * schema-safe fallback (excluding Gemma when JSON schema / systemInstruction is active),
   * and bounded exponential backoff on transient 429/503 responses.
   */
  public async callGemini(contents: any[], systemInstruction?: string, responseSchema?: any): Promise<any> {
    if (!this.isEnabled()) {
      throw new Error('GEMINI_API_KEY is not configured.');
    }

    const requiresStrictJson = Boolean(responseSchema || systemInstruction);
    const stableGeminiModels = [
      this.model,
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash',
      'gemini-flash-latest',
    ];
    const candidateModels = Array.from(new Set(
      requiresStrictJson
        ? stableGeminiModels.filter(m => m && !/^gemma/i.test(m))
        : [...stableGeminiModels, 'gemma-3-27b-it']
    ));
    let lastError: Error | null = null;

    for (const modelToTry of candidateModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelToTry}:generateContent?key=${this.apiKey}`;
      const body: any = { contents };
      if (systemInstruction) {
        body.systemInstruction = { parts: [{ text: systemInstruction }] };
      }
      const generationConfig: any = { temperature: 0.05 };
      if (responseSchema && responseSchema.properties) {
        generationConfig.responseMimeType = 'application/json';
        generationConfig.responseSchema = responseSchema;
      } else if (responseSchema) {
        generationConfig.responseMimeType = 'application/json';
      }
      body.generationConfig = generationConfig;

      // Retry transient 429 / 503 up to 2 times with short backoff before failing over to next model
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });

          if (!res.ok) {
            const errText = await res.text();
            if ((res.status === 429 || res.status === 503) && attempt === 0) {
              console.warn(`Model ${modelToTry} returned ${res.status}, backing off before retry...`);
              lastError = new Error(`Gemini API Error (${res.status}): ${errText}`);
              await this.sleep(650);
              continue;
            }
            if (res.status === 503 || res.status === 404 || res.status === 429) {
              console.warn(`Model ${modelToTry} returned ${res.status}, trying fallback model...`);
              lastError = new Error(`Gemini API Error (${res.status}): ${errText}`);
              break;
            }
            throw new Error(`Gemini API Error (${res.status}): ${errText}`);
          }

          const data: any = await res.json();
          const candidate = data.candidates?.[0];
          const text = candidate?.content?.parts?.[0]?.text;
          if (!text) {
            throw new Error('Gemini API returned empty response.');
          }
          return text;
        } catch (err: any) {
          lastError = err;
          if (attempt === 0 && /fetch|network|timeout|ECONNRESET|ETIMEDOUT/i.test(err?.message || '')) {
            await this.sleep(500);
            continue;
          }
          break;
        }
      }
    }

    throw lastError || new Error('All Gemini model candidates failed.');
  }

  /**
   * High-accuracy text-based AI document extraction for RFI, ITP, and supporting test/calibration documents.
   * Captures up to 35k chars (head + tail for long docs) for consistent multi-page extraction.
   */
  public async extractFromText(rawText: string, documentType: string): Promise<ExtractedInspectionDocument> {
    const cleanText = String(rawText || '');
    const cleanSample = cleanText.length <= 35000
      ? cleanText
      : `${cleanText.substring(0, 24000)}\n\n...[TRUNCATED MIDDLE]...\n\n${cleanText.substring(cleanText.length - 10000)}`;

    const isRfi = documentType === 'RFI';
    const isItp = documentType === 'ITP';

    const prompt = isRfi
      ? `You are a Principal QA/QC Third-Party Inspection Engineer analyzing a Request For Inspection (RFI) / Inspection Notification document.
Extract all structured data into a valid JSON object matching this schema:
{
  "rfiNumber": "string (Official RFI or Inspection Notification number, e.g. P5-DBN-608200-PAB198-FSL-0086, RFI-P30350-..., NOI-...)",
  "client": "string (Operating Company / Client named in the Notification verbatim e.g. ADNOC GAS, ADNOC OFFSHORE, Takreer — empty if absent)",
  "contractor": "string (EPC Contractor e.g. CPECC, NMDC, NPCC, Archirodon)",
  "inspectionAgency": "string (Third-party Inspection Agency / TPI body named in this Notification call e.g. KTI, TUV, SGS, BV, OCA Global — empty string if not stated)",
  "vendor": "string (Manufacturer / Supplier ONLY — never return '& Location' or form labels)",
  "subVendor": "string (Sub-vendor or test laboratory name if listed, otherwise empty string)",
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
      "description": "string (Full verbatim item description including dimensions e.g. OD x ID x Length, size, rating, material grade — never summarize to one word)",
      "quantity": "number or string"
    }
  ]
}

CRITICAL INSTRUCTIONS FOR ACTIVITIES:
- Extract EVERY SINGLE activity listed under "Scope of Inspection", "Inspection Activities", or "Stage of Inspection".
- If multiple activities are mentioned (for example, "Positive Material Identification on casing, pipe material including welds" AND "Residual magnetism check"), extract EACH as a separate object in the activities array!
- If an activity does not have a formal ITP clause number in the RFI, do NOT omit it. Provide sequential numbering (1, 2, 3...) or bullet identifiers.

DOCUMENT TEXT:
${cleanSample}`
      : isItp
        ? `You are a Principal QA/QC Third-Party Inspection Engineer analyzing an Inspection and Test Plan (ITP).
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
${cleanSample}`
        : `You are a Principal QA/QC Third-Party Inspection Engineer analyzing a supporting technical document (Type: ${documentType} — e.g. Lab Test Report, Hydrotest Report, PMI/NDT Report, Material Certificate, or Calibration Certificate).
Extract ONLY factual data explicitly stated in the text into a valid JSON object matching this schema:
{
  "subVendor": "string (Testing laboratory, calibration agency, or sub-supplier name if stated, else empty string)",
  "vendor": "string (Main vendor/manufacturer if stated, else empty string)",
  "poNumber": "string (PO / Order number if stated)",
  "standards": [
    {
      "docNo": "string (Test standard or procedure code e.g. ASTM G28 Method A, ASTM A182, ASME Sec V)",
      "revision": "string",
      "description": "string"
    }
  ],
  "instruments": [
    {
      "instrumentName": "string (e.g. Digital Weighing Balance, Metallurgical Microscope, Pressure Gauge)",
      "serialNumber": "string (Exact Serial No. / Asset ID e.g. VI-E1-ME-001, 2100082, PG-01)",
      "certificateNo": "string (Calibration certificate no. if listed)",
      "expiryDate": "string (Calibration due / valid up to date if listed)"
    }
  ],
  "items": [
    {
      "itemNo": "string",
      "tagNo": "string (Tag No., Heat No., or Specimen ID)",
      "description": "string (Full component, dimensions OD x ID x Length, material grade, or test specimen description verbatim)",
      "quantity": "number or string"
    }
  ],
  "findings": [
    "string (Exact measured result / acceptance comparison e.g. 'IGC ASTM G28 Method A: Weight loss 0.0011 g, corrosion rate 0.20 mpy against max 1.50 mpy limit — Acceptable')"
  ],
  "summaryNarrative": "string (Concise 1-2 sentence technical summary of test/calibration findings)"
}

DOCUMENT TEXT:
${cleanSample}`;

    const jsonText = await this.callGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      'You are a specialized industrial QA/QC engineering document parsing agent. Always return pure JSON only.',
      { type: 'OBJECT' }
    );

    try {
      const cleanJson = jsonText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      return JSON.parse(cleanJson);
    } catch {
      return JSON.parse(jsonText);
    }
  }

  /**
   * Multimodal document parsing: ingest PDF or image and extract full inspection schema
   */
  public async extractFromDocumentFile(filePath: string, documentType: string): Promise<ExtractedInspectionDocument> {
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    const buffer = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = ext === '.pdf' ? 'application/pdf' : (ext === '.png' ? 'image/png' : 'image/jpeg');
    const base64Data = buffer.toString('base64');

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

    const parts = [
      {
        inlineData: {
          mimeType,
          data: base64Data
        }
      },
      {
        text: prompt
      }
    ];

    const jsonText = await this.callGemini(
      [{ role: 'user', parts }],
      'You are a specialized industrial QA/QC document parsing agent. Always return pure JSON with zero markdown code block formatting.',
      { type: 'OBJECT' }
    );

    try {
      const cleanJson = jsonText.replace(/^```json\s*/, '').replace(/```\s*$/, '').trim();
      return JSON.parse(cleanJson);
    } catch {
      return JSON.parse(jsonText);
    }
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
      const cleanJson = jsonText.replace(/^```json\s*/, '').replace(/```\s*$/, '').trim();
      return JSON.parse(cleanJson);
    } catch {
      return JSON.parse(jsonText);
    }
  }

  /**
   * Synthesize executive narrative and conclusion in standard TPIA engineering format
   */
  public async generateExecutiveNarrative(inspectionData: any): Promise<{ summary: string; conclusion: string }> {
    const prompt = `Generate a professional, publication-ready Third-Party Inspection (TPIA) report narrative for ADNOC / Intertek / NMDC standards.

INSPECTION DETAILS:
- Vendor: ${inspectionData.vendor || 'Manufacturer'}
- Location: ${inspectionData.location || 'Factory site'}
- Inspection Date: ${inspectionData.inspectionDate || '12/10/2026'}
- ITP Ref: ${inspectionData.itpNumber || 'Approved ITP'} Rev ${inspectionData.itpRevision || '0'}
- Activities Attended: ${JSON.stringify(inspectionData.activities || ['Positive Material Identification (PMI)', 'Visual and Dimensional inspection'])}
- Items Tested: ${inspectionData.items?.length || 0} items (Valve balls, valve seats, inserts)
- Results: All items met project specifications and acceptance criteria with zero deviations.

REQUIREMENTS:
1. Provide a "summary" structured chronologically by Day / Stage (e.g. Day 1: PMI test as per ITP Clause; Day 2: Visual and Dimensional inspection as per ITP Clause).
2. Provide a concise, rigorous engineering "conclusion" confirming acceptance against specified ITP clauses.
3. Return JSON:
{
  "summary": "string",
  "conclusion": "string"
}`;

    const jsonText = await this.callGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      'You are a Senior Lead QA/QC Engineer. Output valid JSON only.',
      { type: 'OBJECT' }
    );

    try {
      const cleanJson = jsonText.replace(/^```json\s*/, '').replace(/```\s*$/, '').trim();
      return JSON.parse(cleanJson);
    } catch {
      return JSON.parse(jsonText);
    }
  }
}

const GENERIC_PHOTO_NAME_RE =
  /^(?:whatsapp[\s_-]*image(?:\s+at)?[\s\d.\-_:a-z]*|img[-_\s]*[\d_-]+(?:wa\d+)?(?:[-_\s]*hdr)?|pxl[-_\s]*[\d_-]+|dscn?[-_\s]*[\d_-]+|dcim[-_\s\d_]*|photo[-_\s]*[\d_-]+|pic[-_\s]*[\d_-]+|screenshot[-_\s\d_-]*|image(?:\s*\(\d+\))?|\d{6,})(?:\.[a-z0-9]{2,5})?$/i;

/**
 * Returns true when a photo name/caption is just a raw camera, WhatsApp, or generic image filename.
 */
export function isGenericPhotoFilename(value?: string | null): boolean {
  const s = String(value || '').trim();
  if (!s) return true;
  if (/^whatsapp[\s_-]*image/i.test(s)) return true;
  if (/^img[-_]\d{8}[-_]wa\d+/i.test(s)) return true;
  if (GENERIC_PHOTO_NAME_RE.test(s)) return true;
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
