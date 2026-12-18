import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import prisma from '../db/prisma';
import { DocumentService } from '../services/documentService';
import { syncItpToInspection, syncRfiToInspection } from '../services/inspectionSyncService';

const router = Router();
const storageDir = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');
const docsDir = path.join(storageDir, 'documents');
if (!fs.existsSync(docsDir)) fs.mkdirSync(docsDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: docsDir,
    filename: (_, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/\s+/g, '_')}`),
  }),
});

// Upload document
router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    let { projectId, inspectionId } = req.body;
    if (!projectId && inspectionId) {
      const insp = await prisma.inspection.findUnique({
        where: { id: inspectionId },
        select: { projectId: true },
      });
      if (insp) projectId = insp.projectId;
    }
    if (!projectId) return res.status(400).json({ error: 'projectId or inspectionId is required' });

    // Use explicit documentType if provided, otherwise auto-detect from filename
    let documentType = req.body.documentType;
    if (!documentType || documentType === 'AUTO') {
      const filename = req.file.originalname.toLowerCase();
      documentType = 'OTHER';
      if (filename.includes('rfi')) documentType = 'RFI';
      else if (filename.includes('itp') || filename.includes('inspection and test plan')) documentType = 'ITP';
      else if (filename.includes('offer')) documentType = 'OFFER_LIST';
      else if (filename.includes('calibration') || filename.includes('certificate')) documentType = 'CALIBRATION_CERTIFICATE';
      else if (filename.includes('datasheet')) documentType = 'DATASHEET';
      else if (filename.includes('gad') || filename.includes('drawing')) documentType = 'GAD';
      else if (filename.includes('fat') || filename.includes('procedure')) documentType = 'FAT_PROCEDURE';
      else if (filename.includes('report') && filename.includes('format')) documentType = 'INSPECTION_REPORT';
    }

    const document = await prisma.document.create({
      data: {
        projectId,
        inspectionId: inspectionId || null,
        documentType,
        title: req.file.originalname,
        originalFilename: req.file.originalname,
        storageKey: req.file.path,
        mimeType: req.file.mimetype,
        fileSizeBytes: req.file.size,
      },
    });

    // If uploaded directly for an inspection, auto-process, auto-link, and sync activities/items
    let syncSummary: any = null;
    if (inspectionId) {
      try {
        const docService = new DocumentService();
        if (documentType === 'RFI') {
          const synced = await syncRfiToInspection(inspectionId, document.id);
          syncSummary = { activitiesAdded: synced.activitiesAdded, itemsAdded: synced.itemsAdded };
        } else if (documentType === 'ITP') {
          const synced = await syncItpToInspection(inspectionId, document.id);
          syncSummary = { activitiesAdded: synced.activitiesAdded, enrichedCount: synced.enrichedCount };
        } else {
          const resolvedDocPath = docService.resolveDocumentPath(document.storageKey);
          const proc = await docService.processDocument(document.id, resolvedDocPath, document.documentType);
          if (!proc?.extractedData?.error) {
            await prisma.document.update({ where: { id: document.id }, data: { isVerified: true } });
          }

          if (documentType === 'INSPECTION_REPORT' || (req.file.originalname.toLowerCase().includes('format') && (req.file.originalname.toLowerCase().endsWith('.docx') || req.file.originalname.toLowerCase().endsWith('.doc')))) {
            // Format template uploaded for inspection: register in report templates and set as active format
            try {
              const templatesDir = process.env.TEMPLATES_DIR || path.resolve(__dirname, '../../../templates');
              const dest = path.join(templatesDir, req.file.originalname);
              fs.copyFileSync(docService.resolveDocumentPath(document.storageKey), dest);
              let finalName = req.file.originalname;
              if (finalName.toLowerCase().endsWith('.doc')) {
                const docxName = finalName.replace(/\.doc$/i, '.docx');
                const buf = fs.readFileSync(dest);
                if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
                  fs.copyFileSync(dest, path.join(templatesDir, docxName));
                  finalName = docxName;
                }
              }
              const isFR = finalName.toLowerCase().includes('fr') || finalName.toLowerCase().includes('flash');
              await prisma.inspection.update({
                where: { id: inspectionId },
                data: {
                  selectedTemplate: finalName,
                  reportFormatType: isFR ? 'FR' : 'IR',
                },
              });
              console.log(`[DocumentRoutes] Automatically linked uploaded format "${finalName}" to inspection ${inspectionId}`);
            } catch (tplErr) {
              console.warn('[DocumentRoutes] Could not auto-register uploaded format template:', tplErr);
            }
          }
        }
      } catch (procErr: any) {
        console.warn('Auto-processing error for uploaded inspection document:', procErr?.message || procErr);
        syncSummary = { error: procErr?.message || 'Auto-extraction failed' };
      }
    }

    res.json(syncSummary ? { ...document, syncSummary } : document);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Process / extract document data
router.post('/:id/process', async (req, res) => {
  try {
    const doc = await prisma.document.findUnique({ where: { id: req.params.id } });
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    const docService = new DocumentService();
    const resolvedPath = docService.resolveDocumentPath(doc.storageKey);
    const extraction = await docService.processDocument(doc.id, resolvedPath, doc.documentType);

    const errMsg = extraction?.extractedData?.error;
    if (errMsg) {
      await prisma.document.update({ where: { id: doc.id }, data: { isVerified: false } }).catch(() => {});
      return res.status(422).json({ error: `Data extraction failed: ${errMsg}`, document: doc, extraction });
    }

    // Mark as verified only when extraction succeeded
    await prisma.document.update({ where: { id: doc.id }, data: { isVerified: true } });

    res.json({ document: doc, extraction });
  } catch (err: any) {
    console.error('Document processing error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get single document
router.get('/:id', async (req, res) => {
  try {
    const doc = await prisma.document.findUnique({
      where: { id: req.params.id },
      include: { extractions: { orderBy: { extractedAt: 'desc' } } },
    });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    res.json(doc);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// List documents (filter by projectId)
router.get('/', async (req, res) => {
  try {
    const where: any = {};
    if (req.query.projectId) where.projectId = String(req.query.projectId);
    if (req.query.inspectionId) where.inspectionId = String(req.query.inspectionId);
    const docs = await prisma.document.findMany({
      where,
      include: { extractions: { orderBy: { extractedAt: 'desc' } } },
      orderBy: { uploadedAt: 'desc' },
    });
    res.json(docs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Serve document file
router.get('/:id/download', async (req, res) => {
  try {
    const doc = await prisma.document.findUnique({ where: { id: req.params.id } });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const docService = new DocumentService();
    const resolvedPath = docService.resolveDocumentPath(doc.storageKey);
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ error: `File "${doc.originalFilename}" is not present on server storage — please re-upload.` });
    }
    res.download(resolvedPath, doc.originalFilename);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete document
router.delete('/:id', async (req, res) => {
  try {
    const doc = await prisma.document.findUnique({ where: { id: req.params.id } });
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    // Unlink from inspections
    await prisma.inspection.updateMany({
      where: { rfiDocumentId: doc.id },
      data: { rfiDocumentId: null },
    });
    await prisma.inspection.updateMany({
      where: { itpDocumentId: doc.id },
      data: { itpDocumentId: null },
    });

    // Remove file from disk
    try {
      if (doc.storageKey) {
        const docService = new DocumentService();
        const resolvedPath = docService.resolveDocumentPath(doc.storageKey);
        if (fs.existsSync(resolvedPath)) {
          fs.unlinkSync(resolvedPath);
        }
      }
    } catch (fErr) {
      console.warn('Could not remove file on disk:', fErr);
    }

    await prisma.document.delete({ where: { id: doc.id } });
    res.json({ success: true, message: 'Document deleted successfully' });
  } catch (err: any) {
    console.error('Delete document error:', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
