import fs from 'fs';
import path from 'path';
import prisma from '../db/prisma';

export class CleanupService {
  private static intervalTimer: NodeJS.Timeout | null = null;

  private static resolveDiskFile(storageKey?: string | null, subFolder: 'documents' | 'photos' | 'reports' = 'documents'): string | null {
    if (!storageKey) return null;
    if (fs.existsSync(storageKey)) return storageKey;
    const abs = path.resolve(storageKey);
    if (fs.existsSync(abs)) return abs;
    const storageRoot = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');
    const cand = path.join(storageRoot, subFolder, path.basename(storageKey));
    return fs.existsSync(cand) ? cand : null;
  }

  private static safeUnlink(filePath?: string | null, subFolder: 'documents' | 'photos' | 'reports' = 'documents'): number {
    const resolved = this.resolveDiskFile(filePath, subFolder);
    if (!resolved) return 0;
    try {
      const size = fs.statSync(resolved).size;
      fs.unlinkSync(resolved);
      return size;
    } catch {
      return 0;
    }
  }

  /**
   * Immediately clean up superseded report files/records and duplicate extractions when a report is exported.
   */
  public static async cleanOnExport(inspectionId: string, keepReportPath?: string): Promise<{ deletedVersions: number; freedBytes: number }> {
    let deletedVersions = 0;
    let freedBytes = 0;
    try {
      // 1. Keep only the latest/active ReportVersion; remove older superseded versions & files on disk
      const versions = await prisma.reportVersion.findMany({
        where: { inspectionId },
        orderBy: [{ versionNumber: 'desc' }, { generatedAt: 'desc' }],
      });
      if (versions.length > 1) {
        const keepVersion = (keepReportPath && versions.find(v => v.docxStorageKey === keepReportPath)) || versions[0];
        const staleVersions = versions.filter(v => v.id !== keepVersion.id);
        for (const v of staleVersions) {
          if (v.docxStorageKey && v.docxStorageKey !== keepVersion.docxStorageKey) {
            freedBytes += this.safeUnlink(v.docxStorageKey, 'reports');
          }
          if (v.pdfStorageKey && v.pdfStorageKey !== keepVersion.pdfStorageKey) {
            freedBytes += this.safeUnlink(v.pdfStorageKey, 'reports');
          }
        }
        const delRes = await prisma.reportVersion.deleteMany({
          where: { inspectionId, id: { not: keepVersion.id } },
        });
        deletedVersions = delRes.count;
      }

      // 2. Keep only the latest DocumentExtraction per attached document
      const attachedDocs = await prisma.document.findMany({
        where: { inspectionId },
        include: { extractions: { orderBy: { extractedAt: 'desc' } } },
      });
      for (const doc of attachedDocs) {
        if (doc.extractions.length > 1) {
          const keepId = doc.extractions[0].id;
          await prisma.documentExtraction.deleteMany({
            where: { documentId: doc.id, id: { not: keepId } },
          }).catch(() => {});
        }
      }

      // 3. Remove orphaned temp files in storage/reports older than 2 hours not tracked by ReportVersion
      const storageRoot = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');
      const reportsDir = path.join(storageRoot, 'reports');
      if (fs.existsSync(reportsDir)) {
        const activeKeys = new Set(
          (await prisma.reportVersion.findMany({ select: { docxStorageKey: true, pdfStorageKey: true } }))
            .flatMap(v => [v.docxStorageKey, v.pdfStorageKey])
            .filter(Boolean)
            .map(k => path.basename(String(k)))
        );
        const cutoffMs = Date.now() - 2 * 60 * 60 * 1000;
        for (const entry of fs.readdirSync(reportsDir)) {
          if (entry.startsWith('.') || entry === 'generation_logs.json' || entry.endsWith('.json') || activeKeys.has(entry)) continue;
          const full = path.join(reportsDir, entry);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.mtimeMs < cutoffMs) {
              freedBytes += st.size;
              fs.unlinkSync(full);
            }
          } catch {}
        }
      }
    } catch (err) {
      console.warn('[CleanupService] cleanOnExport notice:', err);
    }
    return { deletedVersions, freedBytes };
  }

  /**
   * Run cleanup of expired supporting documents and report files (5 days after report export).
   * Preserves saved inspection draft fields/items/activities/results unless inspector is REPORT_ONLY.
   */
  public static async runCleanup(): Promise<{ purgedCount: number; freedBytes: number }> {
    try {
      const now = new Date();
      const expiredInspections = await prisma.inspection.findMany({
        where: {
          isPurged: false,
          retentionExpiryDate: {
            lte: now,
          },
        },
        include: {
          inspector: { select: { role: true } },
          photos: true,
          documents: true,
          reports: true,
        },
      });

      if (expiredInspections.length === 0) {
        return { purgedCount: 0, freedBytes: 0 };
      }

      console.log(`[CleanupService] Found ${expiredInspections.length} expired inspections (post 5-day export retention).`);
      let totalFreedBytes = 0;

      for (const insp of expiredInspections) {
        try {
          // 1. Delete generated report files from disk & clear ReportVersion history
          for (const rep of insp.reports) {
            totalFreedBytes += this.safeUnlink(rep.docxStorageKey, 'reports');
            totalFreedBytes += this.safeUnlink(rep.pdfStorageKey, 'reports');
          }
          await prisma.reportVersion.deleteMany({ where: { inspectionId: insp.id } });

          // 2. Delete supporting documents exclusive to this expired inspection (never delete docs shared with active inspections)
          const candidateDocIds = new Set<string>(insp.documents.map(d => d.id));
          if (insp.rfiDocumentId) candidateDocIds.add(insp.rfiDocumentId);
          if (insp.offerDocumentId) candidateDocIds.add(insp.offerDocumentId);

          const docIdsToDelete: string[] = [];
          for (const docId of candidateDocIds) {
            const sharedCount = await prisma.inspection.count({
              where: {
                id: { not: insp.id },
                isPurged: false,
                OR: [{ rfiDocumentId: docId }, { itpDocumentId: docId }, { offerDocumentId: docId }],
              },
            });
            if (sharedCount === 0) {
              docIdsToDelete.push(docId);
            }
          }

          if (docIdsToDelete.length > 0) {
            const docsToDelete = await prisma.document.findMany({
              where: { id: { in: docIdsToDelete } },
              select: { id: true, storageKey: true },
            });
            await prisma.inspection.update({
              where: { id: insp.id },
              data: {
                ...(insp.rfiDocumentId && docIdsToDelete.includes(insp.rfiDocumentId) ? { rfiDocumentId: null } : {}),
                ...(insp.itpDocumentId && docIdsToDelete.includes(insp.itpDocumentId) ? { itpDocumentId: null } : {}),
                ...(insp.offerDocumentId && docIdsToDelete.includes(insp.offerDocumentId) ? { offerDocumentId: null } : {}),
              },
            });
            for (const doc of docsToDelete) {
              totalFreedBytes += this.safeUnlink(doc.storageKey, 'documents');
            }
            await prisma.document.deleteMany({ where: { id: { in: docIdsToDelete } } });
          }

          // 3. For REPORT_ONLY accounts, also purge ephemeral photos & nested draft tables; keep regular users' saved drafts safe
          if (insp.inspector?.role === 'REPORT_ONLY') {
            for (const photo of insp.photos) {
              totalFreedBytes += this.safeUnlink(photo.storageKey, 'photos');
            }
            await prisma.photo.deleteMany({ where: { inspectionId: insp.id } });
            await prisma.inspectionResult.deleteMany({ where: { inspectionId: insp.id } });
            await prisma.inspectionActivity.deleteMany({ where: { inspectionId: insp.id } });
            await prisma.inspectionItem.deleteMany({ where: { inspectionId: insp.id } });
            await prisma.inspection.update({
              where: { id: insp.id },
              data: {
                isPurged: true,
                summaryNarrative: '[PURGED: Expired 5 days after report export to save storage]',
              },
            });
          } else {
            await prisma.inspection.update({
              where: { id: insp.id },
              data: { isPurged: true },
            });
          }

          console.log(`[CleanupService] Cleaned post-5-day supporting documents & reports for ${insp.reportNumber} (${insp.id}).`);
        } catch (itemErr) {
          console.error(`[CleanupService] Error purging inspection ${insp.id}:`, itemErr);
        }
      }

      console.log(`[CleanupService] Completed: Cleaned ${expiredInspections.length} inspections. Reclaimed ~${Math.round(totalFreedBytes / 1024)} KB.`);
      return { purgedCount: expiredInspections.length, freedBytes: totalFreedBytes };
    } catch (err) {
      console.error('[CleanupService] Cleanup cycle error:', err);
      return { purgedCount: 0, freedBytes: 0 };
    }
  }

  /**
   * Start recurring hourly background timer
   */
  public static startScheduler(intervalMs = 60 * 60 * 1000): void {
    if (this.intervalTimer) return;
    // Run once on startup after 10s
    setTimeout(() => {
      this.runCleanup().catch(() => {});
    }, 10000);

    // Then periodically
    this.intervalTimer = setInterval(() => {
      this.runCleanup().catch(() => {});
    }, intervalMs);
    console.log('[CleanupService] Auto-cleanup scheduler started (1h intervals).');
  }

  public static stopScheduler(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }
}
