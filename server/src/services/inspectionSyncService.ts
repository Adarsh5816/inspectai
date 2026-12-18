import fs from 'fs';
import prisma from '../db/prisma';
import { DocumentService } from './documentService';
import { ReportService } from './reportService';

export class SyncHttpError extends Error {
  public statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function resolveInspectionItemTag(item: any): string {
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

export function parseItemQty(val: any, fallback: number): number {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function buildInspectionItemData(item: any, inspectionId: string, fallbackIndex = 1) {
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
export async function refreshAutoSummaryNarrative(inspectionId: string) {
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

function parseStoredExtraction(doc: any): any {
  const raw = doc?.extractions?.[0]?.extractedData;
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function findMatchingItpClause(act: any, clauses: any[]) {
  const actClause = (act.clauseNumber || '').replace(/©/g, '(c)').replace(',', '.').replace(/\s+/g, '').trim();
  const actName = (act.activityName || '').toLowerCase().trim();

  let found = clauses.find((c: any) =>
    (c.clauseNumber || c.clause || '').toString().replace(/©/g, '(c)').replace(',', '.').replace(/\s+/g, '').trim() === actClause
  );
  if (found) return found;

  const keywordGroups: Array<{ check: boolean; terms: string[]; clauses?: string[] }> = [
    { check: actName.includes('visual') || actName.includes('dimension'), terms: ['visual', 'dimensional'], clauses: ['19.9', '19.5'] },
    { check: actName.includes('pmi') || actName.includes('positive material'), terms: ['pmi', 'positive material'], clauses: ['19.6', '19.61'] },
    { check: actName.includes('magnetism') || actName.includes('residual'), terms: ['magnetism', 'residual'] },
    { check: actName.includes('ferrite'), terms: ['ferrite'] },
    { check: actName.includes('hardness'), terms: ['hardness'] },
    { check: actName.includes('balanc'), terms: ['balanc'] },
    { check: actName.includes('overspeed') || actName.includes('over speed'), terms: ['overspeed', 'over speed'] },
    { check: actName.includes('hydro') || actName.includes('pressure test') || actName.includes('shell pressure'), terms: ['hydro', 'pressure test', 'shell pressure'] },
    { check: actName.includes('paint') || actName.includes('coating') || actName.includes('dft'), terms: ['paint', 'coating', 'dft'] },
    { check: actName.includes('dpt') || actName.includes('lpi') || actName.includes('penetrant'), terms: ['dpt', 'lpi', 'penetrant'] },
  ];

  for (const grp of keywordGroups) {
    if (!grp.check) continue;
    found = clauses.find((c: any) => {
      const num = (c.clauseNumber || '').toString().replace(',', '.').trim();
      const desc = `${c.activityDescription || ''} ${c.activityName || ''}`.toLowerCase();
      return (grp.clauses && grp.clauses.includes(num)) || grp.terms.some(t => desc.includes(t));
    });
    if (found) return found;
  }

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
    if (maxOverlap >= 1 && bestMatch) return bestMatch;
  }

  return null;
}

/**
 * Extract or reuse latest RFI extraction, then sync items & activities onto the inspection
 * and enrich them from any linked ITP.
 */
export async function syncRfiToInspection(inspectionId: string, documentId: string) {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    include: { items: true, activities: true },
  });
  if (!inspection) throw new SyncHttpError(404, 'Inspection not found');

  const document = await prisma.document.findUnique({
    where: { id: documentId },
    include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
  });
  if (!document) throw new SyncHttpError(404, 'Document not found');

  const docSvc = new DocumentService();
  const resolvedPath = docSvc.resolveDocumentPath(document.storageKey);
  let extractedData: any = null;

  if (fs.existsSync(resolvedPath)) {
    const result = await docSvc.processDocument(document.id, resolvedPath, 'RFI');
    extractedData = result.extractedData;
  } else {
    const cached = parseStoredExtraction(document);
    if (cached && !cached.error) {
      extractedData = cached;
    } else {
      throw new SyncHttpError(422, `RFI extraction failed: File "${document.originalFilename}" was not found on server storage — please re-upload.`);
    }
  }

  if (extractedData?.error) {
    await prisma.document.update({ where: { id: document.id }, data: { isVerified: false } }).catch(() => {});
    throw new SyncHttpError(422, `RFI extraction failed: ${extractedData.error}`);
  }
  await prisma.document.update({ where: { id: document.id }, data: { isVerified: true } }).catch(() => {});

  let itemsAdded = 0;
  let activitiesAdded = 0;

  // 1. Sync Items (with Offer List fallback if RFI lacks item breakdown)
  let itemsToProcess = extractedData.items || [];
  const rfiHasNoDetails = extractedData.rfiHasNoDetails || itemsToProcess.length === 0 || itemsToProcess.some((i: any) => i.isPlaceholder);

  let linkedOfferDocId = inspection.offerDocumentId;
  if (rfiHasNoDetails && !linkedOfferDocId) {
    const projOfferDoc = await prisma.document.findFirst({
      where: {
        projectId: inspection.projectId,
        documentType: { in: ['OFFER_LIST', 'OFFER_LETTER'] },
      },
      orderBy: { uploadedAt: 'desc' },
    });
    if (projOfferDoc) linkedOfferDocId = projOfferDoc.id;
  }

  if (rfiHasNoDetails && linkedOfferDocId) {
    try {
      const offerDoc = await prisma.document.findUnique({ where: { id: linkedOfferDocId } });
      if (offerDoc) {
        const offerExt = await docSvc.extractTextFromFile(docSvc.resolveDocumentPath(offerDoc.storageKey));
        const parsedOffer = docSvc.parseOfferList(offerExt.rawText, [], [], offerExt.tables || []);
        if (parsedOffer.newItems && parsedOffer.newItems.length > 0) {
          itemsToProcess = parsedOffer.newItems;
          if (!inspection.offerDocumentId) {
            await prisma.inspection.update({
              where: { id: inspectionId },
              data: { offerDocumentId: linkedOfferDocId },
            });
          }
        }
      }
    } catch (offerErr) {
      console.warn('[syncRfiToInspection] Offer List fallback notice:', offerErr);
    }
  }

  if (Array.isArray(itemsToProcess) && itemsToProcess.length > 0) {
    let itemIdx = 0;
    for (const item of itemsToProcess) {
      if (item.isPlaceholder && !rfiHasNoDetails) continue;
      itemIdx++;
      const itemData = buildInspectionItemData(item, inspectionId, itemIdx);
      if (!itemData) continue;
      const existing = inspection.items.find(
        i => i.tagNumber === itemData.tagNumber || (itemData.serialNumber && i.serialNumber === itemData.serialNumber)
      );
      if (!existing) {
        const created = await prisma.inspectionItem.create({ data: itemData });
        inspection.items.push(created);
        itemsAdded++;
      }
    }
  }

  // 2. Sync Activities from RFI (normalize via DocumentService so clauses like 5.2.2 & garbage filtering apply uniformly)
  const rawActs = extractedData.activities || extractedData.activities_requested || [];
  const normalizedActivities = Array.isArray(rawActs) ? docSvc.normalizeActivityList(rawActs) : [];

  if (normalizedActivities.length > 0) {
    const rfiClauses = normalizedActivities.map((a: any) => a.clauseNumber).filter(Boolean);

    // Prune only untested pre-seeded ITP-only activities (isMandatoryInRFI: false) so RFI scope controls report
    if (rfiClauses.length > 0) {
      await prisma.inspectionActivity.deleteMany({
        where: {
          inspectionId,
          isMandatoryInRFI: false,
          clauseNumber: { notIn: rfiClauses },
          results: { none: {} },
          photos: { none: {} },
        },
      }).catch(() => {});
    }

    for (const act of normalizedActivities) {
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
        activitiesAdded++;
      } else {
        const useNewName = name && !/^clause\s+/i.test(name);
        await prisma.inspectionActivity.update({
          where: { id: existing.id },
          data: {
            ...(useNewName ? { activityName: name } : {}),
            ...(act.acceptanceCriteria && !act.acceptanceCriteria.startsWith('Conform to approved')
              ? { acceptanceCriteria: act.acceptanceCriteria }
              : {}),
            interventionTPIA: act.interventionTPIA || existing.interventionTPIA || 'W',
            isMandatoryInRFI: true,
          },
        });
        activitiesAdded++;
      }
    }

    // Enrich RFI activities with linked ITP details if an ITP is present
    if (inspection.itpDocumentId) {
      try {
        const itpDoc = await prisma.document.findUnique({
          where: { id: inspection.itpDocumentId },
          include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
        });
        const itpData = parseStoredExtraction(itpDoc);
        const clauses = itpData?.clauses || itpData?.activities || [];
        if (clauses.length > 0) {
          const currentActs = await prisma.inspectionActivity.findMany({ where: { inspectionId } });
          for (const cAct of currentActs) {
            const match = findMatchingItpClause(cAct, clauses);
            if (match) {
              const itpDesc = (match.activityDescription || match.activityName || '').trim();
              await prisma.inspectionActivity.update({
                where: { id: cAct.id },
                data: {
                  ...(/^clause\s+/i.test(cAct.activityName) && itpDesc ? { activityName: itpDesc } : {}),
                  acceptanceCriteria: match.acceptanceCriteria || match.referenceDocument || cAct.acceptanceCriteria,
                  interventionTPIA: match.interventionTPIA || cAct.interventionTPIA || 'W',
                },
              });
            }
          }
        }
      } catch (e) {
        console.warn('[syncRfiToInspection] ITP enrichment notice:', e);
      }
    }
  }

  // 3. Update Inspection & Project metadata
  const shouldUpdateReportNum =
    extractedData.rfiNumber &&
    (!inspection.reportNumber ||
      inspection.reportNumber === '001' ||
      inspection.reportNumber.startsWith('IR-001') ||
      inspection.reportNumber.startsWith('001'));

  let newStartDate = inspection.startDate;
  const rawDate = extractedData.inspectionDates || extractedData.inspectionDate;
  if (rawDate) {
    const dm = rawDate.match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/);
    if (dm) {
      const d = parseInt(dm[1], 10);
      const m = parseInt(dm[2], 10) - 1;
      const y = parseInt(dm[3], 10) < 100 ? 2000 + parseInt(dm[3], 10) : parseInt(dm[3], 10);
      const parsed = new Date(y, m, d);
      if (!isNaN(parsed.getTime())) newStartDate = parsed;
    }
  }

  let combinedNotificationNo = inspection.notificationNo || '';
  if (extractedData.rfiNumber) {
    const existingNotices = (combinedNotificationNo || '').split(/[,&]/).map(s => s.trim().toLowerCase());
    if (!existingNotices.includes(extractedData.rfiNumber.trim().toLowerCase())) {
      combinedNotificationNo = combinedNotificationNo
        ? `${combinedNotificationNo}, ${extractedData.rfiNumber.trim()}`
        : extractedData.rfiNumber.trim();
    }
  }

  if (!document.inspectionId) {
    await prisma.document.update({ where: { id: document.id }, data: { inspectionId } }).catch(() => {});
  }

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

  if (
    extractedData.projectName ||
    extractedData.projectNumber ||
    extractedData.poNumber ||
    extractedData.supplierName ||
    extractedData.clientName ||
    extractedData.customerName ||
    extractedData.contractorName ||
    extractedData.contactPerson
  ) {
    await prisma.project.update({
      where: { id: inspection.projectId },
      data: {
        ...(extractedData.projectName && { projectName: extractedData.projectName }),
        ...(extractedData.projectNumber && { projectNumber: extractedData.projectNumber }),
        ...(extractedData.poNumber && { poNumber: extractedData.poNumber }),
        ...((extractedData.clientName || extractedData.customerName) && {
          customerName: extractedData.clientName || extractedData.customerName,
        }),
        ...((extractedData.contractorName || extractedData.epcContractor) && {
          epcContractor: extractedData.contractorName || extractedData.epcContractor,
        }),
        ...((extractedData.supplierName || extractedData.vendorName) && {
          supplierName: extractedData.supplierName || extractedData.vendorName,
        }),
        ...(extractedData.contactPerson && { contactPerson: extractedData.contactPerson }),
        ...(extractedData.inspectionLocation && { supplierAddress: extractedData.inspectionLocation }),
      },
    }).catch(() => {});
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

  return { itemsAdded, activitiesAdded, inspection: updated };
}

/**
 * Sync ITP document to inspection: enriches existing RFI activities or seeds all ITP clauses
 * when the inspection has no activities yet.
 */
export async function syncItpToInspection(inspectionId: string, documentId: string) {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    include: { activities: true },
  });
  if (!inspection) throw new SyncHttpError(404, 'Inspection not found');

  const document = await prisma.document.findUnique({
    where: { id: documentId },
    include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
  });
  if (!document) throw new SyncHttpError(404, 'ITP Document not found');

  const docSvc = new DocumentService();
  let extractedData: any = parseStoredExtraction(document) || {};
  const hasCachedClauses =
    !extractedData.error &&
    ((Array.isArray(extractedData.clauses) && extractedData.clauses.length > 0) ||
      (Array.isArray(extractedData.activities) && extractedData.activities.length > 0));

  if (!hasCachedClauses) {
    const resolvedPath = docSvc.resolveDocumentPath(document.storageKey);
    if (!fs.existsSync(resolvedPath)) {
      throw new SyncHttpError(422, `ITP extraction failed: File "${document.originalFilename}" was not found on server storage — please re-upload.`);
    }
    const result = await docSvc.processDocument(document.id, resolvedPath, 'ITP');
    extractedData = result.extractedData;
    if (extractedData?.error) {
      await prisma.document.update({ where: { id: document.id }, data: { isVerified: false } }).catch(() => {});
      throw new SyncHttpError(422, `ITP extraction failed: ${extractedData.error}`);
    }
    await prisma.document.update({ where: { id: document.id }, data: { isVerified: true } }).catch(() => {});
  }

  let enrichedCount = 0;
  let activitiesAdded = 0;
  const itpClauses =
    Array.isArray(extractedData.clauses) && extractedData.clauses.length > 0
      ? extractedData.clauses
      : Array.isArray(extractedData.activities)
        ? extractedData.activities
        : [];

  if (inspection.activities && inspection.activities.length > 0) {
    for (const act of inspection.activities) {
      const match = findMatchingItpClause(act, itpClauses);
      if (match) {
        const matchClause = (match.clauseNumber || match.clause || '').toString().trim();
        const itpDesc = (match.activityDescription || match.activityName || '').trim();
        const shouldUpdateClause =
          matchClause &&
          (act.clauseNumber.startsWith('Scope-') ||
            act.clauseNumber.startsWith('Act-') ||
            act.clauseNumber === '001' ||
            /^\d{2}\.\d{4}$/.test(act.clauseNumber));
        await prisma.inspectionActivity.update({
          where: { id: act.id },
          data: {
            ...(shouldUpdateClause && { clauseNumber: matchClause }),
            ...(/^clause\s+/i.test(act.activityName) && itpDesc ? { activityName: itpDesc } : {}),
            acceptanceCriteria: match.acceptanceCriteria || match.referenceDocument || act.acceptanceCriteria,
            interventionTPIA: match.interventionTPIA || act.interventionTPIA || 'W',
          },
        });
        enrichedCount++;
      }
    }
  } else if (Array.isArray(itpClauses)) {
    for (const c of itpClauses) {
      const clauseNum = (c.clauseNumber || c.clause || '').toString().replace(/©/g, '(c)').replace(',', '.').trim();
      const name = (c.activityDescription || c.activityName || c.name || '').toString().trim();
      if (!clauseNum || !name) continue;

      await prisma.inspectionActivity.create({
        data: {
          inspectionId,
          clauseNumber: clauseNum,
          activityName: name || `Clause ${clauseNum}`,
          acceptanceCriteria: c.acceptanceCriteria || 'Conform to approved ITP & project specifications',
          interventionTPIA: c.interventionTPIA || 'W',
          status: 'PENDING',
          isMandatoryInRFI: false,
        },
      });
      activitiesAdded++;
    }
  }

  const stdsJson = extractedData.standards && extractedData.standards.length > 0 ? JSON.stringify(extractedData.standards) : undefined;
  const dwgsJson = extractedData.drawings && extractedData.drawings.length > 0 ? JSON.stringify(extractedData.drawings) : undefined;

  if (!document.inspectionId) {
    await prisma.document.update({ where: { id: document.id }, data: { inspectionId } }).catch(() => {});
  }

  await prisma.inspection.update({
    where: { id: inspectionId },
    data: {
      itpDocumentId: document.id,
      ...(extractedData.itpNumber && { itpNumber: extractedData.itpNumber }),
      ...(extractedData.revision && { itpRevision: extractedData.revision }),
      ...(extractedData.materialDescription && !inspection.materialDescription && { materialDescription: extractedData.materialDescription }),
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

  return {
    activitiesAdded,
    enrichedCount,
    itpNumber: extractedData.itpNumber || inspection.itpNumber,
    inspection: updated,
  };
}
