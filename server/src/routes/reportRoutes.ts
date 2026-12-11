import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { ReportService } from '../services/reportService';
import { AccessControlService } from '../services/accessControlService';
import prisma from '../db/prisma';
import { CleanupService } from '../services/cleanupService';

const router = Router();
const reportService = new ReportService();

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

    const { templateName, format } = req.body;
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

    // If report creator/inspector has role REPORT_ONLY, activate the 5-day auto-purge retention timer
    try {
      const inspRecord = await prisma.inspection.findUnique({
        where: { id: req.params.inspectionId },
        include: { inspector: true },
      });
      if (inspRecord && (inspRecord.inspector?.role === 'REPORT_ONLY' || user?.role === 'REPORT_ONLY')) {
        if (!inspRecord.exportedAt) {
          const now = new Date();
          const retentionExpiryDate = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000); // 5 days retention
          await prisma.inspection.update({
            where: { id: req.params.inspectionId },
            data: {
              exportedAt: now,
              retentionExpiryDate,
            },
          });
          console.log(`[ReportRoutes] 5-day retention timer activated for inspection ${inspRecord.id} (expires: ${retentionExpiryDate.toISOString()})`);
        }
      }
    } catch (retErr) {
      console.warn('Could not record export retention timestamp:', retErr);
    }

    if (isPdf) {
      const pdfPath = await reportService.convertToPdf(docPath);
      const filename = path.basename(pdfPath);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.download(pdfPath, filename);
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

    if (isPdf) {
      const pdfPath = await reportService.convertToPdf(docPath);
      const filename = path.basename(pdfPath);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.download(pdfPath, filename);
    }

    const filename = path.basename(docPath);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.download(docPath, filename);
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

export default router;
