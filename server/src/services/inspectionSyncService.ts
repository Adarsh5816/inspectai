import fs from 'fs';
import prisma from '../db/prisma';
import { AIService } from './aiService';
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
  const actBase = actClause.replace(/\([^)]*\)/g, '').trim();
  const actName = (act.activityName || '').toLowerCase().trim();

  const normClause = (c: any) =>
    (c.clauseNumber || c.clause || '').toString().replace(/©/g, '(c)').replace(',', '.').replace(/\s+/g, '').trim();

  let found = clauses.find((c: any) => normClause(c) === actClause);
  if (found) return found;

  if (actBase) {
    found = clauses.find((c: any) => {
      const cNorm = normClause(c);
      const cBase = cNorm.replace(/\([^)]*\)/g, '').trim();
      return cBase === actBase || cNorm.startsWith(actClause + '(') || actClause.startsWith(cNorm + '(');
    });
    if (found) return found;
  }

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
    if ((maxOverlap >= 2 || (actWords.length === 1 && maxOverlap === 1)) && bestMatch) return bestMatch;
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
    const cachedRaw = document.extractions?.[0]?.rawText;
    if (cached && !cached.error) {
      const hasLegacyBadActs = Array.isArray(cached.activities) && cached.activities.some((a: any) =>
        /vendor\s*name|sub\s*supplier|tested\s+component|wood\s+cpy/i.test(a.activityName || '') ||
        (/^(?:1|2|Scope-\d+)$/.test(String(a.clauseNumber || '')) && cachedRaw)
      );
      if (hasLegacyBadActs && cachedRaw) {
        extractedData = docSvc.parseRFI(cachedRaw);
      } else {
        extractedData = cached;
      }
      if (Array.isArray(extractedData.activities)) {
        extractedData.activities = docSvc.normalizeActivityList(extractedData.activities);
      }
    } else if (cachedRaw) {
      extractedData = docSvc.parseRFI(cachedRaw);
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
      const offerDoc = await prisma.document.findUnique({
        where: { id: linkedOfferDocId },
        include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
      });
      if (offerDoc) {
        const offerExt = await docSvc.extractTextFromFile(docSvc.resolveDocumentPath(offerDoc.storageKey));
        const parsedOffer = docSvc.parseOfferList(offerExt.rawText, [], [], offerExt.tables || []);
        let resolvedOfferItems = parsedOffer.newItems && parsedOffer.newItems.length > 0 ? parsedOffer.newItems : [];
        if (resolvedOfferItems.length === 0) {
          const cachedOffer = parseStoredExtraction(offerDoc);
          resolvedOfferItems = cachedOffer?.newItems || cachedOffer?.items || [];
        }
        if (resolvedOfferItems.length === 0 && offerExt.rawText) {
          const rfiStyleItems = docSvc.parseRFI(offerExt.rawText)?.items || [];
          resolvedOfferItems = rfiStyleItems.filter((i: any) => !i.isPlaceholder);
        }
        if (resolvedOfferItems.length > 0) {
          itemsToProcess = resolvedOfferItems;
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

  // Fallback to items / tag numbers already extracted in supporting documents attached to this inspection/project
  if ((!itemsToProcess || itemsToProcess.length === 0 || itemsToProcess.every((i: any) => i.isPlaceholder))) {
    try {
      const supportDocs = await prisma.document.findMany({
        where: {
          projectId: inspection.projectId,
          documentType: { in: ['OFFER_LIST', 'OFFER_LETTER', 'TEST_REPORT', 'MTC', 'GAD', 'DATASHEET', 'OTHER'] },
        },
        include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
        orderBy: { uploadedAt: 'desc' },
      });
      for (const sd of supportDocs) {
        const sdData = parseStoredExtraction(sd);
        const sdItems = (sdData?.newItems?.length ? sdData.newItems : sdData?.items) || [];
        if (Array.isArray(sdItems) && sdItems.length > 0 && !sdItems.every((i: any) => i.isPlaceholder)) {
          itemsToProcess = sdItems;
          break;
        }
      }
    } catch { /* non-critical */ }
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

    // Prune untested pre-seeded/stale RFI activities not in this RFI scope so importing an RFI replaces old misfetched rows cleanly
    if (rfiClauses.length > 0) {
      await prisma.inspectionActivity.deleteMany({
        where: {
          inspectionId,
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
  }

  // Enrich RFI activities with linked ITP details, auto-resolving project ITP by RFI's itpReference if unlinked
  let resolvedItpDocId = inspection.itpDocumentId;
  let itpMetaUpdate: { itpDocumentId?: string; itpNumber?: string; itpRevision?: string; applicableStandards?: string; applicableDrawings?: string } = {};
  try {
    let itpDoc = resolvedItpDocId
      ? await prisma.document.findUnique({
          where: { id: resolvedItpDocId },
          include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
        })
      : null;

    if (!itpDoc) {
      const candidateItps = await prisma.document.findMany({
        where: { projectId: inspection.projectId, documentType: 'ITP' },
        include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
        orderBy: { uploadedAt: 'desc' },
      });
      const normRef = String(extractedData.itpReference || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (normRef && candidateItps.length > 0) {
        itpDoc = candidateItps.find(d => {
          const dExt = parseStoredExtraction(d);
          const hay = `${dExt?.itpNumber || ''} ${d.originalFilename || ''} ${d.title || ''}`.toLowerCase().replace(/[^a-z0-9]/g, '');
          return hay.includes(normRef) || (dExt?.itpNumber && normRef.includes(String(dExt.itpNumber).toLowerCase().replace(/[^a-z0-9]/g, '')));
        }) || null;
      }
      if (!itpDoc && candidateItps.length > 0) {
        itpDoc = candidateItps.find(d => d.inspectionId === inspectionId) || candidateItps[0];
      }
    }

    if (itpDoc) {
      resolvedItpDocId = itpDoc.id;
      let itpData = parseStoredExtraction(itpDoc);
      let clauses = itpData?.clauses || itpData?.activities || [];
      if ((!Array.isArray(clauses) || clauses.length < 3) && itpDoc.storageKey) {
        const itpPath = docSvc.resolveDocumentPath(itpDoc.storageKey);
        if (fs.existsSync(itpPath)) {
          const reprocessed = await docSvc.processDocument(itpDoc.id, itpPath, 'ITP').catch(() => null);
          if (reprocessed?.extractedData) {
            itpData = reprocessed.extractedData;
            clauses = itpData?.clauses || itpData?.activities || [];
          }
        }
      }
      if (Array.isArray(clauses) && clauses.length > 0) {
        const currentActs = await prisma.inspectionActivity.findMany({ where: { inspectionId } });
        for (const cAct of currentActs) {
          const match = findMatchingItpClause(cAct, clauses);
          if (match) {
            const itpDesc = (match.activityDescription || match.activityName || '').trim();
            const isGenericName = /^clause\s+/i.test(cAct.activityName) || cAct.activityName.trim().length < 5;
            await prisma.inspectionActivity.update({
              where: { id: cAct.id },
              data: {
                ...(isGenericName && itpDesc ? { activityName: itpDesc } : {}),
                acceptanceCriteria: match.acceptanceCriteria || match.referenceDocument || cAct.acceptanceCriteria,
                interventionTPIA: (cAct.interventionTPIA && cAct.interventionTPIA !== 'W') ? cAct.interventionTPIA : (match.interventionTPIA || cAct.interventionTPIA || 'W'),
              },
            });
          }
        }
      }
      itpMetaUpdate = {
        ...(!inspection.itpDocumentId ? { itpDocumentId: itpDoc.id } : {}),
        ...(itpData?.itpNumber && !extractedData.itpReference ? { itpNumber: itpData.itpNumber } : {}),
        ...((itpData?.itpRevision || itpData?.revision) && !extractedData.itpRevision ? { itpRevision: itpData.itpRevision || itpData.revision } : {}),
        ...(itpData?.standards?.length && !inspection.applicableStandards ? { applicableStandards: JSON.stringify(itpData.standards) } : {}),
        ...(itpData?.drawings?.length && !inspection.applicableDrawings ? { applicableDrawings: JSON.stringify(itpData.drawings) } : {}),
      };
    }
  } catch (e) {
    console.warn('[syncRfiToInspection] ITP enrichment notice:', e);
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
      ...itpMetaUpdate,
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
      ...((extractedData.itpRevision || extractedData.revision) && { itpRevision: extractedData.itpRevision || extractedData.revision }),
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

function parseFlexibleDocDate(raw: any): Date | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const dmy = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (dmy) {
    const d = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
    return isNaN(d.getTime()) ? null : d;
  }
  const parsed = new Date(s);
  return isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Full-inspection AI synthesis & validation across all uploaded documents (ITP, RFI, Offer List,
 * Test Reports, Calibration Certs, Datasheets, Support Docs) and workspace records.
 */
export async function synthesizeInspectionWithAI(
  inspectionId: string,
  options?: { forceOverwriteSummary?: boolean }
) {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    include: {
      project: true,
      items: true,
      activities: true,
      results: { include: { item: true, activity: true } },
      instruments: true,
      attendees: true,
      observations: true,
      photos: {
        orderBy: { sortOrder: 'asc' },
        select: {
          id: true,
          category: true,
          caption: true,
          aiSuggestedCategory: true,
          detectedTags: true,
          ocrExtractedText: true,
        },
      },
      documents: { include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } }, orderBy: { uploadedAt: 'desc' } },
    },
  });
  if (!inspection) throw new SyncHttpError(404, 'Inspection not found');

  // Include any project-level ITP / RFI / Offer / Support docs not directly tagged with inspectionId
  const projDocs = await prisma.document.findMany({
    where: {
      projectId: inspection.projectId,
      id: { notIn: inspection.documents.map(d => d.id) },
    },
    include: { extractions: { orderBy: { extractedAt: 'desc' }, take: 1 } },
    orderBy: { uploadedAt: 'desc' },
    take: 12,
  });

  const allDocs = [...inspection.documents, ...projDocs];
  const docSvc = new DocumentService();
  const aiService = new AIService();

  // Process any unprocessed docs (or docs lacking AI enrichment) still on disk, and gather scanned PDFs/images
  const preparedDocs: Array<{ id: string; documentType: string; originalFilename: string; extractedSummary: any; rawExcerpt: string }> = [];
  const scannedFiles: Array<{ filename: string; mimeType: string; dataBase64: string }> = [];
  let totalScannedBytes = 0;

  for (const doc of allDocs) {
    if (doc.documentType === 'INSPECTION_REPORT') continue;
    let parsedEx = parseStoredExtraction(doc);
    let rawText = doc.extractions?.[0]?.rawText || '';
    const resolvedPath = docSvc.resolveDocumentPath(doc.storageKey);
    const hasFile = fs.existsSync(resolvedPath);
    const needsReprocess =
      !parsedEx ||
      Boolean(parsedEx.error) ||
      (aiService.isEnabled() && !parsedEx.aiEnhanced && !['RFI', 'ITP', 'OFFER_LIST', 'OFFER_LETTER'].includes(doc.documentType));

    if (needsReprocess && hasFile) {
      try {
        const proc = await docSvc.processDocument(doc.id, resolvedPath, doc.documentType);
        parsedEx = proc.extractedData;
        rawText = proc.rawText || rawText;
        if (!parsedEx?.error) {
          await prisma.document.update({ where: { id: doc.id }, data: { isVerified: true } }).catch(() => {});
        }
      } catch (err: any) {
        console.warn(`[ai-synthesize] Skipped re-extract for ${doc.originalFilename}:`, err?.message);
      }
    }

    if (rawText.trim().length < 150 && hasFile && scannedFiles.length < 2) {
      const ext = doc.originalFilename.toLowerCase().split('.').pop() || '';
      const mimeMap: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
      const mime = mimeMap[ext];
      if (mime) {
        try {
          const stat = fs.statSync(resolvedPath);
          if (stat.size <= 5 * 1024 * 1024 && totalScannedBytes + stat.size <= 9 * 1024 * 1024) {
            scannedFiles.push({
              filename: doc.originalFilename,
              mimeType: mime,
              dataBase64: fs.readFileSync(resolvedPath).toString('base64'),
            });
            totalScannedBytes += stat.size;
          }
        } catch { /* ignore unreadable file */ }
      }
    }

    preparedDocs.push({
      id: doc.id,
      documentType: doc.documentType,
      originalFilename: doc.originalFilename,
      extractedSummary: parsedEx && !parsedEx.error ? parsedEx : {},
      rawExcerpt: String(rawText || '').slice(0, 3500),
    });
  }

  let aiPayload: any = null;
  let aiEnhanced = false;
  const counts = {
    metadataFilled: 0,
    activitiesEnriched: 0,
    resultsAdded: 0,
    instrumentsAdded: 0,
    attendeesAdded: 0,
    observationsAdded: 0,
  };
  const validationWarnings: string[] = [];

  if (aiService.isEnabled()) {
    const synthesisContext = {
      project: inspection.project,
      inspection,
      items: inspection.items || [],
      activities: inspection.activities || [],
      results: inspection.results || [],
      instruments: inspection.instruments || [],
      attendees: inspection.attendees || [],
      observations: inspection.observations || [],
      photos: inspection.photos || [],
      documents: preparedDocs,
      scannedFiles,
    };
    try {
      aiPayload = await aiService.synthesizeFullInspection(synthesisContext);
      aiEnhanced = Boolean(aiPayload && typeof aiPayload === 'object');
    } catch (aiErr: any) {
      if (scannedFiles.length > 0) {
        try {
          aiPayload = await aiService.synthesizeFullInspection({ ...synthesisContext, scannedFiles: [] });
          aiEnhanced = Boolean(aiPayload && typeof aiPayload === 'object');
          if (aiEnhanced) {
            validationWarnings.push('AI synthesis succeeded using text/summaries after skipping oversized scanned attachment.');
          }
        } catch (retryErr: any) {
          validationWarnings.push(`AI synthesis fallback notice: ${retryErr?.message || aiErr?.message || 'Gemini unavailable'}; used deterministic synthesis.`);
        }
      } else {
        validationWarnings.push(`AI synthesis fallback notice: ${aiErr?.message || 'Gemini unavailable'}; used deterministic synthesis.`);
      }
    }
  } else {
    validationWarnings.push('GEMINI_API_KEY is not configured on the server; used deterministic multi-document extraction.');
  }

  if (!aiPayload) {
    // Build deterministic fallback payload from preparedDocs so metadata, gauges, and test results still populate cleanly
    const detMeta: any = {};
    const detResults: any[] = [];
    const detInstruments: any[] = [];

    for (const d of preparedDocs) {
      const ex = d.extractedSummary || {};
      if (!detMeta.customerName && (ex.customerName || ex.clientName || ex.client)) detMeta.customerName = ex.customerName || ex.clientName || ex.client;
      if (!detMeta.epcContractor && (ex.contractorName || ex.epcContractor || ex.contractor)) detMeta.epcContractor = ex.contractorName || ex.epcContractor || ex.contractor;
      if (!detMeta.supplierName && (ex.supplierName || ex.vendorName || ex.supplier || ex.vendor)) detMeta.supplierName = ex.supplierName || ex.vendorName || ex.supplier || ex.vendor;
      if (!detMeta.poNumber && ex.poNumber) detMeta.poNumber = ex.poNumber;
      if (!detMeta.notificationNo && ex.rfiNumber) detMeta.notificationNo = ex.rfiNumber;
      if (!detMeta.itpNumber && (ex.itpNumber || ex.itpReference)) detMeta.itpNumber = ex.itpNumber || ex.itpReference;
      if (!detMeta.itpRevision && (ex.itpRevision || ex.revision)) detMeta.itpRevision = ex.itpRevision || ex.revision;
      if (!detMeta.location && ex.inspectionLocation) detMeta.location = ex.inspectionLocation;
      if (!detMeta.materialDescription && (ex.materialDescription || ex.itemDescription)) detMeta.materialDescription = ex.materialDescription || ex.itemDescription;
      if (!detMeta.inspectionDates && (ex.inspectionDates || ex.inspectionDate)) detMeta.inspectionDates = ex.inspectionDates || ex.inspectionDate;

      if (Array.isArray(ex.testReports)) detResults.push(...ex.testReports);
      if (Array.isArray(ex.instruments)) detInstruments.push(...ex.instruments);
      if (ex.instrumentName && (ex.certificateNumber || ex.expiryDate)) {
        detInstruments.push({
          instrumentName: ex.instrumentName,
          serialNumber: ex.certificateNumber || d.originalFilename,
          certificateNo: ex.certificateNumber || '',
          calibratedDate: ex.calibrationDate || '',
          expiryDate: ex.expiryDate || '',
        });
      }
    }

    const rs = new ReportService();
    aiPayload = {
      metadata: detMeta,
      summaryNarrative: rs.synthesizeInspectionSummary(inspection, inspection.project),
      activityEnrichments: [],
      testResults: detResults,
      instruments: detInstruments,
      attendees: [],
      observations: [],
    };
  }

  if (aiPayload) {
    // 1. Metadata enrichment (only fill blank / placeholder values safely)
    const meta = aiPayload.metadata || {};
    const proj = inspection.project;
    if (proj) {
      const projPatch: any = {};
      if (!proj.customerName && meta.customerName) projPatch.customerName = String(meta.customerName).trim();
      if (!proj.epcContractor && meta.epcContractor) projPatch.epcContractor = String(meta.epcContractor).trim();
      if (!proj.supplierName && meta.supplierName) projPatch.supplierName = String(meta.supplierName).trim();
      if (!proj.poNumber && meta.poNumber) projPatch.poNumber = String(meta.poNumber).trim();
      if (Object.keys(projPatch).length > 0) {
        await prisma.project.update({ where: { id: proj.id }, data: projPatch }).catch(() => {});
        counts.metadataFilled += Object.keys(projPatch).length;
      }
    }

    const inspPatch: any = {};
    if (!inspection.notificationNo && meta.notificationNo) inspPatch.notificationNo = String(meta.notificationNo).trim();
    if (!inspection.itpNumber && meta.itpNumber) inspPatch.itpNumber = String(meta.itpNumber).trim();
    if (!inspection.itpRevision && meta.itpRevision) inspPatch.itpRevision = String(meta.itpRevision).trim();
    if (!inspection.location && meta.location) inspPatch.location = String(meta.location).trim();
    if (!inspection.materialDescription && meta.materialDescription) inspPatch.materialDescription = String(meta.materialDescription).trim();
    if (!inspection.inspectionDates && meta.inspectionDates) inspPatch.inspectionDates = String(meta.inspectionDates).trim();
    if (meta.disposition && (!inspection.disposition || inspection.disposition === 'ACCEPTABLE')) {
      const disp = String(meta.disposition).toUpperCase().trim();
      if (['ACCEPTABLE', 'PARTIALLY_ACCEPTABLE', 'NOT_ACCEPTABLE'].includes(disp)) {
        inspPatch.disposition = disp;
      }
    }

    const rs = new ReportService();
    const shouldReplaceSummary =
      Boolean(options?.forceOverwriteSummary) ||
      !inspection.summaryNarrative ||
      inspection.summaryNarrative.trim().length < 20 ||
      rs.isAutoSynthesizedSummary(inspection.summaryNarrative);

    if (aiPayload.summaryNarrative && shouldReplaceSummary) {
      inspPatch.summaryNarrative = String(aiPayload.summaryNarrative).trim();
    }
    if (Object.keys(inspPatch).length > 0) {
      await prisma.inspection.update({ where: { id: inspectionId }, data: inspPatch }).catch(() => {});
      counts.metadataFilled += Object.keys(inspPatch).length;
    }

    // 2. Enrich existing selected activities only (never add unselected ITP clauses)
    for (const enr of Array.isArray(aiPayload.activityEnrichments) ? aiPayload.activityEnrichments : []) {
      const clNorm = String(enr?.clauseNumber || '').replace(',', '.').trim();
      if (!clNorm) continue;
      const targetAct = (inspection.activities || []).find(
        a => (a.clauseNumber || '').replace(',', '.').trim() === clNorm
      );
      if (!targetAct) continue;

      const patch: any = {};
      if (enr.acceptanceCriteria && targetAct.acceptanceCriteria?.startsWith('Conform to approved')) {
        patch.acceptanceCriteria = String(enr.acceptanceCriteria).trim();
      }
      if (enr.interventionTPIA && !targetAct.interventionTPIA) {
        patch.interventionTPIA = String(enr.interventionTPIA).trim();
      }
      if (enr.status && targetAct.status === 'PENDING' && ['ACCEPTABLE', 'IN_PROGRESS', 'NOT_ACCEPTABLE'].includes(String(enr.status).toUpperCase())) {
        patch.status = String(enr.status).toUpperCase();
      }
      if (Object.keys(patch).length > 0) {
        await prisma.inspectionActivity.update({ where: { id: targetAct.id }, data: patch }).catch(() => {});
        counts.activitiesEnriched++;
      }
    }

    // 3. Add discovered gauges / instruments (deduped by serialNumber)
    const instCandidates: any[] = [...(Array.isArray(aiPayload.instruments) ? aiPayload.instruments : [])];
    for (const tr of Array.isArray(aiPayload.testResults) ? aiPayload.testResults : []) {
      if (tr?.gaugeSerialNumber) {
        for (const sn of String(tr.gaugeSerialNumber).split(',').map((s: string) => s.trim()).filter(Boolean)) {
          if (!instCandidates.some(i => String(i?.serialNumber || '').toLowerCase() === sn.toLowerCase())) {
            instCandidates.push({
              instrumentName: 'Pressure Gauge',
              serialNumber: sn,
              certificateNo: tr.reportNumber ? `Ref Report ${tr.reportNumber}` : '',
              expiryDate: tr.gaugeCalDueDate || '',
            });
          }
        }
      }
    }
    for (const inst of instCandidates) {
      const serial = String(inst?.serialNumber || '').trim();
      if (!serial) continue;
      if ((inspection.instruments || []).some(i => i.serialNumber.toLowerCase() === serial.toLowerCase())) continue;
      const createdInst = await prisma.instrument.create({
        data: {
          projectId: inspection.projectId,
          inspectionId,
          instrumentName: String(inst?.instrumentName || 'Test Instrument').trim(),
          serialNumber: serial,
          certificateNo: inst?.certificateNo ? String(inst.certificateNo).trim() : null,
          calibratedDate: parseFlexibleDocDate(inst?.calibratedDate),
          expiryDate: parseFlexibleDocDate(inst?.expiryDate),
        },
      }).catch(() => null);
      if (createdInst) {
        inspection.instruments.push(createdInst);
        counts.instrumentsAdded++;
      }
    }

    // 4. Add discovered test results (deduped by [Report: ...] tag or clause+tag)
    const existingRemarks = (inspection.results || []).map(r => String(r.remarks || '').toLowerCase());
    for (const tr of Array.isArray(aiPayload.testResults) ? aiPayload.testResults : []) {
      const repNo = String(tr?.reportNumber || '').trim();
      if (repNo && existingRemarks.some(er => er.includes(`[report: ${repNo.toLowerCase()}]`))) continue;

      const trClause = String(tr?.clauseNumber || '').replace(',', '.').trim();
      const matchedAct = (inspection.activities || []).find(a => (a.clauseNumber || '').replace(',', '.').trim() === trClause)
        || (inspection.activities || []).find(a => tr?.testType && a.activityName?.toLowerCase().includes(String(tr.testType).toLowerCase().split(' ')[0]))
        || inspection.activities?.[0];
      if (!matchedAct) continue;

      const tagStr = String(tr?.tagNumber || '').trim();
      let matchedItem = (inspection.items || []).find(it => tagStr && it.tagNumber?.toLowerCase().includes(tagStr.toLowerCase()))
        || inspection.items?.[0];
      if (!matchedItem && (tr?.itemDescription || tagStr)) {
        const builtItem = buildInspectionItemData(
          {
            poItemNo: `'${(inspection.items?.length || 0) + 1}`,
            tagNumber: tagStr || `ITEM-${(inspection.items?.length || 0) + 1}`,
            itemName: String(tr?.itemDescription || tagStr).trim(),
            orderedQty: 1,
            presentedQty: 1,
          },
          inspectionId,
          (inspection.items?.length || 0) + 1
        );
        const createdItem = builtItem
          ? await prisma.inspectionItem.create({ data: builtItem }).catch(() => null)
          : null;
        if (createdItem) {
          inspection.items.push(createdItem);
          matchedItem = createdItem;
        }
      }
      if (!matchedItem) continue;

      const tagParts: string[] = [];
      if (repNo) tagParts.push(`[Report: ${repNo}]`);
      if (tr?.drawingNo) tagParts.push(`[Drg: ${tr.drawingNo}]`);
      if (tr?.testingStandard) tagParts.push(`[Std: ${tr.testingStandard}]`);
      if (tr?.gaugeSerialNumber) tagParts.push(`[Gauge: ${tr.gaugeSerialNumber}${tr.gaugeCalDueDate ? ` (Due: ${tr.gaugeCalDueDate})` : ''}]`);
      const fullRemarks = `${tagParts.join(' ')} ${tr?.leakageObserved || tr?.remarks || ''}`.trim();

      const duplicate = (inspection.results || []).some(r =>
        r.activityId === matchedAct.id &&
        r.itemId === matchedItem!.id &&
        (repNo ? String(r.remarks || '').includes(repNo) : r.testPressure === (tr?.testPressure != null ? Number(tr.testPressure) : null))
      );
      if (duplicate) continue;

      const createdRes = await prisma.inspectionResult.create({
        data: {
          inspectionId,
          activityId: matchedAct.id,
          itemId: matchedItem.id,
          testMedium: tr?.testMedium ? String(tr.testMedium) : null,
          testPressure: tr?.testPressure !== null && tr?.testPressure !== undefined && !isNaN(Number(tr.testPressure)) ? Number(tr.testPressure) : null,
          pressureUnit: tr?.pressureUnit ? String(tr.pressureUnit) : null,
          holdingTimeMin: tr?.holdingTimeMin !== null && tr?.holdingTimeMin !== undefined && !isNaN(Number(tr.holdingTimeMin)) ? Math.round(Number(tr.holdingTimeMin)) : null,
          status: ['NOT_ACCEPTABLE', 'ON_HOLD'].includes(String(tr?.status || '').toUpperCase()) ? String(tr.status).toUpperCase() : 'ACCEPTABLE',
          remarks: fullRemarks || null,
        },
      }).catch(() => null);
      if (createdRes) {
        counts.resultsAdded++;
        if (repNo) existingRemarks.push(`[report: ${repNo.toLowerCase()}]`);
      }
    }

    // 5. Add attendees & observations (deduped against exact schema fields)
    for (const att of Array.isArray(aiPayload.attendees) ? aiPayload.attendees : []) {
      const name = String(att?.name || att?.fullName || '').trim();
      if (!name || name.length < 2) continue;
      if ((inspection.attendees || []).some(a => a.name.toLowerCase() === name.toLowerCase())) continue;
      const company = String(att?.company || att?.companyName || '').trim() || 'Representative';
      const createdAtt = await prisma.attendee.create({
        data: {
          inspectionId,
          name,
          title: String(att?.title || att?.roleTitle || 'Inspector / Engineer').trim(),
          company,
          representedOrg: String(att?.representedOrg || company).trim(),
          email: att?.email ? String(att.email).trim() : null,
          phone: att?.phone ? String(att.phone).trim() : null,
        },
      }).catch(() => null);
      if (createdAtt) {
        inspection.attendees.push(createdAtt);
        counts.attendeesAdded++;
      }
    }

    for (const obs of Array.isArray(aiPayload.observations) ? aiPayload.observations : []) {
      const comments = String(obs?.comments || obs?.description || '').trim();
      if (!comments || comments.length < 8) continue;
      if ((inspection.observations || []).some(o => o.comments.toLowerCase() === comments.toLowerCase())) continue;
      const rawCrit = String(obs?.criticality || '').toUpperCase();
      const createdObs = await prisma.observation.create({
        data: {
          inspectionId,
          itemDescription: String(obs?.itemDescription || inspection.materialDescription || inspection.items?.[0]?.itemName || 'Inspected Equipment').trim(),
          category: String(obs?.category || 'Testing & Documentation Verification').trim(),
          subCategory: obs?.subCategory ? String(obs.subCategory).trim() : 'AI Document Audit',
          comments,
          obsType: String(obs?.obsType || '').toUpperCase() === 'NEGATIVE' ? 'NEGATIVE' : 'POSITIVE',
          criticality: rawCrit === 'CRITICAL' ? 'CRITICAL' : 'NON_CRITICAL',
        },
      }).catch(() => null);
      if (createdObs) {
        inspection.observations.push(createdObs);
        counts.observationsAdded++;
      }
    }

    if (Array.isArray(aiPayload.validationWarnings)) {
      for (const w of aiPayload.validationWarnings) {
        if (w && !validationWarnings.includes(String(w))) validationWarnings.push(String(w));
      }
    }
  }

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
      documents: { include: { extractions: { orderBy: { extractedAt: 'desc' } } }, orderBy: { uploadedAt: 'desc' } },
    },
  });

  return {
    success: true,
    aiEnhanced,
    summary: aiEnhanced
      ? `AI synthesized full inspection across ${preparedDocs.length} document(s): enriched ${counts.activitiesEnriched} activities, added ${counts.resultsAdded} test result(s), ${counts.instrumentsAdded} gauge(s), ${counts.attendeesAdded} attendee(s), ${counts.observationsAdded} observation(s).`
      : `Extracted from ${preparedDocs.length} document(s) (deterministic mode): added ${counts.resultsAdded} test result(s), ${counts.instrumentsAdded} gauge(s), filled ${counts.metadataFilled} metadata field(s).`,
    counts,
    validationWarnings,
    inspection: updated,
  };
}
