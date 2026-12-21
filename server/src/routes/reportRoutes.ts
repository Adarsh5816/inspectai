import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import JSZip from 'jszip';
import { ReportService } from '../services/reportService';
import { AccessControlService } from '../services/accessControlService';
import prisma from '../db/prisma';
import { CleanupService } from '../services/cleanupService';
import { buildCleanPhotoCaption } from '../services/aiService';

const router = Router();
const reportService = new ReportService();

async function recordExportAndClean(inspectionId: string, keepReportPath?: string): Promise<void> {
  try {
    const now = new Date();
    const retentionExpiryDate = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000); // 5 days retention for supporting documents
    await prisma.inspection.update({
      where: { id: inspectionId },
      data: {
        exportedAt: now,
        retentionExpiryDate,
        isPurged: false,
      },
    });
    await CleanupService.cleanOnExport(inspectionId, keepReportPath);
  } catch (retErr) {
    console.warn('Could not record export retention / cleanup:', retErr);
  }
}

const TEMPLATES_DIR = process.env.TEMPLATES_DIR || path.resolve(__dirname, '../../../templates');
if (!fs.existsSync(TEMPLATES_DIR)) fs.mkdirSync(TEMPLATES_DIR, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: TEMPLATES_DIR,
    filename: (_, file, cb) => cb(null, file.originalname),
  }),
  fileFilter: (_, file, cb) => {
    const lower = file.originalname.toLowerCase();
    cb(null, lower.endsWith('.docx') || lower.endsWith('.doc'));
  },
});

// Generate report with optional template selection
router.post('/generate/:inspectionId', async (req, res) => {
  try {
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, req.params.inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied: You do not have permission to generate reports for this inspection.' });
      }
    }

    const { templateName, format, preview } = req.body || {};
    const isPreview = Boolean(preview || req.query.preview === 'true');
    const isPdf = format === 'pdf' || req.query.format === 'pdf';
    const docPath = await reportService.generateReport(req.params.inspectionId, templateName);
    const resolution = reportService.getLastResolution();

    // Attach diagnostic template resolution headers for client & preview visibility
    if (resolution) {
      res.setHeader('X-Template-Requested', encodeURIComponent(resolution.requestedName));
      res.setHeader('X-Template-Resolved', encodeURIComponent(resolution.resolvedName));
      res.setHeader('X-Template-Fallback', resolution.fallbackUsed ? 'true' : 'false');
      res.setHeader('X-Template-Resolution-Method', resolution.resolutionMethod);
      if (resolution.fallbackReason) {
        res.setHeader('X-Template-Fallback-Reason', encodeURIComponent(resolution.fallbackReason));
      }
      res.setHeader('Access-Control-Expose-Headers', 'X-Template-Requested, X-Template-Resolved, X-Template-Fallback, X-Template-Fallback-Reason, X-Template-Resolution-Method');
    }

    // Always clean superseded report files on disk; activate 5-day post-export purge only on actual export/download (not preview)
    if (isPreview) {
      await CleanupService.cleanOnExport(req.params.inspectionId, docPath);
    } else {
      await recordExportAndClean(req.params.inspectionId, docPath);
    }

    if (isPdf) {
      const pdfPath = await reportService.convertToPdf(docPath);
      const filename = path.basename(pdfPath);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.download(pdfPath, filename, () => {
        try {
          if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
        } catch {}
      });
    }

    // Modern standard Word format (.docx) compatible with all devices
    const filename = path.basename(docPath);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.download(docPath, filename);
  } catch (error: any) {
    console.error('Report generation error:', error);
    res.status(500).json({ error: error.message || 'Failed to generate report' });
  }
});

// Mark cached-preview export and trigger superseded file cleanup + 5-day retention
router.post('/mark-exported/:inspectionId', async (req, res) => {
  try {
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, req.params.inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    await recordExportAndClean(req.params.inspectionId);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to record export' });
  }
});

// Generate KTI Timesheet (TS) for an inspection
router.post('/generate-timesheet/:inspectionId', async (req, res) => {
  try {
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, req.params.inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied: You do not have permission to generate a timesheet for this inspection.' });
      }
    }

    const { templateName, format, timesheetData } = req.body || {};
    if (timesheetData && typeof timesheetData === 'object') {
      reportService.saveTimesheetData(req.params.inspectionId, timesheetData);
    }

    const isPdf = format === 'pdf' || req.query.format === 'pdf';
    const docPath = await reportService.generateTimesheet(req.params.inspectionId, { templateName, timesheetData });

    await recordExportAndClean(req.params.inspectionId);

    if (isPdf) {
      const pdfPath = await reportService.convertToPdf(docPath);
      const filename = path.basename(pdfPath);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.download(pdfPath, filename, () => {
        try {
          if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
        } catch {}
      });
    }

    const filename = path.basename(docPath);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.download(docPath, filename, () => {
      try {
        if (fs.existsSync(docPath)) fs.unlinkSync(docPath);
      } catch {}
    });
  } catch (error: any) {
    console.error('Timesheet generation error:', error);
    res.status(500).json({ error: error.message || 'Failed to generate KTI Timesheet' });
  }
});

// Get report generation & template resolution logs
router.get('/logs', async (req, res) => {
  try {
    const inspectionId = req.query.inspectionId as string;
    const limit = parseInt(req.query.limit as string) || 100;
    const logs = await reportService.getGenerationLogs(inspectionId, limit);
    res.json(logs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Diagnostic endpoint: Check what file is picked for an inspection's template
router.get('/template-status/:inspectionId', async (req, res) => {
  try {
    const inspection = await prisma.inspection.findUnique({
      where: { id: req.params.inspectionId },
      include: {
        documents: true,
        project: true,
      },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const requestedName = (req.query.templateName as string) || inspection.selectedTemplate || 'master-template.docx';
    const resolution = await reportService.resolveTemplateWithDiagnostics(requestedName, inspection);
    const allTemplates = await reportService.getTemplates();

    res.json({
      inspectionId: inspection.id,
      reportNumber: inspection.reportNumber,
      selectedTemplate: inspection.selectedTemplate,
      reportFormatType: inspection.reportFormatType,
      requestedName,
      resolution,
      availableTemplatesCount: allTemplates.length,
      inspectionDocuments: inspection.documents
        .filter(d => d.originalFilename.toLowerCase().endsWith('.docx') || d.originalFilename.toLowerCase().endsWith('.doc') || d.documentType === 'INSPECTION_REPORT')
        .map(d => ({ id: d.id, name: d.originalFilename, type: d.documentType, size: d.fileSizeBytes })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Set an uploaded inspection document as the active format template
router.post('/use-document-as-template/:inspectionId/:documentId', async (req, res) => {
  try {
    const result = await reportService.useDocumentAsTemplate(req.params.inspectionId, req.params.documentId);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// List available templates (optionally filtered by ?type=IR, ?type=FR, or ?type=TS)
router.get('/templates', async (req, res) => {
  try {
    const templates = await reportService.getTemplates();
    const typeFilter = req.query.type as string;
    if (typeFilter && ['IR', 'FR', 'TS'].includes(typeFilter.toUpperCase())) {
      return res.json(templates.filter(t => t.type === typeFilter.toUpperCase()));
    }
    res.json(templates);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update a template's category ('IR', 'FR', or 'TS')
router.put('/templates/:name/category', async (req, res) => {
  try {
    const { name } = req.params;
    const { type } = req.body;
    if (type !== 'IR' && type !== 'FR' && type !== 'TS') {
      return res.status(400).json({ error: 'Type must be "IR", "FR", or "TS"' });
    }
    await reportService.updateTemplateCategory(name, type);
    res.json({ success: true, message: `Template ${name} updated to ${type}` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Upload a new template with optional formatType ('IR', 'FR', or 'TS')
router.post('/templates/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No .docx or .doc file provided' });
    const rawType = String(req.body.formatType || 'IR').toUpperCase();
    const formatType = (rawType === 'FR' ? 'FR' : rawType === 'TS' ? 'TS' : 'IR') as 'IR' | 'FR' | 'TS';
    let finalFileName = req.file.originalname;

    // If file is uploaded as .doc, check if it's already an OpenXML file (starts with PK) or binary .doc
    if (req.file.originalname.toLowerCase().endsWith('.doc')) {
      const buffer = fs.readFileSync(req.file.path);
      const docxPath = req.file.path.replace(/\.doc$/i, '.docx');
      if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
        fs.copyFileSync(req.file.path, docxPath);
        finalFileName = path.basename(docxPath);
        await reportService.updateTemplateCategory(finalFileName, formatType);
      } else {
        // Binary .doc: convert using Word COM via powershell if on windows
        try {
          const psScript = path.resolve(__dirname, '../../../convert_doc.ps1');
          if (fs.existsSync(psScript) && process.platform === 'win32') {
            const { execSync } = require('child_process');
            execSync(`powershell -ExecutionPolicy Bypass -File "${psScript}" -InputPath "${req.file.path}" -OutputPath "${docxPath}"`, { timeout: 30000 });
            if (fs.existsSync(docxPath)) {
              finalFileName = path.basename(docxPath);
              await reportService.updateTemplateCategory(finalFileName, formatType);
            }
          }
        } catch (convErr) {
          console.warn('Could not auto-convert .doc to .docx:', convErr);
        }
      }
    }

    await reportService.updateTemplateCategory(finalFileName, formatType);
    res.json({
      name: finalFileName,
      originalName: req.file.originalname,
      path: req.file.path,
      size: req.file.size,
      type: formatType,
      message: `Template "${finalFileName}" uploaded successfully into ${formatType === 'IR' ? 'Inspection Report (IR)' : 'Final Report (FR)'} category.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Rename a template (display name and optionally file name)
router.put('/templates/:name/rename', async (req, res) => {
  try {
    const { name } = req.params;
    const { displayName, newFileName } = req.body;
    if (!displayName || !displayName.trim()) {
      return res.status(400).json({ error: 'Display name is required' });
    }
    const result = await reportService.renameTemplate(name, displayName, newFileName);
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Manual trigger for ephemeral storage cleanup (admin only or system check)
router.post('/cleanup', async (req, res) => {
  try {
    const result = await CleanupService.runCleanup();
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Download organized folder package (.zip dump) grouping KTI Docs, ITP/RFI, Offer Lists, Supporting Docs, Reports & Photos
router.get('/export-package/:inspectionId', async (req, res) => {
  try {
    const inspectionId = req.params.inspectionId;
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied: You do not have permission to export this inspection package.' });
      }
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        project: { include: { documents: true } },
        inspector: true,
        rfiDocument: true,
        itpDocument: true,
        offerDocument: true,
        documents: true,
        items: true,
        activities: true,
        results: true,
        instruments: true,
        photos: {
          orderBy: { sortOrder: 'asc' },
          select: { id: true, storageKey: true, originalFilename: true, category: true, caption: true },
        },
        reports: { orderBy: { generatedAt: 'desc' }, take: 5 },
      },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const pkgZip = new JSZip();
    const safeName = (s: string) => String(s || 'file').replace(/[^A-Za-z0-9._\-() ]/g, '_').trim() || 'file';
    const safeReportNo = safeName(inspection.reportNumber || inspection.id);
    const manifestLines: string[] = [
      `INSPECTAI ORGANIZED INSPECTION PACKAGE`,
      `====================================`,
      `Report No: ${inspection.reportNumber || 'N/A'}`,
      `Project: ${inspection.project?.projectNumber || ''} - ${inspection.project?.projectName || ''}`,
      `Customer: ${inspection.project?.customerName || 'N/A'}`,
      `Supplier/Vendor: ${inspection.project?.supplierName || 'N/A'}`,
      `PO Number: ${inspection.project?.poNumber || 'N/A'}`,
      `Inspector: ${inspection.inspector?.fullName || 'N/A'} (${inspection.inspector?.organization || 'Inspection Agency'})`,
      `Exported At: ${new Date().toISOString()}`,
      ``,
      `Folder Contents:`,
    ];

    const seenDocIds = new Set<string>();
    const allDocs: any[] = [];
    for (const d of [
      inspection.itpDocument,
      inspection.rfiDocument,
      inspection.offerDocument,
      ...(inspection.documents || []),
      ...(inspection.project?.documents || []),
    ]) {
      if (d && !seenDocIds.has(d.id)) {
        seenDocIds.add(d.id);
        allDocs.push(d);
      }
    }

    const resolveDocFile = (storageKey?: string | null) => {
      if (!storageKey) return null;
      const abs = path.resolve(storageKey);
      if (fs.existsSync(abs)) return abs;
      const storageRoot = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');
      const cand = path.join(storageRoot, 'documents', path.basename(storageKey));
      return fs.existsSync(cand) ? cand : null;
    };

    const usedPaths = new Set<string>();
    const addToFolder = (folder: string, filename: string, content: Buffer) => {
      let target = `${folder}/${safeName(filename)}`;
      if (usedPaths.has(target)) {
        const ext = path.extname(filename);
        const base = path.basename(filename, ext);
        let n = 2;
        while (usedPaths.has(`${folder}/${safeName(`${base}_${n}${ext}`)}`)) n++;
        target = `${folder}/${safeName(`${base}_${n}${ext}`)}`;
      }
      usedPaths.add(target);
      pkgZip.file(target, content);
      manifestLines.push(`  - ${target}`);
    };

    // 1. Documents classified cleanly into dedicated folders (KTI docs in 01_KTI_Docs, etc.)
    for (const doc of allDocs) {
      const filePath = resolveDocFile(doc.storageKey);
      if (!filePath) continue;
      const buf = fs.readFileSync(filePath);
      const fname = doc.originalFilename || path.basename(filePath);
      const upperName = fname.toUpperCase();
      const docType = String(doc.documentType || 'OTHER').toUpperCase();

      if (upperName.includes('KTI') || upperName.includes('TIMESHEET')) {
        addToFolder('01_KTI_Docs', fname, buf);
      } else if (docType === 'ITP' || docType === 'RFI') {
        addToFolder('02_ITP_and_RFI', fname, buf);
      } else if (docType === 'OFFER_LIST' || docType === 'OFFER_LETTER') {
        addToFolder('03_Offer_Lists', fname, buf);
      } else {
        addToFolder('04_Supporting_Docs_and_Certificates', fname, buf);
      }
    }

    // 2. Always include freshly generated Inspection / Flash Report
    try {
      const repPath = await reportService.generateReport(inspectionId, inspection.selectedTemplate || undefined);
      if (repPath && fs.existsSync(repPath)) {
        const isKtiRep = /kti/i.test(inspection.selectedTemplate || '') || /kti/i.test(inspection.inspector?.organization || '');
        const repFolder = isKtiRep ? '01_KTI_Docs' : '05_Generated_Reports';
        addToFolder(repFolder, path.basename(repPath), fs.readFileSync(repPath));
      }
    } catch (repErr: any) {
      manifestLines.push(`  [Notice] Could not auto-generate report: ${repErr?.message || 'Error'}`);
    }

    // 3. Include KTI Timesheet (TS) in 01_KTI_Docs if inspector/template is KTI or TS draft exists
    try {
      const savedTs = reportService.getSavedTimesheetData(inspectionId);
      const isKti = /kti/i.test(inspection.inspector?.organization || '') || /kti/i.test(inspection.selectedTemplate || '') || Boolean(savedTs);
      if (isKti) {
        const tsPath = await reportService.generateTimesheet(inspectionId, { timesheetData: savedTs || undefined });
        if (tsPath && fs.existsSync(tsPath)) {
          addToFolder('01_KTI_Docs', path.basename(tsPath), fs.readFileSync(tsPath));
        }
      }
    } catch (tsErr: any) {
      manifestLines.push(`  [Notice] KTI Timesheet skipped: ${tsErr?.message || 'Error'}`);
    }

    // 4. Include Inspection Photos in 06_Inspection_Photos
    const photosDir = path.join(process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage'), 'photos');
    for (let i = 0; i < (inspection.photos || []).length; i++) {
      const p = inspection.photos[i];
      let photoBuf: Buffer | null = null;
      const diskCandidates = [
        p.storageKey ? path.resolve(p.storageKey) : '',
        p.storageKey ? path.join(photosDir, path.basename(p.storageKey)) : '',
      ].filter(Boolean);
      for (const c of diskCandidates) {
        if (fs.existsSync(c)) {
          photoBuf = fs.readFileSync(c);
          break;
        }
      }
      if (!photoBuf) {
        const fullPhoto = await prisma.photo.findUnique({ where: { id: p.id }, select: { fileData: true } });
        if (fullPhoto?.fileData) {
          photoBuf = Buffer.from(fullPhoto.fileData, 'base64');
        }
      }
      if (photoBuf) {
        const cat = safeName(p.category || 'Photo');
        const cleanBase = safeName(
          buildCleanPhotoCaption({
            rawCaption: p.caption,
            originalFilename: p.originalFilename,
            category: p.category,
            index: i,
            total: (inspection.photos || []).length,
          })
        );
        const ext = path.extname(p.originalFilename || p.storageKey || '.jpg') || '.jpg';
        addToFolder('06_Inspection_Photos', `${String(i + 1).padStart(2, '0')}_${cat}_${cleanBase}${ext}`, photoBuf);
      }
    }

    pkgZip.file('00_Package_Index.txt', manifestLines.join('\n'));
    const zipBuffer = await pkgZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });

    await recordExportAndClean(inspectionId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="Inspection_Package_${safeReportNo}.zip"`);
    res.send(zipBuffer);
  } catch (err: any) {
    console.error('Export package error:', err);
    res.status(500).json({ error: err.message || 'Failed to export document package' });
  }
});

export default router;
