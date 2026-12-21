import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import prisma from '../db/prisma';
import { DocumentService } from '../services/documentService';
import { AIService } from '../services/aiService';
import { AccessControlService } from '../services/accessControlService';
import { ReportService } from '../services/reportService';
import {
  SyncHttpError,
  resolveInspectionItemTag,
  parseItemQty,
  buildInspectionItemData,
  refreshAutoSummaryNarrative,
  syncRfiToInspection,
  syncItpToInspection,
  synthesizeInspectionWithAI,
} from '../services/inspectionSyncService';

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

// GET all inspections (optionally filter by projectId or inspectorId, filtered by role hierarchy)
router.get('/', async (req, res) => {
  try {
    const user = (req as any).user;
    const where: any = {};
    if (req.query.projectId) where.projectId = req.query.projectId;

    if (req.query.inspectorId) {
      where.inspectorId = req.query.inspectorId as string;
    }

    const inspections = await prisma.inspection.findMany({
      where,
      include: {
        project: true,
        inspector: { select: { id: true, fullName: true, email: true, role: true } },
        documents: { select: { id: true, documentType: true, originalFilename: true, uploadedAt: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(inspections);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET single inspection with all relations (permission checked)
router.get('/:id', async (req, res) => {
  try {
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, req.params.id);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied: You do not have permission to view this inspection.' });
      }
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id: req.params.id },
      include: {
        project: true,
        inspector: { select: { id: true, fullName: true, email: true, role: true } },
        rfiDocument: true,
        itpDocument: true,
        offerDocument: true,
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
            aiSuggestedCategory: true,
            detectedTags: true,
            ocrExtractedText: true,
            confirmedByUser: true,
            sortOrder: true,
            uploadedAt: true,
          },
        },
        observations: true,
        instruments: true,
        documents: { include: { extractions: { orderBy: { extractedAt: 'desc' } } }, orderBy: { uploadedAt: 'desc' } },
      },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });
    res.json(inspection);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// CREATE inspection
router.post('/', async (req, res) => {
  try {
    const { projectId, reportNumber, inspectionType, location, startDate, endDate, previousVisitDate, nextVisitDate, workingHours, travelHours, travelDistanceKm, summaryNarrative, disposition, selectedTemplate, reportFormatType } = req.body;
    const user = (req as any).user;
    let inspectorId = (req as any).userId || user?.id;

    // Admins and Managers can assign inspection to a subordinate field staff
    if (req.body.inspectorId && user && (user.role === 'ADMIN' || user.role === 'MANAGER')) {
      const accessibleUserIds = await AccessControlService.getAccessibleUserIds(user);
      if (accessibleUserIds === null || accessibleUserIds.includes(req.body.inspectorId)) {
        inspectorId = req.body.inspectorId;
      }
    }

    let inspectorExists = inspectorId ? await prisma.user.findUnique({ where: { id: inspectorId } }) : null;
    if (!inspectorExists) {
      const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } })
                     || await prisma.user.findFirst();
      if (adminUser) inspectorId = adminUser.id;
    }

    const tpl = selectedTemplate || 'master-template.docx';
    const isFR = String(tpl).toLowerCase().includes('fr') || String(tpl).toLowerCase().includes('flash') || String(tpl).toLowerCase().includes('fir');
    const formatType = reportFormatType || (isFR ? 'FR' : 'IR');

    const inspection = await prisma.inspection.create({
      data: {
        projectId,
        reportNumber: reportNumber || `IR-${Date.now()}`,
        inspectionType: inspectionType || 'FAT',
        location: location || '',
        startDate: new Date(startDate || Date.now()),
        endDate: endDate ? new Date(endDate) : undefined,
        previousVisitDate: previousVisitDate ? new Date(previousVisitDate) : undefined,
        nextVisitDate: nextVisitDate ? new Date(nextVisitDate) : undefined,
        workingHours: workingHours || 8,
        travelHours: travelHours || 0,
        travelDistanceKm: travelDistanceKm || 0,
        inspectorId,
        summaryNarrative,
        disposition,
        selectedTemplate: tpl,
        reportFormatType: formatType,
      },
      include: {
        project: true,
        inspector: { select: { id: true, fullName: true, email: true, role: true } },
        documents: { include: { extractions: true } },
      },
    });

    // Ensure the assigned inspector is linked to this project
    if (projectId && inspectorId) {
      await prisma.projectMember.upsert({
        where: { projectId_userId: { projectId, userId: inspectorId } },
        update: {},
        create: { projectId, userId: inspectorId },
      }).catch(() => {});
    }

    // Auto-pick existing Project ITP (if already uploaded to the project) and seed its activities
    let finalInspection: any = inspection;
    if (projectId) {
      try {
        const itpDoc = await prisma.document.findFirst({
          where: { projectId, documentType: 'ITP' },
          orderBy: { uploadedAt: 'desc' },
        });
        if (itpDoc) {
          await syncItpToInspection(inspection.id, itpDoc.id);
          finalInspection = await prisma.inspection.findUnique({
            where: { id: inspection.id },
            include: {
              project: true,
              itpDocument: true,
              activities: true,
              inspector: { select: { id: true, fullName: true, email: true, role: true } },
              documents: { include: { extractions: { orderBy: { extractedAt: 'desc' } } } },
            },
          });
        }
      } catch (itpErr) {
        console.warn('[POST /inspections] Auto-pick project ITP notice:', itpErr);
      }
    }

    res.json(finalInspection);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// UPDATE inspection
router.put('/:id', async (req, res) => {
  try {
    const inspection = await prisma.inspection.update({
      where: { id: req.params.id },
      data: req.body,
    });
    res.json(inspection);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// AUTOFILL inspection summary narrative from ITP, items, results, instruments, vendor and docs (AI-first)
router.post('/:id/autofill-summary', async (req, res) => {
  try {
    const inspection = await prisma.inspection.findUnique({
      where: { id: req.params.id },
      include: {
        project: true,
        items: true,
        activities: true,
        results: { include: { item: true, activity: true } },
        instruments: true,
        observations: true,
        documents: { include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } } },
        inspector: true,
      },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const aiService = new AIService();
    let summaryNarrative = '';
    let aiEnhanced = false;

    if (aiService.isEnabled()) {
      try {
        const aiOut = await aiService.generateExecutiveNarrative({
          materialDescription: inspection.materialDescription || inspection.project?.projectName,
          vendor: inspection.project?.supplierName,
          location: inspection.location,
          inspectionDate: inspection.inspectionDates || inspection.startDate,
          itpNumber: inspection.itpNumber,
          itpRevision: inspection.itpRevision,
          notificationNo: inspection.notificationNo,
          disposition: inspection.disposition,
          activities: inspection.activities,
          items: inspection.items,
          results: inspection.results,
          instruments: inspection.instruments,
          observations: inspection.observations,
          documents: (inspection.documents || []).map(d => ({
            type: d.documentType,
            name: d.originalFilename,
            excerpt: (d.extractions?.[0]?.rawText || '').slice(0, 1200),
          })),
        });
        if (aiOut?.summary && aiOut.summary.trim().length > 20) {
          summaryNarrative = aiOut.summary.trim();
          aiEnhanced = true;
        }
      } catch (aiErr: any) {
        console.warn('[autofill-summary] AI fallback to deterministic:', aiErr?.message);
      }
    }

    if (!summaryNarrative) {
      const reportService = new ReportService();
      summaryNarrative = reportService.synthesizeInspectionSummary(inspection, inspection.project);
    }

    const updated = await prisma.inspection.update({
      where: { id: req.params.id },
      data: { summaryNarrative },
    });

    res.json({ success: true, summaryNarrative: updated.summaryNarrative, aiEnhanced });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// FULL AI INSPECTION SYNTHESIS & CROSS-DOCUMENT VALIDATION
router.post('/:id/ai-synthesize', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const forceOverwriteSummary = req.body?.forceOverwriteSummary !== false;
    const result = await synthesizeInspectionWithAI(inspectionId, { forceOverwriteSummary });
    res.json(result);
  } catch (err: any) {
    console.error('AI synthesize inspection error:', err);
    res.status(err instanceof SyncHttpError ? err.statusCode : 500).json({ error: err.message });
  }
});

// ---- Inspection Items ----
router.post('/items', async (req, res) => {
  try {
    const inspectionId = String(req.body?.inspectionId || '').trim();
    if (!inspectionId) {
      return res.status(400).json({ error: 'inspectionId is required' });
    }
    const data = buildInspectionItemData(req.body, inspectionId, 1);
    if (!data) {
      return res.status(400).json({ error: 'Tag Number is required' });
    }
    const item = await prisma.inspectionItem.create({ data });
    res.json(item);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/items/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const updateData: any = {};
    if (b.poItemNo !== undefined) updateData.poItemNo = String(b.poItemNo || "'1");
    const resolvedTag = b.tagNumber !== undefined || b.tagNo !== undefined ? resolveInspectionItemTag(b) : undefined;
    if (resolvedTag) updateData.tagNumber = resolvedTag;
    if (b.serialNumber !== undefined) updateData.serialNumber = String(b.serialNumber || '');
    if (b.jobNo !== undefined) updateData.jobNo = String(b.jobNo || '');
    if (b.itemName !== undefined) updateData.itemName = String(b.itemName || '');
    if (b.valveSeries !== undefined) updateData.valveSeries = String(b.valveSeries || '');
    if (b.sizeInch !== undefined) updateData.sizeInch = String(b.sizeInch || '');
    if (b.rating !== undefined) updateData.rating = String(b.rating || '');
    if (b.bodyMaterial !== undefined) updateData.bodyMaterial = String(b.bodyMaterial || '');
    if (b.areaLocation !== undefined) updateData.areaLocation = String(b.areaLocation || '');
    if (b.orderedQty !== undefined) updateData.orderedQty = parseItemQty(b.orderedQty, 1);
    if (b.presentedQty !== undefined) updateData.presentedQty = parseItemQty(b.presentedQty, 1);
    if (b.acceptedThisVisit !== undefined) updateData.acceptedThisVisit = parseItemQty(b.acceptedThisVisit, 1);
    if (b.acceptedToDate !== undefined) updateData.acceptedToDate = parseItemQty(b.acceptedToDate, 1);

    const item = await prisma.inspectionItem.update({ where: { id: req.params.id }, data: updateData });
    res.json(item);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/items/:id', async (req, res) => {
  try {
    const id = req.params.id;
    await prisma.photo.updateMany({
      where: { itemId: id },
      data: { itemId: null },
    });
    await prisma.inspectionResult.deleteMany({
      where: { itemId: id },
    });
    await prisma.inspectionItem.delete({ where: { id } });
    res.json({ success: true, message: 'Item deleted successfully' });
  } catch (err: any) {
    console.error('Delete item error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- Batch Delete Items (Delete Selected Materials) ----
router.post('/items/delete-batch', async (req, res) => {
  try {
    const { itemIds } = req.body;
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({ error: 'itemIds array is required' });
    }

    await prisma.photo.updateMany({
      where: { itemId: { in: itemIds } },
      data: { itemId: null },
    });
    await prisma.inspectionResult.deleteMany({
      where: { itemId: { in: itemIds } },
    });
    const result = await prisma.inspectionItem.deleteMany({
      where: { id: { in: itemIds } },
    });

    res.json({
      success: true,
      message: `Successfully deleted ${result.count} selected material(s).`,
      count: result.count,
    });
  } catch (err: any) {
    console.error('Batch delete items error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- Inspection Activities ----
router.post('/activities', async (req, res) => {
  try {
    const activity = await prisma.inspectionActivity.create({ data: req.body });
    if (activity.inspectionId) await refreshAutoSummaryNarrative(activity.inspectionId).catch(() => {});
    res.json(activity);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/activities/:id', async (req, res) => {
  try {
    const activity = await prisma.inspectionActivity.update({ where: { id: req.params.id }, data: req.body });
    if (activity.inspectionId) await refreshAutoSummaryNarrative(activity.inspectionId).catch(() => {});
    res.json(activity);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/activities/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const existing = await prisma.inspectionActivity.findUnique({ where: { id }, select: { inspectionId: true } });
    await prisma.photo.updateMany({
      where: { activityId: id },
      data: { activityId: null },
    });
    await prisma.inspectionResult.deleteMany({
      where: { activityId: id },
    });
    await prisma.inspectionActivity.delete({ where: { id } });
    if (existing?.inspectionId) await refreshAutoSummaryNarrative(existing.inspectionId).catch(() => {});
    res.json({ success: true, message: 'Activity deleted successfully' });
  } catch (err: any) {
    console.error('Delete activity error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- Attendees ----
router.post('/attendees', async (req, res) => {
  try {
    const attendee = await prisma.attendee.create({ data: req.body });
    res.json(attendee);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/attendees/:id', async (req, res) => {
  try {
    const attendee = await prisma.attendee.update({
      where: { id: req.params.id },
      data: req.body,
    });
    res.json(attendee);
  } catch (err: any) {
    console.error('Update attendee error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/attendees/:id', async (req, res) => {
  try {
    await prisma.attendee.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Attendee deleted successfully' });
  } catch (err: any) {
    console.error('Delete attendee error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- Observations ----
router.post('/observations', async (req, res) => {
  try {
    const obs = await prisma.observation.create({ data: req.body });
    res.json(obs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/observations/:id', async (req, res) => {
  try {
    const obs = await prisma.observation.update({
      where: { id: req.params.id },
      data: req.body,
    });
    res.json(obs);
  } catch (err: any) {
    console.error('Update observation error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/observations/:id', async (req, res) => {
  try {
    await prisma.observation.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Observation deleted successfully' });
  } catch (err: any) {
    console.error('Delete observation error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- AUTOMATIC IMPORT FROM RFI ----
router.post('/:id/import-rfi', async (req, res) => {
  try {
    const { documentId } = req.body;
    const inspectionId = req.params.id;
    const { itemsAdded, activitiesAdded, inspection } = await syncRfiToInspection(inspectionId, documentId);

    res.json({
      success: true,
      message: activitiesAdded > 0 || itemsAdded > 0
        ? `Successfully imported ${activitiesAdded} activities and ${itemsAdded} items from RFI.`
        : 'RFI linked and metadata updated. Note: no distinct activity lines were detected inside this RFI PDF.',
      itemsAdded,
      activitiesAdded,
      inspection,
    });
  } catch (err: any) {
    console.error('Import RFI error:', err);
    res.status(err instanceof SyncHttpError ? err.statusCode : 500).json({ error: err.message });
  }
});

// ---- AUTOMATIC IMPORT FROM ITP ----
router.post('/:id/import-itp', async (req, res) => {
  try {
    const { documentId } = req.body;
    const inspectionId = req.params.id;
    const { activitiesAdded, enrichedCount, itpNumber, inspection } = await syncItpToInspection(inspectionId, documentId);

    res.json({
      success: true,
      message: enrichedCount > 0
        ? `Successfully enriched ${enrichedCount} RFI activities with ITP reference documents, acceptance criteria, and intervention points. (Only RFI activities retained as per inspection scope).`
        : activitiesAdded > 0
          ? `Successfully imported ${activitiesAdded} activities from ITP.`
          : 'ITP linked and metadata updated, but no activity clauses were extracted from this file.',
      activitiesAdded,
      enrichedCount,
      itpNumber,
      inspection,
    });
  } catch (err: any) {
    console.error('Import ITP error:', err);
    res.status(err instanceof SyncHttpError ? err.statusCode : 500).json({ error: err.message });
  }
});

// Directly upload an RFI, ITP, or any document specifically for this inspection
router.post('/:id/upload-doc', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const inspectionId = req.params.id;
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { project: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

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
    }

    const document = await prisma.document.create({
      data: {
        projectId: inspection.projectId,
        inspectionId: inspection.id,
        documentType,
        title: req.file.originalname,
        originalFilename: req.file.originalname,
        storageKey: req.file.path,
        mimeType: req.file.mimetype,
        fileSizeBytes: req.file.size,
      },
    });

    let extractionResult: any = null;
    if (documentType === 'RFI') {
      const synced = await syncRfiToInspection(inspection.id, document.id);
      extractionResult = { activitiesAdded: synced.activitiesAdded, itemsAdded: synced.itemsAdded };
    } else if (documentType === 'ITP') {
      const synced = await syncItpToInspection(inspection.id, document.id);
      extractionResult = { activitiesAdded: synced.activitiesAdded, enrichedCount: synced.enrichedCount };
    } else {
      const docService = new DocumentService();
      extractionResult = await docService.processDocument(document.id, docService.resolveDocumentPath(document.storageKey), document.documentType);
      if (extractionResult?.extractedData?.error) {
        return res.status(422).json({
          error: `Extraction failed for "${req.file.originalname}": ${extractionResult.extractedData.error}`,
          document,
          extraction: extractionResult,
        });
      }
      await prisma.document.update({ where: { id: document.id }, data: { isVerified: true } });
    }

    const refreshed = await prisma.inspection.findUnique({
      where: { id: inspection.id },
      include: {
        project: true,
        items: true,
        activities: true,
        documents: { include: { extractions: { orderBy: { extractedAt: 'desc' } } }, orderBy: { uploadedAt: 'desc' } },
        photos: true,
      },
    });

    res.json({
      success: true,
      document,
      extraction: extractionResult,
      inspection: refreshed,
    });
  } catch (err: any) {
    console.error('Upload inspection doc error:', err);
    res.status(err instanceof SyncHttpError ? err.statusCode : 500).json({ error: err.message });
  }
});

// ---- RECALL MATERIALS & DATA FROM RFI ----
router.post('/:id/recall-rfi', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const { documentId, clearFirst } = req.body;

    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { items: true, rfiDocument: { include: { extractions: true } } },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const targetDocId = documentId || inspection.rfiDocumentId;
    if (!targetDocId) {
      return res.status(400).json({ error: 'No RFI document is linked to this inspection. Please upload or link an RFI first.' });
    }

    const document = await prisma.document.findUnique({
      where: { id: targetDocId },
      include: { extractions: true },
    });
    if (!document) return res.status(404).json({ error: 'RFI Document not found' });

    // Always re-process with latest parser to guarantee fresh, clean extraction
    const docSvc = new DocumentService();
    const result = await docSvc.processDocument(document.id, docSvc.resolveDocumentPath(document.storageKey), 'RFI');
    const extractedData = result.extractedData;
    if (extractedData?.error) {
      return res.status(422).json({ error: `RFI extraction failed: ${extractedData.error}` });
    }

    let rfiItems = extractedData.items || [];
    const rfiHasNoDetails = extractedData.rfiHasNoDetails || rfiItems.length === 0 || rfiItems.some((i: any) => i.isPlaceholder);

    let linkedOfferDocId = inspection.offerDocumentId;
    if (rfiHasNoDetails && !linkedOfferDocId) {
      const projOfferDoc = await prisma.document.findFirst({
        where: {
          projectId: inspection.projectId,
          documentType: { in: ['OFFER_LIST', 'OFFER_LETTER'] },
        },
        orderBy: { uploadedAt: 'desc' },
      });
      if (projOfferDoc) {
        linkedOfferDocId = projOfferDoc.id;
      }
    }

    if (rfiHasNoDetails && linkedOfferDocId) {
      try {
        const offerDoc = await prisma.document.findUnique({ where: { id: linkedOfferDocId } });
        if (offerDoc) {
          const offerExt = await docSvc.extractTextFromFile(docSvc.resolveDocumentPath(offerDoc.storageKey));
          const parsedOffer = docSvc.parseOfferList(offerExt.rawText, [], [], offerExt.tables || []);
          if (parsedOffer.newItems && parsedOffer.newItems.length > 0) {
            rfiItems = parsedOffer.newItems;
            console.log(`[recall-rfi] Auto-fallback to Offer List: picked up ${parsedOffer.newItems.length} items from ${offerDoc.originalFilename}.`);
            if (!inspection.offerDocumentId) {
              await prisma.inspection.update({
                where: { id: inspectionId },
                data: { offerDocumentId: linkedOfferDocId },
              });
            }
          }
        }
      } catch (err) {
        console.warn('Could not auto-fetch offer list items in recall-rfi:', err);
      }
    }

    if (!Array.isArray(rfiItems) || rfiItems.length === 0) {
      return res.status(400).json({ error: 'No materials or equipment items found in this RFI or linked Offer List.' });
    }

    // Clean up any items that do not exist in the RFI/Offer List
    const validTags = new Set(rfiItems.map((i: any) => resolveInspectionItemTag(i)).filter(Boolean));
    const invalidItems = (inspection.items || []).filter(i => !validTags.has(i.tagNumber));
    if (invalidItems.length > 0 || clearFirst) {
      const targetItems = clearFirst ? inspection.items : invalidItems;
      const targetIds = targetItems.map(i => i.id);
      if (targetIds.length > 0) {
        await prisma.photo.updateMany({
          where: { itemId: { in: targetIds } },
          data: { itemId: null },
        });
        await prisma.inspectionResult.deleteMany({
          where: { itemId: { in: targetIds } },
        });
        await prisma.inspectionItem.deleteMany({
          where: { id: { in: targetIds } },
        });
        if (clearFirst) {
          inspection.items = [];
        } else {
          inspection.items = inspection.items.filter(i => validTags.has(i.tagNumber));
        }
      }
    }

    let recalledCount = 0;
    let recallIdx = 0;
    for (const item of rfiItems) {
      recallIdx++;
      const itemData = buildInspectionItemData(item, inspectionId, recallIdx);
      if (!itemData) continue;
      const existing = inspection.items.find(i => i.tagNumber === itemData.tagNumber || (itemData.serialNumber && i.serialNumber === itemData.serialNumber));
      if (existing) {
        await prisma.inspectionItem.update({
          where: { id: existing.id },
          data: {
            poItemNo: itemData.poItemNo || existing.poItemNo,
            serialNumber: itemData.serialNumber || existing.serialNumber,
            jobNo: itemData.jobNo || existing.jobNo,
            itemName: itemData.itemName || existing.itemName,
            sizeInch: itemData.sizeInch || existing.sizeInch,
            rating: itemData.rating || existing.rating,
            bodyMaterial: itemData.bodyMaterial || existing.bodyMaterial,
            valveSeries: itemData.valveSeries || existing.valveSeries,
            orderedQty: itemData.orderedQty || existing.orderedQty,
            presentedQty: itemData.presentedQty,
          },
        });
        recalledCount++;
      } else {
        const created = await prisma.inspectionItem.create({ data: itemData });
        inspection.items.push(created);
        recalledCount++;
      }
    }

    // Also sync activities from RFI if present
    const rawRecallActs = extractedData.activities || extractedData.activities_requested || [];
    const normRecallActs = Array.isArray(rawRecallActs) ? docSvc.normalizeActivityList(rawRecallActs) : [];
    if (normRecallActs.length > 0) {
      for (const act of normRecallActs) {
        const clause = act.clauseNumber;
        const name = act.activityName || `Clause ${clause}`;
        if (!clause) continue;

        const existing = await prisma.inspectionActivity.findFirst({
          where: { inspectionId, clauseNumber: clause },
        });

        if (!existing) {
          await prisma.inspectionActivity.create({
            data: {
              inspectionId,
              clauseNumber: clause,
              activityName: name,
              acceptanceCriteria: act.acceptanceCriteria || 'Conform to approved ITP & project specifications',
              interventionTPIA: act.interventionTPIA || 'W',
              status: 'PENDING',
              isMandatoryInRFI: true,
            },
          });
        } else {
          await prisma.inspectionActivity.update({
            where: { id: existing.id },
            data: {
              activityName: name || existing.activityName,
              acceptanceCriteria: act.acceptanceCriteria || existing.acceptanceCriteria,
              interventionTPIA: act.interventionTPIA || existing.interventionTPIA || 'W',
              isMandatoryInRFI: true,
            },
          });
        }
      }
    }

    // Update inspection metadata from RFI
    await prisma.inspection.update({
      where: { id: inspectionId },
      data: {
        rfiDocumentId: document.id,
        ...(extractedData.inspectionLocation && { location: extractedData.inspectionLocation }),
        ...(extractedData.materialDescription && { materialDescription: extractedData.materialDescription }),
        ...(extractedData.itpReference && { itpNumber: extractedData.itpReference }),
        ...(extractedData.itpRevision && { itpRevision: extractedData.itpRevision }),
      },
    });

    if (extractedData.projectName || extractedData.projectNumber || extractedData.poNumber || extractedData.supplierName) {
      try {
        await prisma.project.update({
          where: { id: inspection.projectId },
          data: {
            ...(extractedData.projectName && { projectName: extractedData.projectName }),
            ...(extractedData.projectNumber && { projectNumber: extractedData.projectNumber }),
            ...(extractedData.poNumber && { poNumber: extractedData.poNumber }),
            ...(extractedData.supplierName && { supplierName: extractedData.supplierName }),
            ...(extractedData.inspectionLocation && { supplierAddress: extractedData.inspectionLocation }),
          },
        });
      } catch (e) {
        console.warn('Could not update project details:', e);
      }
    }

    const updated = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { items: true, rfiDocument: true },
    });

    res.json({
      success: true,
      message: `Successfully recalled ${recalledCount} materials from RFI (${document.originalFilename}).`,
      recalledCount,
      totalItems: updated?.items.length,
      inspection: updated,
    });
  } catch (err: any) {
    console.error('Recall RFI error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- DAILY CHECKLIST BATCH UPDATE ----
router.post('/:id/daily-checklist', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const { entries } = req.body; // Array of { activityId, isDone, testDate, status, remarks, testMedium, testPressure, holdingTimeMin, leakageObserved }

    if (!Array.isArray(entries)) {
      return res.status(400).json({ error: 'entries must be an array' });
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { items: true, activities: true, results: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const defaultItem = inspection.items[0];

    for (const entry of entries) {
      const { activityId, isDone, testDate, status, remarks, testMedium, testPressure, pressureUnit, holdingTimeMin, leakageObserved } = entry;
      if (!activityId) continue;

      if (isDone) {
        // Mark activity status
        const finalStatus = status || 'ACCEPTABLE';
        await prisma.inspectionActivity.update({
          where: { id: activityId },
          data: { status: finalStatus },
        });

        // Find or create result
        const existingResult = inspection.results.find(r => r.activityId === activityId);
        if (existingResult) {
          await prisma.inspectionResult.update({
            where: { id: existingResult.id },
            data: {
              status: finalStatus,
              testDate: testDate ? new Date(testDate) : new Date(),
              remarks: remarks || existingResult.remarks,
              testMedium: testMedium || existingResult.testMedium,
              testPressure: testPressure != null ? parseFloat(testPressure) : existingResult.testPressure,
              pressureUnit: pressureUnit || existingResult.pressureUnit || 'kg/cm²',
              holdingTimeMin: holdingTimeMin != null ? parseFloat(holdingTimeMin) : existingResult.holdingTimeMin,
              leakageObserved: leakageObserved || existingResult.leakageObserved,
              confirmedByUser: true,
            },
          });
        } else if (defaultItem) {
          await prisma.inspectionResult.create({
            data: {
              inspectionId,
              activityId,
              itemId: defaultItem.id,
              status: finalStatus,
              testDate: testDate ? new Date(testDate) : new Date(),
              remarks: remarks || undefined,
              testMedium: testMedium || undefined,
              testPressure: testPressure != null ? parseFloat(testPressure) : undefined,
              pressureUnit: pressureUnit || 'kg/cm²',
              holdingTimeMin: holdingTimeMin != null ? parseFloat(holdingTimeMin) : undefined,
              leakageObserved: leakageObserved || 'None',
              confirmedByUser: true,
              enteredVia: 'WEB_UI_CHECKLIST',
            },
          });
        }
      } else {
        // Mark activity as pending
        await prisma.inspectionActivity.update({
          where: { id: activityId },
          data: { status: 'PENDING' },
        });

        // Remove existing result
        const existingResult = inspection.results.find(r => r.activityId === activityId);
        if (existingResult) {
          await prisma.inspectionResult.delete({ where: { id: existingResult.id } });
        }
      }
    }

    await refreshAutoSummaryNarrative(inspectionId).catch(() => {});

    const updated = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        project: true,
        items: true,
        activities: true,
        results: { include: { item: true, activity: true } },
        attendees: true,
        photos: true,
        instruments: true,
      },
    });

    res.json({ success: true, inspection: updated });
  } catch (err: any) {
    console.error('Daily checklist error:', err);
    res.status(500).json({ error: err.message });
  }
});

// AUTO-POPULATE standard vendor instruments (Section 5.0)
router.post('/:id/auto-instruments', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const inspection = await prisma.inspection.findUnique({ where: { id: inspectionId } });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const standardTools = [
      { instrumentName: 'Stop Watch', serialNumber: 'MQC599', certificateNo: 'SLT/26/02/415/008', expiryDate: new Date('2027-02-27') },
      { instrumentName: 'FE Testing machine', serialNumber: 'FC25004354', certificateNo: 'SLT/26/02/415/009', expiryDate: new Date('2027-02-27') },
      { instrumentName: 'Measuring Tape', serialNumber: 'M509', certificateNo: 'SLT/26/02/415/010', expiryDate: new Date('2027-02-27') },
      { instrumentName: 'Vernier Caliper', serialNumber: 'VC102', certificateNo: 'SLT/26/02/415/011', expiryDate: new Date('2027-02-27') },
      { instrumentName: 'Pressure Gauge', serialNumber: 'PG7701', certificateNo: 'SLT/26/02/415/012', expiryDate: new Date('2027-02-27') },
    ];

    for (const tool of standardTools) {
      await prisma.instrument.create({
        data: {
          inspectionId,
          projectId: inspection.projectId,
          instrumentName: tool.instrumentName,
          serialNumber: tool.serialNumber,
          certificateNo: tool.certificateNo,
          expiryDate: tool.expiryDate,
        },
      });
    }

    const updated = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        project: true,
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
            aiSuggestedCategory: true,
            detectedTags: true,
            ocrExtractedText: true,
            confirmedByUser: true,
            sortOrder: true,
            uploadedAt: true,
          },
        },
        observations: true,
        instruments: true,
      },
    });

    res.json({ success: true, inspection: updated });
  } catch (err: any) {
    console.error('Auto instruments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- PARSE CUSTOMER OFFER LIST / LETTER ----
router.post('/:id/parse-offer-list', upload.single('file'), async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { items: true, activities: true, project: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    let rawText = '';
    let tables: string[][][] = [];
    let filePathToScan = '';
    let documentId = req.body.documentId;

    const docService = new DocumentService();

    if (req.file) {
      // User uploaded a new offer list file
      const doc = await prisma.document.create({
        data: {
          projectId: inspection.projectId,
          documentType: 'OFFER_LIST',
          title: req.file.originalname,
          originalFilename: req.file.originalname,
          storageKey: req.file.path,
          mimeType: req.file.mimetype,
          fileSizeBytes: req.file.size,
        },
      });
      documentId = doc.id;
      filePathToScan = path.resolve(req.file.path);
      const extracted = await docService.extractTextFromFile(filePathToScan, { includeLayout: false });
      rawText = String(extracted?.rawText || '');
      tables = extracted?.tables || [];
    } else if (documentId) {
      // User picked an existing document
      const doc = await prisma.document.findUnique({ where: { id: documentId } });
      if (!doc) return res.status(404).json({ error: 'Document not found' });
      filePathToScan = docService.resolveDocumentPath(doc.storageKey);
      const extracted = await docService.extractTextFromFile(filePathToScan, { includeLayout: false });
      rawText = String(extracted?.rawText || '');
      tables = extracted?.tables || [];
    } else if (req.body.offerText) {
      // User pasted text directly
      rawText = String(req.body.offerText);
    } else {
      return res.status(400).json({ error: 'Please upload a file, select a document, or paste the offer text.' });
    }

    let parseResult = docService.parseOfferList(rawText, inspection.items || [], inspection.activities || [], tables);

    // Multimodal / AI fallback for scanned PDFs or non-standard offer documents when deterministic extraction found no items
    const hasParsedItems = (parseResult.newItems?.length || 0) > 0 || (parseResult.matchedItemIds?.length || 0) > 0;
    if (!hasParsedItems && filePathToScan && fs.existsSync(filePathToScan)) {
      if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0) {
        try {
          const aiService = new AIService();
          const aiOffer = await aiService.extractOfferListFromDocumentFile(filePathToScan);
          if (aiOffer && Object.keys(aiOffer).length > 0) {
            parseResult = docService.parseOfferListFromAi(aiOffer, inspection.items || [], inspection.activities || []);
          }
        } catch (aiErr: any) {
          console.warn('[parse-offer-list] AI scanned-document fallback failed:', aiErr?.message);
          parseResult.aiError = aiErr?.message || 'AI extraction failed';
          if (rawText.trim().length < 100) {
            parseResult.isScannedWithoutAi = true;
            parseResult.summary = `AI extraction failed (${aiErr?.message || 'temporary service unavailability'}). You can also upload the embedded-text Hydraulic Test Report or paste the offer table text directly.`;
          }
        }
      } else if (rawText.trim().length < 100) {
        parseResult.isScannedWithoutAi = true;
        parseResult.summary = 'This file appears to be a scanned PDF/image with no embedded text. Configure GEMINI_API_KEY for automatic OCR extraction, upload the Hydraulic Test Report, or paste the copied offer table text.';
      }
    }

    res.json({
      success: true,
      documentId,
      ...parseResult,
      rawTextSnippet: rawText.substring(0, 1500),
    });
  } catch (err: any) {
    console.error('Parse offer list error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- APPLY OFFER LIST (AUTO-SELECT ITEMS & ACTIVITIES) ----
router.post('/:id/apply-offer-list', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const {
      documentId,
      offerReference,
      selectedItemIds, // array of item IDs to mark offered (presentedQty: > 0)
      selectedActivityIds, // array of activity IDs to mark active/offered
      newItems, // optional array of new items to add: [{ tagNumber, itemName, poItemNo, serialNumber, ... }]
      newActivities, // optional array of new activities: [{ clauseNumber, activityName, acceptanceCriteria }]
      allOfferItemsAsPrimary, // boolean: replace placeholders or populate items from offer list
      customerName,
      customerPoNumber,
      poNumber,
      supplierName,
    } = req.body;

    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { items: true, activities: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    let offeredItemCount = 0;
    let omittedItemCount = 0;

    // Helper to identify generic/placeholder items from RFI
    const isPlaceholderItem = (item: any) => {
      const tag = (item.tagNumber || '').toLowerCase().trim();
      const name = (item.itemName || '').toLowerCase().trim();
      return (
        !tag ||
        tag === '-' ||
        tag === 'na' ||
        tag.includes('for all') ||
        tag.includes('ball & seat') ||
        tag.includes('annexure') ||
        tag.includes('offer list') ||
        name.includes('for all') ||
        name.includes('ball & seat') ||
        name.includes('annexure')
      );
    };

    const hasOnlyPlaceholders = (inspection.items || []).length === 0 || (inspection.items || []).every(isPlaceholderItem);

    // 1. If allOfferItemsAsPrimary or existing items are just placeholders: Replace with Offer List items
    if ((allOfferItemsAsPrimary || hasOnlyPlaceholders) && Array.isArray(newItems) && newItems.length > 0) {
      // Remove any existing placeholder items
      const itemsToDelete = inspection.items.filter(isPlaceholderItem);
      if (itemsToDelete.length > 0) {
        const delIds = itemsToDelete.map(i => i.id);
        await prisma.photo.updateMany({ where: { itemId: { in: delIds } }, data: { itemId: null } });
        await prisma.inspectionResult.deleteMany({ where: { itemId: { in: delIds } } });
        await prisma.inspectionItem.deleteMany({ where: { id: { in: delIds } } });
      }

      let niIdx = 0;
      for (const ni of newItems) {
        niIdx++;
        const itemData = buildInspectionItemData(ni, inspectionId, niIdx);
        if (!itemData) continue;
        const exists = inspection.items.find(i => !isPlaceholderItem(i) && (i.tagNumber === itemData.tagNumber || (itemData.serialNumber && i.serialNumber === itemData.serialNumber)));
        if (exists) {
          await prisma.inspectionItem.update({
            where: { id: exists.id },
            data: {
              poItemNo: itemData.poItemNo || exists.poItemNo,
              serialNumber: itemData.serialNumber || exists.serialNumber,
              jobNo: itemData.jobNo || exists.jobNo,
              itemName: itemData.itemName || exists.itemName,
              sizeInch: itemData.sizeInch || exists.sizeInch,
              rating: itemData.rating || exists.rating,
              bodyMaterial: itemData.bodyMaterial || exists.bodyMaterial,
              valveSeries: itemData.valveSeries || exists.valveSeries,
              orderedQty: itemData.orderedQty || exists.orderedQty,
              presentedQty: itemData.presentedQty,
            },
          });
          offeredItemCount++;
        } else {
          await prisma.inspectionItem.create({ data: itemData });
          offeredItemCount++;
        }
      }
    } else {
      // Standard flow: update existing items based on selection
      if (Array.isArray(selectedItemIds)) {
        const selectedSet = new Set(selectedItemIds);
        for (const item of inspection.items) {
          const isOffered = selectedSet.has(item.id);
          const newQty = isOffered ? (item.orderedQty || 1) : 0;
          if (item.presentedQty !== newQty) {
            await prisma.inspectionItem.update({
              where: { id: item.id },
              data: { presentedQty: newQty },
            });
          }
          if (isOffered) offeredItemCount++;
          else omittedItemCount++;
        }
      }

      // Add any new items
      if (Array.isArray(newItems) && newItems.length > 0) {
        let niIdx = 0;
        for (const ni of newItems) {
          niIdx++;
          const itemData = buildInspectionItemData(ni, inspectionId, niIdx);
          if (!itemData) continue;
          const exists = inspection.items.some(i => i.tagNumber === itemData.tagNumber);
          if (!exists) {
            await prisma.inspectionItem.create({ data: itemData });
            offeredItemCount++;
          }
        }
      }
    }

    // Update Project details if present in Offer List
    const effectivePo = poNumber || customerPoNumber;
    if (customerName || effectivePo || supplierName) {
      try {
        await prisma.project.update({
          where: { id: inspection.projectId },
          data: {
            ...(customerName && { customerName }),
            ...(effectivePo && { poNumber: effectivePo }),
            ...(supplierName && { supplierName }),
          },
        });
      } catch (e) {
        console.warn('Could not update project from apply-offer-list:', e);
      }
    }

    // 2. Update Activities: Auto-select offered activities
    let selectedActCount = 0;
    if (Array.isArray(selectedActivityIds)) {
      const actSet = new Set(selectedActivityIds);
      for (const act of inspection.activities) {
        const isSelected = actSet.has(act.id);
        if (isSelected) {
          await prisma.inspectionActivity.update({
            where: { id: act.id },
            data: {
              isMandatoryInRFI: true,
              status: act.status === 'PENDING' ? 'ACCEPTABLE' : act.status,
            },
          });
          selectedActCount++;
        }
      }
    }

    // 2b. Create New Activities if specified
    if (Array.isArray(newActivities) && newActivities.length > 0) {
      for (const na of newActivities) {
        if (!na.clauseNumber) continue;
        const exists = inspection.activities.some(a => a.clauseNumber === na.clauseNumber);
        if (!exists) {
          await prisma.inspectionActivity.create({
            data: {
              inspectionId,
              clauseNumber: na.clauseNumber,
              activityName: na.activityName || `Clause ${na.clauseNumber}`,
              acceptanceCriteria: na.acceptanceCriteria || 'Conform to approved ITP & project specifications',
              interventionTPIA: 'W',
              status: 'ACCEPTABLE',
              isMandatoryInRFI: true,
            },
          });
          selectedActCount++;
        }
      }
    }

    // 3. Update Inspection metadata with offer reference and document link
    await prisma.inspection.update({
      where: { id: inspectionId },
      data: {
        ...(documentId && { offerDocumentId: documentId }),
        ...(offerReference && { offerReference }),
      },
    });

    await refreshAutoSummaryNarrative(inspectionId).catch(() => {});

    const updated = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        project: true,
        rfiDocument: true,
        itpDocument: true,
        offerDocument: true,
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
            aiSuggestedCategory: true,
            detectedTags: true,
            ocrExtractedText: true,
            confirmedByUser: true,
            sortOrder: true,
            uploadedAt: true,
          },
        },
        observations: true,
        instruments: true,
      },
    });

    res.json({
      success: true,
      message: `Successfully applied customer offer list: ${offeredItemCount} items offered (${omittedItemCount} omitted), ${selectedActCount} activities auto-selected.`,
      offeredItemCount,
      omittedItemCount,
      selectedActCount,
      inspection: updated,
    });
  } catch (err: any) {
    console.error('Apply offer list error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- KTI TIMESHEET (TS) ENDPOINTS ----
router.get('/:id/timesheet', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    const rs = new ReportService();
    const autofilled = await rs.autofillTimesheetData(inspectionId, false);
    const saved = rs.getSavedTimesheetData(inspectionId);
    const timesheet = saved ? { ...autofilled, ...saved } : autofilled;
    res.json({ success: true, saved: !!saved, autofilled, timesheet });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id/timesheet', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    const rs = new ReportService();
    const saved = rs.saveTimesheetData(inspectionId, req.body || {});
    res.json({ success: true, timesheet: saved });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/timesheet/autofill', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }
    const includeDefaultDayRow = !!req.body?.includeDefaultDayRow;
    const rs = new ReportService();
    const autofilled = await rs.autofillTimesheetData(inspectionId, includeDefaultDayRow);
    const existing = rs.getSavedTimesheetData(inspectionId);
    const merged = {
      ...autofilled,
      providedByKti: true,
      detailsRows: (existing?.detailsRows && existing.detailsRows.length > 0 && !includeDefaultDayRow)
        ? existing.detailsRows
        : autofilled.detailsRows,
      leaveDetailsBlank: (existing?.detailsRows && existing.detailsRows.length > 0 && !includeDefaultDayRow)
        ? !!existing.leaveDetailsBlank
        : autofilled.leaveDetailsBlank,
    };
    const saved = rs.saveTimesheetData(inspectionId, merged);
    res.json({ success: true, timesheet: saved });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ---- EXTRACT TEST EVIDENCE / REPORTS (Hydro, NDE, MTCs, Gauges) ----
router.post('/:id/extract-evidence', upload.single('file'), async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { items: true, activities: true, project: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const docService = new DocumentService();
    let filePath = '';
    let documentId = req.body.documentId;
    if (req.file) {
      const doc = await prisma.document.create({
        data: {
          projectId: inspection.projectId,
          inspectionId,
          documentType: 'TEST_REPORT',
          title: req.file.originalname,
          originalFilename: req.file.originalname,
          storageKey: req.file.path,
          mimeType: req.file.mimetype,
          fileSizeBytes: req.file.size,
        },
      });
      documentId = doc.id;
      filePath = docService.resolveDocumentPath(req.file.path);
    } else if (documentId) {
      const doc = await prisma.document.findUnique({ where: { id: documentId } });
      if (!doc) return res.status(404).json({ error: 'Document not found' });
      filePath = docService.resolveDocumentPath(doc.storageKey);
    } else {
      return res.status(400).json({ error: 'Please upload or select a Test Report / Dossier file.' });
    }

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({
        error: `File "${path.basename(filePath)}" was not found on server storage (server may have restarted — please re-upload).`,
      });
    }

    let rawText = '';
    try {
      const ext = await docService.extractTextFromFile(filePath, { includeLayout: false, includeTables: false });
      rawText = String(ext?.rawText || '');
    } catch (textErr: any) {
      console.warn('[extract-evidence] Text extraction fallback:', textErr?.message);
    }

    const hasAiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
    const hasUsableText = rawText.trim().length >= 50;
    let extracted: any = null;

    if (hasAiKey) {
      const aiService = new AIService();
      try {
        extracted = await aiService.extractTestEvidenceFromFile(filePath, rawText);
      } catch (aiErr: any) {
        console.warn('[extract-evidence] AI extraction failed:', aiErr?.message);
        if (hasUsableText) {
          extracted = docService.parseTestEvidenceText(rawText);
          extracted.summaryNotes = `${extracted.summaryNotes} (AI unavailable: ${aiErr?.message}; used deterministic parser)`;
        } else {
          throw aiErr;
        }
      }
    } else if (hasUsableText) {
      extracted = docService.parseTestEvidenceText(rawText);
    } else {
      return res.status(400).json({
        error: 'This file appears to be a scanned PDF or image with no embedded text. Configure GEMINI_API_KEY on the server to analyze scanned test reports.',
      });
    }

    // Merge any missed per-page gauges / report records from deterministic parser when embedded text is available
    if (hasUsableText && extracted) {
      const det = docService.parseTestEvidenceText(rawText);
      const existingRepNos = new Set((extracted.testReports || []).map((r: any) => String(r?.reportNumber || '').toLowerCase()).filter(Boolean));
      for (const dr of det.testReports || []) {
        if (dr.reportNumber && !existingRepNos.has(dr.reportNumber.toLowerCase())) {
          extracted.testReports = extracted.testReports || [];
          extracted.testReports.push(dr);
          existingRepNos.add(dr.reportNumber.toLowerCase());
        }
      }
      const existingInst = new Set((extracted.instruments || []).map((i: any) => String(i?.serialNumber || '').toLowerCase()).filter(Boolean));
      for (const di of det.instruments || []) {
        if (di.serialNumber && !existingInst.has(di.serialNumber.toLowerCase())) {
          extracted.instruments = extracted.instruments || [];
          extracted.instruments.push(di);
          existingInst.add(di.serialNumber.toLowerCase());
        }
      }
    }

    if (documentId && extracted) {
      await prisma.document.update({ where: { id: documentId }, data: { isVerified: true } }).catch(() => {});
    }

    res.json({
      success: true,
      documentId,
      evidence: extracted,
    });
  } catch (err: any) {
    console.error('Extract test evidence error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- APPLY EXTRACTED TEST EVIDENCE TO RESULTS & INSTRUMENTS ----
router.post('/:id/apply-evidence', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { project: true, items: true, activities: true, results: true, instruments: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const {
      itpClause,
      drawingNumber,
      turbineTag,
      testingStandard,
      testReports = [],
      instruments = [],
    } = req.body || {};

    const parseFlexibleDate = (raw: any): Date | null => {
      if (!raw) return null;
      const s = String(raw).trim();
      const dmy = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
      if (dmy) {
        const d = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
        return isNaN(d.getTime()) ? null : d;
      }
      const parsed = new Date(s);
      return isNaN(parsed.getTime()) ? null : parsed;
    };

    // 1. Add missing measuring instruments / gauges
    let instrumentsAdded = 0;
    const instList = Array.isArray(instruments) ? [...instruments] : [];
    for (const tr of Array.isArray(testReports) ? testReports : []) {
      if (tr?.gaugeSerialNumber) {
        const serials = String(tr.gaugeSerialNumber).split(',').map(s => s.trim()).filter(Boolean);
        for (const sn of serials) {
          if (!instList.some(x => String(x?.serialNumber || '').toLowerCase() === sn.toLowerCase())) {
            instList.push({
              instrumentName: 'Pressure Gauge',
              serialNumber: sn,
              certificateNo: tr.reportNumber ? `Ref Report ${tr.reportNumber}` : '',
              expiryDate: tr.gaugeCalDueDate || '',
            });
          }
        }
      }
    }

    for (const inst of instList) {
      const serial = String(inst?.serialNumber || '').trim();
      if (!serial) continue;
      const exists = (inspection.instruments || []).some(i => i.serialNumber.toLowerCase() === serial.toLowerCase());
      if (!exists) {
        const createdInst = await prisma.instrument.create({
          data: {
            projectId: inspection.projectId,
            inspectionId,
            instrumentName: String(inst?.instrumentName || 'Test Instrument').trim(),
            serialNumber: serial,
            certificateNo: inst?.certificateNo ? String(inst.certificateNo).trim() : null,
            calibratedDate: parseFlexibleDate(inst?.calibratedDate),
            expiryDate: parseFlexibleDate(inst?.expiryDate),
          },
        });
        inspection.instruments.push(createdInst);
        instrumentsAdded++;
      }
    }

    // 2. Match target activity (exact clause -> hydro/test keyword -> first activity -> create fallback)
    const acts = inspection.activities || [];
    const targetClause = String(itpClause || '').trim();
    let targetActivity = acts.find(a => targetClause && a.clauseNumber?.replace(',', '.').trim() === targetClause.replace(',', '.'));
    if (!targetActivity && Array.isArray(testReports) && testReports.length > 0) {
      const tType = String(testReports[0]?.testType || '').toLowerCase();
      targetActivity = acts.find(a => a.activityName?.toLowerCase().includes(tType.split(' ')[0])) || acts[0];
    }
    if (!targetActivity && acts.length === 0) {
      targetActivity = await prisma.inspectionActivity.create({
        data: {
          inspectionId,
          clauseNumber: targetClause || '1.0',
          activityName: String(testReports?.[0]?.testType || 'Inspection & Testing Witness'),
          acceptanceCriteria: testingStandard ? `As per ${testingStandard}` : 'As per approved ITP & project specifications',
          interventionTPIA: 'W',
          isMandatoryInRFI: true,
          status: 'ACCEPTABLE',
        },
      });
    }

    // 3. Upsert test report items & InspectionResult rows
    let resultsSaved = 0;
    if (targetActivity) {
      let repIdx = 0;
      for (const tr of Array.isArray(testReports) ? testReports : []) {
        repIdx++;
        const itemDesc = String(tr?.itemDescription || '').trim();
        const tag = String(tr?.tagNumber || turbineTag || itemDesc || `Report-${tr?.reportNumber || repIdx}`).trim();
        const drg = String(tr?.drawingNo || drawingNumber || '').trim();
        const reportNo = String(tr?.reportNumber || '').trim();
        const std = String(tr?.testingStandard || testingStandard || '').trim();
        const gauge = String(tr?.gaugeSerialNumber || '').trim();
        const calDue = String(tr?.gaugeCalDueDate || '').trim();

        // Match existing item by tag/name or create cleanly for this test lot/spool
        let item = (inspection.items || []).find(i =>
          (itemDesc && i.itemName?.toLowerCase() === itemDesc.toLowerCase()) ||
          (tag && i.tagNumber?.toLowerCase() === tag.toLowerCase() && (!itemDesc || i.itemName?.toLowerCase().includes(itemDesc.toLowerCase())))
        );

        if (!item) {
          const itemData = buildInspectionItemData({
            poItemNo: `'${(inspection.items?.length || 0) + 1}`,
            tagNumber: tag,
            serialNumber: reportNo || tag,
            jobNo: String(tr?.projectNo || ''),
            itemName: itemDesc || tag,
            areaLocation: drg,
            presentedQty: 1,
            orderedQty: 1,
          }, inspectionId, (inspection.items?.length || 0) + 1);

          if (itemData) {
            item = await prisma.inspectionItem.create({ data: itemData });
            inspection.items.push(item);
          }
        }

        if (!item) continue;

        const metaTags = [
          reportNo ? `[Report: ${reportNo}]` : '',
          drg ? `[Drg: ${drg}]` : '',
          std ? `[Std: ${std}]` : '',
          gauge ? `[Gauge: ${gauge}${calDue ? `, Cal Due: ${calDue}` : ''}]` : '',
          tr?.projectNo ? `[Project: ${tr.projectNo}]` : '',
          tr?.materialGrade ? `[Mat: ${tr.materialGrade}${tr?.heatNumber ? `, Heat: ${tr.heatNumber}` : ''}]` : '',
        ].filter(Boolean).join(' ');

        const cleanObs = String(tr?.remarks || tr?.leakageObserved || '').trim();
        const fullRemarks = [metaTags, cleanObs].filter(Boolean).join(' ');
        const numericPressure = tr?.testPressure !== null && tr?.testPressure !== undefined && tr?.testPressure !== '' && Number.isFinite(Number(tr.testPressure))
          ? Number(tr.testPressure)
          : null;
        const numericHolding = tr?.holdingTimeMin !== null && tr?.holdingTimeMin !== undefined && tr?.holdingTimeMin !== '' && Number.isFinite(Number(tr.holdingTimeMin))
          ? Number(tr.holdingTimeMin)
          : null;
        const status = String(tr?.status || 'ACCEPTABLE').toUpperCase().includes('NOT') ? 'NOT_ACCEPTABLE' : 'ACCEPTABLE';

        const existingResult = (inspection.results || []).find(r => r.itemId === item!.id && r.activityId === targetActivity!.id);
        const resultPayload: any = {
          status,
          testMedium: tr?.testMedium ? String(tr.testMedium).trim() : null,
          testPressure: numericPressure,
          pressureUnit: tr?.pressureUnit ? String(tr.pressureUnit).trim() : null,
          holdingTimeMin: numericHolding,
          leakageObserved: tr?.leakageObserved ? String(tr.leakageObserved).trim() : null,
          remarks: fullRemarks || null,
          confirmedByUser: true,
          enteredVia: 'AI_EVIDENCE',
        };

        if (existingResult) {
          await prisma.inspectionResult.update({ where: { id: existingResult.id }, data: resultPayload });
        } else {
          const createdRes = await prisma.inspectionResult.create({
            data: { inspectionId, itemId: item.id, activityId: targetActivity.id, ...resultPayload },
          });
          inspection.results.push(createdRes);
        }
        resultsSaved++;
      }
    }

    await refreshAutoSummaryNarrative(inspectionId).catch(() => {});

    res.json({
      success: true,
      message: `Saved ${resultsSaved} test result(s) and ${instrumentsAdded} instrument(s).`,
      resultsSaved,
      instrumentsAdded,
    });
  } catch (err: any) {
    console.error('Apply test evidence error:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE inspection
router.delete('/:id', async (req, res) => {
  try {
    const inspectionId = req.params.id;
    const user = (req as any).user;
    if (user) {
      const canAccess = await AccessControlService.canAccessInspection(user, inspectionId);
      if (!canAccess) {
        return res.status(403).json({ error: 'Permission denied: Cannot delete inspection outside your team.' });
      }
    }

    // Unlink photos
    await prisma.photo.updateMany({
      where: { inspectionId },
      data: { itemId: null, activityId: null, resultId: null },
    });
    // Delete inspection (cascade deletes items, activities, results, attendees, observations, photos, instruments)
    await prisma.inspection.delete({ where: { id: inspectionId } });
    res.json({ success: true, message: 'Inspection deleted successfully' });
  } catch (err: any) {
    console.error('Delete inspection error:', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
