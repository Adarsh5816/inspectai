import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import prisma from '../db/prisma';
import { DocumentService } from '../services/documentService';
import { AIService } from '../services/aiService';
import { AccessControlService } from '../services/accessControlService';
import { ReportService } from '../services/reportService';

const router = Router();
const storageDir = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');

function resolveInspectionItemTag(item: any): string {
  const raw =
    item?.tagNumber ??
    item?.tagNo ??
    item?.tag_no ??
    item?.tag ??
    item?.equipmentTag ??
    item?.tag_number ??
    item?.serialNumber ??
    item?.serialNo ??
    item?.itemName ??
    item?.description ??
    item?.desc ??
    '';
  const cleaned = String(raw).trim();
  return cleaned === '-' || cleaned === 'N/A' ? '' : cleaned;
}

function parseItemQty(val: any, fallback: number): number {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function buildInspectionItemData(item: any, inspectionId: string, fallbackIndex = 1) {
  const tagNumber = resolveInspectionItemTag(item);
  if (!tagNumber) return null;
  const qty = parseItemQty(item?.presentedQty ?? item?.orderedQty ?? item?.quantity ?? item?.qty, 1);
  const orderedQty = parseItemQty(item?.orderedQty ?? item?.quantity ?? item?.qty, qty);
  return {
    inspectionId,
    poItemNo: String(item?.poItemNo ?? item?.itemNo ?? item?.item_no ?? `'${fallbackIndex}`).trim() || `'${fallbackIndex}`,
    tagNumber,
    serialNumber: String(item?.serialNumber ?? item?.serialNo ?? item?.serial_no ?? '').trim(),
    jobNo: String(item?.jobNo ?? '').trim(),
    itemName: String(item?.itemName ?? item?.description ?? item?.desc ?? tagNumber).trim() || tagNumber,
    valveSeries: item?.valveSeries !== undefined ? String(item.valveSeries || '').trim() : '',
    sizeInch: item?.sizeInch !== undefined ? String(item.sizeInch || '').trim() : '',
    rating: item?.rating !== undefined ? String(item.rating || '').trim() : '',
    bodyMaterial: item?.bodyMaterial !== undefined ? String(item.bodyMaterial || '').trim() : '',
    ...(item?.areaLocation !== undefined ? { areaLocation: String(item.areaLocation || '').trim() } : {}),
    orderedQty,
    presentedQty: qty,
    acceptedThisVisit: parseItemQty(item?.acceptedThisVisit, qty),
    acceptedToDate: parseItemQty(item?.acceptedToDate, qty),
  };
}

/**
 * Re-synthesize summaryNarrative when it is empty or was auto-generated,
 * so Overview & Report always reflect the current selected activities.
 */
async function refreshAutoSummaryNarrative(inspectionId: string) {
  const insp = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    include: {
      project: true,
      items: true,
      activities: true,
      results: true,
    },
  });
  if (!insp) return;

  const reportService = new ReportService();
  if (!insp.summaryNarrative || reportService.isAutoSynthesizedSummary(insp.summaryNarrative)) {
    const freshSummary = reportService.synthesizeInspectionSummary(insp, insp.project);
    await prisma.inspection.update({
      where: { id: inspectionId },
      data: { summaryNarrative: freshSummary },
    });
  }
}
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
        documents: { include: { extractions: true }, orderBy: { uploadedAt: 'desc' } },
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

    // Auto-pick existing Project ITP (if already uploaded to the project)
    let finalInspection: any = inspection;
    if (projectId) {
      try {
        const itpDoc = await prisma.document.findFirst({
          where: { projectId, documentType: 'ITP' },
          include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
          orderBy: { uploadedAt: 'desc' },
        });
        if (itpDoc) {
          let itpData: any = {};
          if (itpDoc.extractions?.[0]?.extractedData) {
            try { itpData = JSON.parse(itpDoc.extractions[0].extractedData); } catch {}
          } else {
            const docSvc = new DocumentService();
            const proc = await docSvc.processDocument(itpDoc.id, path.resolve(itpDoc.storageKey), 'ITP');
            itpData = proc?.extractedData || {};
          }

          const itpNo = itpData.itpNumber || itpData.docNo || '';
          const itpRev = itpData.revision || itpData.itpRevision || '';
          const matDesc = itpData.materialDescription || '';

          finalInspection = await prisma.inspection.update({
            where: { id: inspection.id },
            data: {
              itpDocumentId: itpDoc.id,
              ...(itpNo && { itpNumber: String(itpNo) }),
              ...(itpRev && { itpRevision: String(itpRev) }),
              ...(matDesc && !inspection.materialDescription && { materialDescription: String(matDesc) }),
            },
            include: {
              project: true,
              itpDocument: true,
              inspector: { select: { id: true, fullName: true, email: true, role: true } },
              documents: { include: { extractions: true } },
            },
          });

          // Enrich empty Project stakeholder fields from ITP
          const proj = finalInspection.project;
          if (proj && (itpData.client || itpData.clientName || itpData.vendor || itpData.supplierName || itpData.contractor)) {
            await prisma.project.update({
              where: { id: projectId },
              data: {
                ...(!proj.customerName && (itpData.client || itpData.clientName) ? { customerName: String(itpData.client || itpData.clientName) } : {}),
                ...(!proj.supplierName && (itpData.vendor || itpData.supplierName) ? { supplierName: String(itpData.vendor || itpData.supplierName) } : {}),
                ...(!proj.epcContractor && itpData.contractor ? { epcContractor: String(itpData.contractor) } : {}),
              },
            }).catch(() => {});
          }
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

// AUTOFILL inspection summary narrative from ITP, items, vendor and location
router.post('/:id/autofill-summary', async (req, res) => {
  try {
    const inspection = await prisma.inspection.findUnique({
      where: { id: req.params.id },
      include: {
        project: true,
        items: true,
        activities: true,
        results: true,
        inspector: true,
      },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const reportService = new ReportService();
    const summaryNarrative = reportService.synthesizeInspectionSummary(inspection, inspection.project);

    const updated = await prisma.inspection.update({
      where: { id: req.params.id },
      data: { summaryNarrative },
    });

    res.json({ success: true, summaryNarrative: updated.summaryNarrative });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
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

    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { items: true, activities: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const document = await prisma.document.findUnique({
      where: { id: documentId },
      include: { extractions: true },
    });
    if (!document) return res.status(404).json({ error: 'Document not found' });

    // Always process with latest parser to guarantee fresh, clean extraction
    const docSvc = new DocumentService();
    const result = await docSvc.processDocument(document.id, path.resolve(document.storageKey), 'RFI');
    const extractedData = result.extractedData;

    let itemsAdded = 0;
    let activitiesAdded = 0;

    // 1. Add Items (strictly from RFI, or fall back to linked Offer List if no material details in RFI)
    let itemsToProcess = extractedData.items || [];
    const rfiHasNoDetails = extractedData.rfiHasNoDetails || itemsToProcess.length === 0 || itemsToProcess.some((i: any) => i.isPlaceholder);

    let linkedOfferDocId = inspection.offerDocumentId;
    if (rfiHasNoDetails && !linkedOfferDocId) {
      // Find an offer list in the same project if not yet linked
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
      // Clause: If no material details available in RFI, pick up from linked Offer List!
      try {
        const offerDoc = await prisma.document.findUnique({ where: { id: linkedOfferDocId } });
        if (offerDoc) {
          const offerExt = await docSvc.extractTextFromFile(path.resolve(offerDoc.storageKey));
          const parsedOffer = docSvc.parseOfferList(offerExt.rawText, [], [], offerExt.tables || []);
          if (parsedOffer.newItems && parsedOffer.newItems.length > 0) {
            itemsToProcess = parsedOffer.newItems;
            console.log(`[import-rfi] Auto-fallback to Offer List: picked up ${parsedOffer.newItems.length} items from ${offerDoc.originalFilename}.`);
            
            // Auto link offerDocId if not linked
            if (!inspection.offerDocumentId) {
              await prisma.inspection.update({
                where: { id: inspectionId },
                data: { offerDocumentId: linkedOfferDocId },
              });
            }

            // Also enrich project if offer list has customer / supplier details
            if (parsedOffer.customerName || parsedOffer.poNumber || parsedOffer.supplierName) {
              await prisma.project.update({
                where: { id: inspection.projectId },
                data: {
                  ...(parsedOffer.customerName && { customerName: parsedOffer.customerName }),
                  ...(parsedOffer.poNumber && { poNumber: parsedOffer.poNumber }),
                  ...(parsedOffer.supplierName && { supplierName: parsedOffer.supplierName }),
                },
              }).catch(() => {});
            }
          }
        }
      } catch (err) {
        console.warn('Could not auto-fetch offer list items in import-rfi:', err);
      }
    }

    if (itemsToProcess && Array.isArray(itemsToProcess) && itemsToProcess.length > 0) {
      let itemIdx = 0;
      for (const item of itemsToProcess) {
        itemIdx++;
        const itemData = buildInspectionItemData(item, inspectionId, itemIdx);
        if (!itemData) continue;
        const existing = inspection.items.find(i => i.tagNumber === itemData.tagNumber || (itemData.serialNumber && i.serialNumber === itemData.serialNumber));
        if (!existing) {
          const created = await prisma.inspectionItem.create({ data: itemData });
          inspection.items.push(created);
          itemsAdded++;
        }
      }
    }

    // 2. Add Activities (strictly as per RFI!)
    const rawActs = extractedData.activities || extractedData.activities_requested || [];
    const normalizedActivities = Array.isArray(rawActs)
      ? rawActs
          .map((a: any, idx: number) => {
            const rawClause = (a.clauseNumber || a.clause || a.itp_step_no || a.step || a.clause_no || `Scope-${idx + 1}`).toString().replace(',', '.').trim();
            let rawName = (a.activityName || a.activity || a.description || a.desc || a.name || '').toString().trim();
            // Clean up rawName: remove trailing tabs, numbers, and dates
            rawName = rawName.split('\t')[0].trim();
            rawName = rawName.replace(/^P\.O\.\s*item\(s\):?\s*/i, '').trim();
            return {
              clauseNumber: rawClause,
              activityName: rawName,
              acceptanceCriteria: a.acceptanceCriteria || a.acceptance_criteria || 'Conform to approved ITP & project specifications',
              interventionTPIA: a.interventionTPIA || a.interventionPoint || a.intervention || 'W',
              isMandatoryInRFI: true,
            };
          })
          .filter((a: any) => {
            if (a.activityName.length < 3) return false;
            if (a.clauseNumber === '3.2') return false;
            if (/^\d{2}\.\d{4}$/.test(a.clauseNumber)) return false; // filters out dates like 02.2026
            if (a.activityName.toLowerCase().startsWith('p.o. item')) return false;
            return true;
          })
      : [];

    if (normalizedActivities.length > 0) {
      for (const act of normalizedActivities) {
        const clause = act.clauseNumber;
        const name = act.activityName || `Clause ${clause}`;
        if (!clause) continue;

        const existing = await prisma.inspectionActivity.findFirst({
          where: {
            inspectionId,
            clauseNumber: clause,
          },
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
          activitiesAdded++;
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
          activitiesAdded++;
        }
      }

      // If an ITP document is already linked, immediately enrich the RFI activities with criteria from the ITP!
      if (inspection.itpDocumentId) {
        try {
          const itpDoc = await prisma.document.findUnique({
            where: { id: inspection.itpDocumentId },
            include: { extractions: true },
          });
          if (itpDoc && itpDoc.extractions && itpDoc.extractions.length > 0) {
            const itpData = JSON.parse(itpDoc.extractions[0].extractedData);
            const clauses = itpData.clauses || itpData.activities || [];
            const currentActs = await prisma.inspectionActivity.findMany({ where: { inspectionId } });
            for (const cAct of currentActs) {
              const cNorm = (cAct.clauseNumber || '').replace(',', '.').trim();
              const cName = (cAct.activityName || '').toLowerCase();
              const match = clauses.find((c: any) => {
                const num = (c.clauseNumber || '').replace(',', '.').trim();
                const desc = (c.activityDescription || '').toLowerCase();
                return num === cNorm || (cName.includes('visual') && (num === '19.9' || num === '19.5' || desc.includes('visual'))) || (cName.includes('pmi') && (num === '19.6' || num === '19.61' || desc.includes('pmi')));
              });
              if (match) {
                await prisma.inspectionActivity.update({
                  where: { id: cAct.id },
                  data: {
                    acceptanceCriteria: match.acceptanceCriteria || match.referenceDocument || cAct.acceptanceCriteria,
                    interventionTPIA: match.interventionTPIA || cAct.interventionTPIA || 'W',
                  },
                });
              }
            }
          }
        } catch (e) {
          console.warn('Could not auto-enrich RFI activities with ITP:', e);
        }
      }
    }

    // Determine effective report number and inspection start date
    const shouldUpdateReportNum = extractedData.rfiNumber && (!inspection.reportNumber || inspection.reportNumber === '001' || inspection.reportNumber.startsWith('IR-001') || inspection.reportNumber.startsWith('001'));
    let newStartDate = inspection.startDate;
    const rawDate = extractedData.inspectionDates || extractedData.inspectionDate;
    if (rawDate) {
      const match = rawDate.match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/);
      if (match) {
        const d = parseInt(match[1], 10);
        const m = parseInt(match[2], 10) - 1;
        const y = parseInt(match[3], 10) < 100 ? 2000 + parseInt(match[3], 10) : parseInt(match[3], 10);
        const parsed = new Date(y, m, d);
        if (!isNaN(parsed.getTime())) {
          newStartDate = parsed;
        }
      }
    }

    // Merge RFI number into notificationNo
    let combinedNotificationNo = inspection.notificationNo || '';
    if (extractedData.rfiNumber) {
      const existing = (combinedNotificationNo || '').split(/[,&]/).map(s => s.trim().toLowerCase());
      if (!existing.includes(extractedData.rfiNumber.trim().toLowerCase())) {
        combinedNotificationNo = combinedNotificationNo ? `${combinedNotificationNo}, ${extractedData.rfiNumber.trim()}` : extractedData.rfiNumber.trim();
      }
    }

    // Ensure document is linked to this inspection
    await prisma.document.update({
      where: { id: document.id },
      data: { inspectionId },
    }).catch(() => {});

    // Link RFI document and update Inspection metadata
    await prisma.inspection.update({
      where: { id: inspectionId },
      data: {
        ...(inspection.rfiDocumentId ? {} : { rfiDocumentId: document.id }),
        location: extractedData.inspectionLocation || inspection.location,
        ...(shouldUpdateReportNum && { reportNumber: extractedData.rfiNumber }),
        notificationNo: combinedNotificationNo,
        ...(newStartDate && { startDate: newStartDate }),
        ...(extractedData.inspectionDates && { inspectionDates: extractedData.inspectionDates }),
        ...(extractedData.itpReference && { itpNumber: extractedData.itpReference }),
        ...(extractedData.itpRevision && { itpRevision: extractedData.itpRevision }),
        ...(extractedData.materialDescription && { materialDescription: extractedData.materialDescription }),
      },
    });

    // Update parent Project details from RFI
    if (extractedData.projectName || extractedData.projectNumber || extractedData.poNumber || extractedData.supplierName || extractedData.clientName || extractedData.customerName || extractedData.contractorName || extractedData.contactPerson) {
      try {
        await prisma.project.update({
          where: { id: inspection.projectId },
          data: {
            ...(extractedData.projectName && { projectName: extractedData.projectName }),
            ...(extractedData.projectNumber && { projectNumber: extractedData.projectNumber }),
            ...(extractedData.poNumber && { poNumber: extractedData.poNumber }),
            ...((extractedData.clientName || extractedData.customerName) && { customerName: extractedData.clientName || extractedData.customerName }),
            ...((extractedData.contractorName || extractedData.epcContractor) && { epcContractor: extractedData.contractorName || extractedData.epcContractor }),
            ...((extractedData.supplierName || extractedData.vendorName) && { supplierName: extractedData.supplierName || extractedData.vendorName }),
            ...(extractedData.contactPerson && { contactPerson: extractedData.contactPerson }),
            ...(extractedData.inspectionLocation && { supplierAddress: extractedData.inspectionLocation }),
          },
        });
      } catch (e) {
        console.warn('Could not update project details:', e);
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
      },
    });

    res.json({
      success: true,
      message: `Successfully imported ${activitiesAdded} activities and ${itemsAdded} items from RFI.`,
      itemsAdded,
      activitiesAdded,
      inspection: updated,
    });
  } catch (err: any) {
    console.error('Import RFI error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---- AUTOMATIC IMPORT FROM ITP ----
router.post('/:id/import-itp', async (req, res) => {
  try {
    const { documentId } = req.body;
    const inspectionId = req.params.id;

    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: { activities: true },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const document = await prisma.document.findUnique({
      where: { id: documentId },
      include: { extractions: true },
    });
    if (!document) return res.status(404).json({ error: 'ITP Document not found' });

    let extractedData: any = {};
    if (document.extractions && document.extractions.length > 0) {
      try {
        extractedData = JSON.parse(document.extractions[0].extractedData);
      } catch {
        extractedData = {};
      }
    }

    if (!extractedData.clauses || extractedData.clauses.length === 0) {
      const docSvc = new DocumentService();
      const result = await docSvc.processDocument(document.id, path.resolve(document.storageKey), 'ITP');
      extractedData = result.extractedData;
    }

    // Helper to find matching ITP clause for an activity
    const findMatchingClause = (act: any, clauses: any[]) => {
      const actClause = (act.clauseNumber || '').replace(',', '.').trim();
      const actName = (act.activityName || '').toLowerCase().trim();

      // Exact clause match
      let found = clauses.find((c: any) => (c.clauseNumber || '').replace(',', '.').trim() === actClause);
      if (found) return found;

      // Match by keyword for standard inspection disciplines
      if (actName.includes('visual') || actName.includes('dimension')) {
        found = clauses.find((c: any) => {
          const num = (c.clauseNumber || '').replace(',', '.').trim();
          const desc = (c.activityDescription || '').toLowerCase();
          return num === '19.9' || num === '19.5' || desc.includes('visual') || desc.includes('dimensional');
        });
        if (found) return found;
      }

      if (actName.includes('pmi') || actName.includes('positive material')) {
        found = clauses.find((c: any) => {
          const num = (c.clauseNumber || '').replace(',', '.').trim();
          const desc = (c.activityDescription || '').toLowerCase();
          return num === '19.6' || num === '19.61' || desc.includes('pmi') || desc.includes('positive material');
        });
        if (found) return found;
      }

      // Residual magnetism check
      if (actName.includes('magnetism') || actName.includes('residual')) {
        found = clauses.find((c: any) => {
          const desc = (c.activityDescription || c.activityName || '').toLowerCase();
          return desc.includes('magnetism') || desc.includes('residual');
        });
        if (found) return found;
      }

      // Ferrite check
      if (actName.includes('ferrite')) {
        found = clauses.find((c: any) => {
          const desc = (c.activityDescription || c.activityName || '').toLowerCase();
          return desc.includes('ferrite');
        });
        if (found) return found;
      }

      // Hardness test
      if (actName.includes('hardness')) {
        found = clauses.find((c: any) => {
          const desc = (c.activityDescription || c.activityName || '').toLowerCase();
          return desc.includes('hardness');
        });
        if (found) return found;
      }

      // Dynamic Balancing
      if (actName.includes('balanc')) {
        found = clauses.find((c: any) => {
          const desc = (c.activityDescription || c.activityName || '').toLowerCase();
          return desc.includes('balanc');
        });
        if (found) return found;
      }

      // Overspeed test
      if (actName.includes('overspeed') || actName.includes('over speed')) {
        found = clauses.find((c: any) => {
          const desc = (c.activityDescription || c.activityName || '').toLowerCase();
          return desc.includes('overspeed') || desc.includes('over speed');
        });
        if (found) return found;
      }

      // Hydrostatic / Pressure test
      if (actName.includes('hydro') || actName.includes('pressure test')) {
        found = clauses.find((c: any) => {
          const desc = (c.activityDescription || c.activityName || '').toLowerCase();
          return desc.includes('hydro') || desc.includes('pressure test');
        });
        if (found) return found;
      }

      // Painting / Coating / DFT
      if (actName.includes('paint') || actName.includes('coating') || actName.includes('dft')) {
        found = clauses.find((c: any) => {
          const desc = (c.activityDescription || c.activityName || '').toLowerCase();
          return desc.includes('paint') || desc.includes('coating') || desc.includes('dft');
        });
        if (found) return found;
      }

      // General word overlap match
      const actWords = actName.split(/[\s,/-]+/).filter((w: string) => w.length > 3 && !['test', 'inspection', 'check', 'clause'].includes(w));
      if (actWords.length > 0) {
        let bestMatch: any = null;
        let maxOverlap = 0;
        for (const c of clauses) {
          const cText = `${c.activityDescription || ''} ${c.activityName || ''}`.toLowerCase();
          const overlap = actWords.filter((w: string) => cText.includes(w)).length;
          if (overlap > maxOverlap) {
            maxOverlap = overlap;
            bestMatch = c;
          }
        }
        if (maxOverlap >= 1 && bestMatch) {
          return bestMatch;
        }
      }

      return null;
    };

    let enrichedCount = 0;
    let activitiesAdded = 0;
    const itpClauses = extractedData.clauses || extractedData.activities || [];

    // CRITICAL USER CLAUSE:
    // "The activites should be picked from RFI and other details like the sope, documents used all this info should be from ITP bacuse ITP will have all the activites. Engineers would need only the activites as per RFI"
    if (inspection.activities && inspection.activities.length > 0) {
      // Enrich ONLY the existing RFI activities with ITP reference documents, acceptance criteria, and intervention points!
      for (const act of inspection.activities) {
        const match = findMatchingClause(act, itpClauses);
        if (match) {
          const matchClause = (match.clauseNumber || match.clause || '').toString().trim();
          const shouldUpdateClause = matchClause && (
            act.clauseNumber.startsWith('Scope-') ||
            act.clauseNumber.startsWith('Act-') ||
            act.clauseNumber === '001' ||
            /^\d{2}\.\d{4}$/.test(act.clauseNumber)
          );
          await prisma.inspectionActivity.update({
            where: { id: act.id },
            data: {
              ...(shouldUpdateClause && { clauseNumber: matchClause }),
              acceptanceCriteria: match.acceptanceCriteria || match.referenceDocument || act.acceptanceCriteria,
              interventionTPIA: match.interventionTPIA || act.interventionTPIA || 'W',
            },
          });
          enrichedCount++;
        }
      }
    } else {
      // If inspection had NO activities at all, import from ITP
      if (Array.isArray(itpClauses)) {
        for (const c of itpClauses) {
          const clauseNum = (c.clauseNumber || c.clause || '').replace(',', '.').trim();
          const name = c.activityDescription || c.activityName || c.name || '';
          if (!clauseNum) continue;

          await prisma.inspectionActivity.create({
            data: {
              inspectionId,
              clauseNumber: clauseNum,
              activityName: name || `Clause ${clauseNum}`,
              acceptanceCriteria: c.acceptanceCriteria || 'Conform to approved ITP & project specifications',
              interventionTPIA: c.interventionTPIA || 'W',
              status: 'PENDING',
            },
          });
          activitiesAdded++;
        }
      }
    }

    // Link ITP document, update itpNumber, and store applicable standards/drawings
    const stdsJson = extractedData.standards && extractedData.standards.length > 0 ? JSON.stringify(extractedData.standards) : undefined;
    const dwgsJson = extractedData.drawings && extractedData.drawings.length > 0 ? JSON.stringify(extractedData.drawings) : undefined;

    await prisma.document.update({
      where: { id: document.id },
      data: { inspectionId },
    }).catch(() => {});

    await prisma.inspection.update({
      where: { id: inspectionId },
      data: {
        itpDocumentId: document.id,
        ...(extractedData.itpNumber && { itpNumber: extractedData.itpNumber }),
        ...(extractedData.revision && { itpRevision: extractedData.revision }),
        ...(stdsJson && { applicableStandards: stdsJson }),
        ...(dwgsJson && { applicableDrawings: dwgsJson }),
      },
    });

    if (extractedData.clientName || extractedData.customerName || extractedData.contractorName || extractedData.supplier) {
      await prisma.project.update({
        where: { id: inspection.projectId },
        data: {
          ...((extractedData.clientName || extractedData.customerName) && { customerName: extractedData.clientName || extractedData.customerName }),
          ...((extractedData.contractorName || extractedData.epcContractor) && { epcContractor: extractedData.contractorName || extractedData.epcContractor }),
          ...((extractedData.supplier || extractedData.supplierName) && { supplierName: extractedData.supplier || extractedData.supplierName }),
        },
      }).catch(() => {});
    }

    await refreshAutoSummaryNarrative(inspectionId).catch(() => {});

    const updated = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        activities: true,
        itpDocument: true,
      },
    });

    res.json({
      success: true,
      message: enrichedCount > 0
        ? `Successfully enriched ${enrichedCount} RFI activities with ITP reference documents, acceptance criteria, and intervention points. (Only RFI activities retained as per inspection scope).`
        : `Successfully imported ${activitiesAdded} activities from ITP.`,
      activitiesAdded,
      enrichedCount,
      itpNumber: extractedData.itpNumber || inspection.itpNumber,
      inspection: updated,
    });
  } catch (err: any) {
    console.error('Import ITP error:', err);
    res.status(500).json({ error: err.message });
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

    const docService = new DocumentService();
    const extractionResult = await docService.processDocument(document.id, path.resolve(document.storageKey), document.documentType);
    await prisma.document.update({ where: { id: document.id }, data: { isVerified: true } });

    // If RFI, automatically trigger import
    if (documentType === 'RFI') {
      const extractedData = extractionResult.extractedData || {};
      let itemsToProcess = extractedData.items || [];
      if (itemsToProcess && Array.isArray(itemsToProcess) && itemsToProcess.length > 0) {
        let itemIdx = 0;
        for (const item of itemsToProcess) {
          itemIdx++;
          const itemData = buildInspectionItemData(item, inspection.id, itemIdx);
          if (!itemData) continue;
          const existingItem = await prisma.inspectionItem.findFirst({
            where: {
              inspectionId: inspection.id,
              OR: [{ tagNumber: itemData.tagNumber }, ...(itemData.serialNumber ? [{ serialNumber: itemData.serialNumber }] : [])],
            },
          });
          if (!existingItem) {
            await prisma.inspectionItem.create({ data: itemData });
          }
        }
      }

      // Add activities
      const rawActs = extractedData.activities || extractedData.activities_requested || [];
      if (Array.isArray(rawActs) && rawActs.length > 0) {
        for (let idx = 0; idx < rawActs.length; idx++) {
          const a = rawActs[idx];
          const rawClause = (a.clauseNumber || a.clause || a.itp_step_no || a.step || a.clause_no || `Scope-${idx + 1}`).toString().replace(',', '.').trim();
          let rawName = (a.activityName || a.activity || a.description || a.desc || a.name || '').toString().trim();
          rawName = rawName.split('\t')[0].trim();
          rawName = rawName.replace(/^P\.O\.\s*item\(s\):?\s*/i, '').trim();
          if (!rawClause || rawName.length < 3 || rawClause === '3.2' || /^\d{2}\.\d{4}$/.test(rawClause)) continue;

          const existingAct = await prisma.inspectionActivity.findFirst({
            where: { inspectionId: inspection.id, clauseNumber: rawClause },
          });
          if (!existingAct) {
            await prisma.inspectionActivity.create({
              data: {
                inspectionId: inspection.id,
                clauseNumber: rawClause,
                activityName: rawName,
                acceptanceCriteria: a.acceptanceCriteria || a.acceptance_criteria || 'Conform to approved ITP & project specifications',
                interventionTPIA: a.interventionTPIA || 'W',
                status: 'PENDING',
                isMandatoryInRFI: true,
              },
            });
          }
        }
      }

      // Update RFI numbers into notificationNo
      let combinedNotice = inspection.notificationNo || '';
      if (extractedData.rfiNumber) {
        const existingNotices = (combinedNotice || '').split(/[,&]/).map(s => s.trim().toLowerCase());
        if (!existingNotices.includes(extractedData.rfiNumber.trim().toLowerCase())) {
          combinedNotice = combinedNotice ? `${combinedNotice}, ${extractedData.rfiNumber.trim()}` : extractedData.rfiNumber.trim();
        }
      }

      await prisma.inspection.update({
        where: { id: inspection.id },
        data: {
          ...(inspection.rfiDocumentId ? {} : { rfiDocumentId: document.id }),
          location: extractedData.inspectionLocation || inspection.location,
          notificationNo: combinedNotice,
          ...(extractedData.materialDescription && { materialDescription: extractedData.materialDescription }),
        },
      });
    } else if (documentType === 'ITP') {
      const extractedData = extractionResult.extractedData || {};
      const clauses = extractedData.clauses || [];
      if (Array.isArray(clauses) && clauses.length > 0) {
        const currentActivities = await prisma.inspectionActivity.findMany({ where: { inspectionId: inspection.id } });
        for (const cAct of currentActivities) {
          const cNorm = (cAct.clauseNumber || '').replace(',', '.').trim();
          const match = clauses.find((c: any) => (c.clauseNumber || '').replace(',', '.').trim() === cNorm);
          if (match) {
            await prisma.inspectionActivity.update({
              where: { id: cAct.id },
              data: {
                acceptanceCriteria: match.acceptanceCriteria || match.referenceDocument || cAct.acceptanceCriteria,
                interventionTPIA: match.interventionTPIA || cAct.interventionTPIA || 'W',
              },
            });
          }
        }
      }

      await prisma.inspection.update({
        where: { id: inspection.id },
        data: {
          itpDocumentId: document.id,
          ...(extractedData.itpNumber && { itpNumber: extractedData.itpNumber }),
          ...(extractedData.revision && { itpRevision: extractedData.revision }),
        },
      });
    }

    const refreshed = await prisma.inspection.findUnique({
      where: { id: inspection.id },
      include: {
        project: true,
        items: true,
        activities: true,
        documents: { include: { extractions: true }, orderBy: { uploadedAt: 'desc' } },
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
    res.status(500).json({ error: err.message });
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
    const result = await docSvc.processDocument(document.id, path.resolve(document.storageKey), 'RFI');
    const extractedData = result.extractedData;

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
          const offerExt = await docSvc.extractTextFromFile(path.resolve(offerDoc.storageKey));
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
    if (Array.isArray(rawRecallActs) && rawRecallActs.length > 0) {
      for (const act of rawRecallActs) {
        const clause = (act.clauseNumber || act.clause || act.itp_step_no || act.step || '').toString().replace(',', '.').trim();
        const name = (act.activityName || act.activity || act.description || act.desc || act.name || `Clause ${clause}`).toString().trim();
        if (!clause || clause === '3.2') continue;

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
              interventionTPIA: act.interventionTPIA || act.interventionPoint || 'W',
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
      const extracted = await docService.extractTextFromFile(filePathToScan);
      rawText = String(extracted?.rawText || '');
      tables = extracted?.tables || [];
    } else if (documentId) {
      // User picked an existing document
      const doc = await prisma.document.findUnique({ where: { id: documentId } });
      if (!doc) return res.status(404).json({ error: 'Document not found' });
      filePathToScan = path.resolve(doc.storageKey);
      const extracted = await docService.extractTextFromFile(filePathToScan);
      rawText = String(extracted?.rawText || '');
      tables = extracted?.tables || [];
    } else if (req.body.offerText) {
      // User pasted text directly
      rawText = String(req.body.offerText);
    } else {
      return res.status(400).json({ error: 'Please upload a file, select a document, or paste the offer text.' });
    }

    let parseResult = docService.parseOfferList(rawText, inspection.items || [], inspection.activities || [], tables);

    // Multimodal fallback for scanned PDF / image Offer Lists when deterministic extraction found no items
    const hasParsedItems = (parseResult.newItems?.length || 0) > 0 || (parseResult.matchedItemIds?.length || 0) > 0;
    if (!hasParsedItems && rawText.trim().length < 100 && filePathToScan && fs.existsSync(filePathToScan)) {
      if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0) {
        try {
          const aiService = new AIService();
          const aiOffer = await aiService.extractOfferListFromDocumentFile(filePathToScan);
          if (aiOffer && Object.keys(aiOffer).length > 0) {
            parseResult = docService.parseOfferListFromAi(aiOffer, inspection.items || [], inspection.activities || []);
          }
        } catch (aiErr: any) {
          console.warn('[parse-offer-list] AI scanned-document fallback failed:', aiErr?.message);
        }
      } else {
        parseResult.isScannedWithoutAi = true;
        parseResult.summary = 'This file appears to be a scanned PDF/image with no embedded text. Configure GEMINI_API_KEY for automatic OCR extraction, or paste the copied offer table text.';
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

    if (!process.env.GEMINI_API_KEY || !process.env.GEMINI_API_KEY.trim()) {
      return res.status(400).json({ error: 'GEMINI_API_KEY is required to analyze scanned or unstructured test report PDFs.' });
    }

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
      filePath = path.resolve(req.file.path);
    } else if (documentId) {
      const doc = await prisma.document.findUnique({ where: { id: documentId } });
      if (!doc) return res.status(404).json({ error: 'Document not found' });
      filePath = path.resolve(doc.storageKey);
    } else {
      return res.status(400).json({ error: 'Please upload or select a Test Report / Dossier file.' });
    }

    const docService = new DocumentService();
    let rawText = '';
    try {
      const ext = await docService.extractTextFromFile(filePath);
      rawText = String(ext?.rawText || '');
    } catch { /* fallback to multimodal */ }

    const aiService = new AIService();
    const extracted = await aiService.extractTestEvidenceFromFile(filePath, rawText);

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
