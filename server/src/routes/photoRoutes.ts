import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import prisma from '../db/prisma';
import { AIService, buildCleanPhotoCaption, isGenericPhotoFilename } from '../services/aiService';

const router = Router();
const storageDir = process.env.STORAGE_DIR || path.resolve(__dirname, '../../../storage');
const photosDir = path.join(storageDir, 'photos');
if (!fs.existsSync(photosDir)) fs.mkdirSync(photosDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: photosDir,
    filename: (_, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).substring(2, 7)}-${file.originalname.replace(/\s+/g, '_')}`),
  }),
  fileFilter: (_, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff'];
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff'];
    cb(null, allowedMimes.includes(file.mimetype?.toLowerCase()) || allowedExts.includes(ext));
  },
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB per file
});

// Upload photo(s) - supports single or multiple files in one go
router.post('/upload', upload.any(), async (req, res) => {
  try {
    const rawFiles = (req.files as Express.Multer.File[]) || (req.file ? [req.file] : []);
    if (!rawFiles || rawFiles.length === 0) {
      return res.status(400).json({ error: 'No image file provided' });
    }
    const { inspectionId, category, caption, itemId, activityId, resultId } = req.body;
    if (!inspectionId) return res.status(400).json({ error: 'inspectionId is required' });

    const [inspectionMeta, itemMeta, actMeta, existingPhotoCount] = await Promise.all([
      prisma.inspection.findUnique({ where: { id: inspectionId }, select: { materialDescription: true } }).catch(() => null),
      itemId ? prisma.inspectionItem.findUnique({ where: { id: String(itemId) }, select: { tagNumber: true } }).catch(() => null) : Promise.resolve(null),
      activityId ? prisma.inspectionActivity.findUnique({ where: { id: String(activityId) }, select: { clauseNumber: true, activityName: true } }).catch(() => null) : Promise.resolve(null),
      prisma.photo.count({ where: { inspectionId } }).catch(() => 0),
    ]);

    const aiService = new AIService();
    const canAiAnalyze = aiService.isEnabled() && (!caption || isGenericPhotoFilename(caption)) && rawFiles.length <= 10;

    const createdPhotos = [];
    const pendingAiTasks: Array<{ photoId: string; fileBuf: Buffer; mimeType: string; effectiveCategory: string }> = [];

    for (let i = 0; i < rawFiles.length; i++) {
      const file = rawFiles[i];
      let fileBuf: Buffer | null = null;
      let base64Data: string | null = null;
      try {
        if (file.buffer) {
          fileBuf = file.buffer;
          base64Data = file.buffer.toString('base64');
        } else if (file.path && fs.existsSync(file.path)) {
          fileBuf = fs.readFileSync(file.path);
          base64Data = fileBuf.toString('base64');
        }
      } catch {}

      let effectiveCategory = category || 'Other';
      let photoCaption = '';

      if (caption && !isGenericPhotoFilename(caption)) {
        photoCaption = rawFiles.length > 1 ? `${caption.trim()} (${i + 1})` : caption.trim();
      } else {
        photoCaption = buildCleanPhotoCaption({
          rawCaption: caption,
          originalFilename: file.originalname,
          category: effectiveCategory,
          itemTag: itemMeta?.tagNumber,
          activityName: actMeta?.activityName,
          clauseNumber: actMeta?.clauseNumber,
          index: existingPhotoCount + i,
          total: existingPhotoCount + rawFiles.length,
        });
      }

      const photo = await prisma.photo.create({
        data: {
          inspectionId,
          storageKey: file.path,
          fileData: base64Data,
          originalFilename: file.originalname,
          category: effectiveCategory,
          caption: photoCaption,
          itemId: itemId || undefined,
          activityId: activityId || undefined,
          resultId: resultId || undefined,
        },
      });
      createdPhotos.push(photo);

      if ((!caption || isGenericPhotoFilename(caption)) && canAiAnalyze && fileBuf && fileBuf.length <= 6 * 1024 * 1024) {
        pendingAiTasks.push({
          photoId: photo.id,
          fileBuf,
          mimeType: file.mimetype || 'image/jpeg',
          effectiveCategory,
        });
      }
    }

    // Return response immediately and refine captions via Gemini AI asynchronously in small concurrent batches
    if (pendingAiTasks.length > 0) {
      setImmediate(async () => {
        const CONCURRENCY = 3;
        for (let idx = 0; idx < pendingAiTasks.length; idx += CONCURRENCY) {
          const chunk = pendingAiTasks.slice(idx, idx + CONCURRENCY);
          await Promise.allSettled(
            chunk.map(async (task) => {
              try {
                const aiPhoto = await aiService.analyzeInspectionPhoto(task.fileBuf, task.mimeType, {
                  itemTag: itemMeta?.tagNumber || undefined,
                  category: task.effectiveCategory,
                  activityName: actMeta ? `${actMeta.clauseNumber} - ${actMeta.activityName}` : undefined,
                  materialDescription: inspectionMeta?.materialDescription || undefined,
                });
                const updateData: any = {};
                if (aiPhoto?.caption && !isGenericPhotoFilename(aiPhoto.caption)) {
                  updateData.caption = aiPhoto.caption.trim();
                }
                if (aiPhoto?.suggestedCategory) {
                  updateData.aiSuggestedCategory = aiPhoto.suggestedCategory.trim();
                  if (!category || category === 'Other') updateData.category = updateData.aiSuggestedCategory;
                }
                if (aiPhoto?.ocrText) updateData.ocrText = undefined;
                if (aiPhoto?.ocrText) updateData.ocrExtractedText = aiPhoto.ocrText.trim();
                delete updateData.ocrText;
                if (Object.keys(updateData).length > 0) {
                  await prisma.photo.update({ where: { id: task.photoId }, data: updateData }).catch(() => {});
                }
              } catch (aiErr: any) {
                console.warn('[photoRoutes/upload] Background AI caption notice:', aiErr?.message);
              }
            })
          );
        }
      });
    }

    if (createdPhotos.length === 1) {
      return res.json({ ...createdPhotos[0], photos: createdPhotos, count: 1 });
    }
    res.json({ success: true, count: createdPhotos.length, photos: createdPhotos });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get photos (optionally by inspectionId) — exclude base64 fileData blobs from list queries to keep RAM low
router.get('/', async (req, res) => {
  try {
    const where: any = {};
    if (req.query.inspectionId) where.inspectionId = String(req.query.inspectionId);
    const photos = await prisma.photo.findMany({
      where,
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
    });
    res.json(photos);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Serve photo file by ID
router.get('/file/:id', async (req, res) => {
  try {
    const photo = await prisma.photo.findUnique({ where: { id: req.params.id } });
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    let filePath = path.resolve(photo.storageKey);
    if (!fs.existsSync(filePath)) {
      const base = path.basename(photo.storageKey);
      const candidates = [
        path.join(photosDir, base),
        path.join(storageDir, 'photos', base),
        path.join(process.cwd(), 'storage', 'photos', base),
        path.resolve(__dirname, '../../../storage/photos', base),
        path.resolve(__dirname, '../../storage/photos', base),
      ];
      for (const cand of candidates) {
        if (cand && fs.existsSync(cand)) {
          filePath = cand;
          break;
        }
      }
    }
    if (!fs.existsSync(filePath)) {
      if ((photo as any).fileData) {
        const buf = Buffer.from((photo as any).fileData, 'base64');
        const ext = path.extname(photo.originalFilename || photo.storageKey).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
        res.setHeader('Content-Type', mime);
        return res.send(buf);
      }
      return res.status(404).json({ error: 'File not found' });
    }
    res.sendFile(filePath);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update single photo (caption, category, itemId, activityId)
router.put('/:id', async (req, res) => {
  try {
    const { caption, category, itemId, activityId } = req.body || {};
    const data: any = {};
    if (caption !== undefined) data.caption = String(caption).trim();
    if (category !== undefined) data.category = String(category).trim() || 'Other';
    if (itemId !== undefined) data.itemId = itemId || null;
    if (activityId !== undefined) data.activityId = activityId || null;
    const updated = await prisma.photo.update({
      where: { id: req.params.id },
      data,
    });
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Clean & AI-caption WhatsApp / camera-named photos for an inspection
router.post('/auto-caption/:inspectionId', async (req, res) => {
  try {
    const inspectionId = req.params.inspectionId;
    const forceAll = Boolean(req.body?.forceAll);
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      include: {
        items: true,
        activities: true,
        photos: { orderBy: { sortOrder: 'asc' } },
      },
    });
    if (!inspection) return res.status(404).json({ error: 'Inspection not found' });

    const aiService = new AIService();
    let updatedCount = 0;
    let aiCount = 0;

    for (let i = 0; i < (inspection.photos || []).length; i++) {
      const p = inspection.photos[i];
      if (!forceAll && p.caption && !isGenericPhotoFilename(p.caption)) continue;

      const linkedItem = (inspection.items || []).find(it => it.id === p.itemId);
      const linkedAct = (inspection.activities || []).find(a => a.id === p.activityId);

      let buf: Buffer | null = null;
      const diskPaths = [
        p.storageKey ? path.resolve(p.storageKey) : '',
        p.storageKey ? path.join(photosDir, path.basename(p.storageKey)) : '',
      ].filter(Boolean);
      for (const dp of diskPaths) {
        if (fs.existsSync(dp)) {
          buf = fs.readFileSync(dp);
          break;
        }
      }
      if (!buf && p.fileData) {
        buf = Buffer.from(p.fileData, 'base64');
      }

      let newCaption = '';
      let newCategory = p.category || 'Other';
      let aiSuggestedCategory: string | undefined;
      let ocrExtractedText: string | undefined;

      if (aiService.isEnabled() && buf && buf.length <= 6 * 1024 * 1024) {
        try {
          const ext = path.extname(p.originalFilename || p.storageKey || '').toLowerCase();
          const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
          const aiPhoto = await aiService.analyzeInspectionPhoto(buf, mime, {
            itemTag: linkedItem?.tagNumber,
            category: newCategory,
            activityName: linkedAct ? `${linkedAct.clauseNumber} - ${linkedAct.activityName}` : undefined,
            materialDescription: inspection.materialDescription || undefined,
          });
          if (aiPhoto?.caption && !isGenericPhotoFilename(aiPhoto.caption)) {
            newCaption = aiPhoto.caption.trim();
            aiCount++;
          }
          if (aiPhoto?.suggestedCategory) {
            aiSuggestedCategory = aiPhoto.suggestedCategory.trim();
            if (!newCategory || newCategory === 'Other') newCategory = aiSuggestedCategory;
          }
          if (aiPhoto?.ocrText) ocrExtractedText = aiPhoto.ocrText.trim();
        } catch (aiErr: any) {
          console.warn(`[auto-caption] AI notice for photo ${p.id}:`, aiErr?.message);
        }
      }

      if (!newCaption) {
        newCaption = buildCleanPhotoCaption({
          rawCaption: p.caption,
          originalFilename: p.originalFilename,
          category: newCategory,
          itemTag: linkedItem?.tagNumber,
          activityName: linkedAct?.activityName,
          clauseNumber: linkedAct?.clauseNumber,
          index: i,
          total: inspection.photos.length,
        });
      }

      await prisma.photo.update({
        where: { id: p.id },
        data: {
          caption: newCaption,
          category: newCategory,
          ...(aiSuggestedCategory ? { aiSuggestedCategory } : {}),
          ...(ocrExtractedText ? { ocrExtractedText } : {}),
        },
      });
      updatedCount++;
    }

    res.json({
      success: true,
      updatedCount,
      aiCount,
      message: updatedCount > 0
        ? `Renamed ${updatedCount} photo caption(s)${aiCount > 0 ? ` (${aiCount} analyzed with AI vision)` : ''}.`
        : 'All photos already have clean captions.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete photo
router.delete('/:id', async (req, res) => {
  try {
    const photo = await prisma.photo.findUnique({ where: { id: req.params.id } });
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    // Delete file
    if (fs.existsSync(photo.storageKey)) fs.unlinkSync(photo.storageKey);
    await prisma.photo.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete multiple photos in one go (Batch Delete)
router.post('/delete-batch', async (req, res) => {
  try {
    const { photoIds } = req.body;
    if (!photoIds || !Array.isArray(photoIds) || photoIds.length === 0) {
      return res.status(400).json({ error: 'photoIds array is required' });
    }

    const photos = await prisma.photo.findMany({
      where: { id: { in: photoIds } },
    });

    for (const p of photos) {
      try {
        if (p.storageKey && fs.existsSync(p.storageKey)) {
          fs.unlinkSync(p.storageKey);
        }
      } catch (fileErr) {
        console.warn('Could not delete photo file from disk:', fileErr);
      }
    }

    const deleted = await prisma.photo.deleteMany({
      where: { id: { in: photoIds } },
    });

    res.json({ success: true, count: deleted.count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Batch update photo attributes (category, itemId)
router.post('/update-batch', async (req, res) => {
  try {
    const { photoIds, category, itemId } = req.body;
    if (!photoIds || !Array.isArray(photoIds) || photoIds.length === 0) {
      return res.status(400).json({ error: 'photoIds array is required' });
    }

    const data: any = {};
    if (category) data.category = category;
    if (itemId !== undefined) data.itemId = itemId || null;

    const updated = await prisma.photo.updateMany({
      where: { id: { in: photoIds } },
      data,
    });

    res.json({ success: true, count: updated.count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
