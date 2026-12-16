import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { dbPool } from '../../config/db';
import { sendSuccess } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { authenticate, authorize } from '../../middlewares/auth';
import { RowDataPacket } from 'mysql2';

const router = Router();

const SHAPE_TO_DB: Record<string, string> = {
  oval: 'Oval',
  bulat: 'Round',
  round: 'Round',
  persegi: 'Square',
  square: 'Square',
  segitiga: 'Heart',
  heart: 'Heart',
  berlian: 'Diamond',
  diamond: 'Diamond',
  lonjong: 'Oblong',
  oblong: 'Oblong',
};

const DB_TO_FE_SHAPE: Record<string, string> = {
  Oval: 'Oval',
  Round: 'Bulat',
  Square: 'Persegi',
  Heart: 'Segitiga',
  Diamond: 'Berlian',
  Oblong: 'Lonjong',
};

function mapShapeToDb(shape: string): string {
  return SHAPE_TO_DB[shape.trim().toLowerCase()] || shape.trim();
}

function mapShapesToFe(rawShapes: string | null | undefined): string[] {
  if (!rawShapes) return ['Oval'];
  return rawShapes
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => DB_TO_FE_SHAPE[s] || s);
}

/**
 * @openapi
 * /api/hairstyles:
 *   get:
 *     tags:
 *       - Hairstyles
 *     summary: Get hairstyle catalog formatted matching Frontend THairstyle
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *       - in: query
 *         name: faceShape
 *         schema:
 *           type: string
 *       - in: query
 *         name: hairType
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of hairstyles matching THairstyle
 */
router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { search, faceShape, hairType } = req.query;

    let query = `
      SELECT 
        h.id, h.name, h.hair_type, h.maintenance_level, h.image_url, h.description, h.is_active,
        (SELECT STRING_AGG(fs.shape_name, ',') 
         FROM hairstyle_face_shapes hfs 
         JOIN face_shapes fs ON fs.id = hfs.face_shape_id 
         WHERE hfs.hairstyle_id = h.id) as face_shapes
      FROM hairstyles h
      WHERE 1=1
    `;
    const params: any[] = [];

    if (search && typeof search === 'string' && search.trim() !== '') {
      query += ` AND h.name ILIKE ?`;
      params.push(`%${search.trim()}%`);
    }

    if (hairType && typeof hairType === 'string' && !['Semua', 'all'].includes(hairType)) {
      query += ` AND h.hair_type ILIKE ?`;
      params.push(`%${hairType}%`);
    }

    if (faceShape && typeof faceShape === 'string' && !['Semua', 'Semua bentuk wajah', 'all'].includes(faceShape)) {
      const dbShape = mapShapeToDb(faceShape);
      query += ` AND EXISTS (
        SELECT 1 FROM hairstyle_face_shapes hfs 
        JOIN face_shapes fs ON fs.id = hfs.face_shape_id 
        WHERE hfs.hairstyle_id = h.id AND (LOWER(fs.shape_name) = LOWER(?) OR LOWER(fs.shape_name) = LOWER(?))
      )`;
      params.push(dbShape, faceShape.trim());
    }

    query += ` ORDER BY h.name ASC`;

    const [rows] = await dbPool.query<RowDataPacket[]>(query, params);

    const data = rows.map((h) => {
      const slug = h.name.toLowerCase().replace(/\s+/g, '-');
      const imageName = `${slug}.jpg`;
      return {
        id: slug,
        uuid: h.id,
        name: h.name,
        faceShapes: mapShapesToFe(h.face_shapes),
        description: h.description || `Potongan rambut ${h.name} dengan gaya modern dan rapi.`,
        hairType: h.hair_type || 'Lurus',
        maintenanceLevel: Number(h.maintenance_level || 2),
        image: h.image_url || `/hairstyles/${imageName}.png`,
        imageName,
        isAiActive: Boolean(h.is_active),
      };
    });

    return sendSuccess(res, data, 'OK', 200, { totalCount: data.length });
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /api/hairstyles/{id}:
 *   get:
 *     tags:
 *       - Hairstyles
 *     summary: Get single hairstyle details by slug or UUID
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Hairstyle details
 *       404:
 *         description: Hairstyle not found
 */
router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const [rows] = await dbPool.query<RowDataPacket[]>(
      `SELECT h.id, h.name, h.hair_type, h.maintenance_level, h.image_url, h.description, h.is_active,
              STRING_AGG(fs.shape_name, ',') as face_shapes
       FROM hairstyles h
       LEFT JOIN hairstyle_face_shapes hfs ON hfs.hairstyle_id = h.id
       LEFT JOIN face_shapes fs ON fs.id = hfs.face_shape_id
       WHERE h.id = ? OR LOWER(REPLACE(h.name, ' ', '-')) = LOWER(?) OR h.name ILIKE ?
       GROUP BY h.id, h.name, h.hair_type, h.maintenance_level, h.image_url, h.description, h.is_active
       LIMIT 1`,
      [id, id, `%${id.replace(/-/g, ' ')}%`]
    );

    if (rows.length === 0) {
      throw new AppError('Model rambut tidak ditemukan', 404);
    }

    const h = rows[0];
    const slug = h.name.toLowerCase().replace(/\s+/g, '-');
    const imageName = `${slug}.jpg`;

    return sendSuccess(res, {
      id: slug,
      uuid: h.id,
      name: h.name,
      faceShapes: mapShapesToFe(h.face_shapes),
      description: h.description || `Potongan rambut ${h.name} dengan gaya modern dan rapi.`,
      hairType: h.hair_type || 'Lurus',
      maintenanceLevel: Number(h.maintenance_level || 2),
      image: h.image_url || `/hairstyles/${imageName}.png`,
      imageName,
      isAiActive: Boolean(h.is_active),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /api/hairstyles:
 *   post:
 *     tags:
 *       - Hairstyles
 *     summary: Add new hairstyle to catalog and map to face shapes
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *             properties:
 *               name:
 *                 type: string
 *                 example: Buzz Cut
 *               hairType:
 *                 type: string
 *                 example: Lurus
 *               maintenanceLevel:
 *                 type: integer
 *                 example: 1
 *               description:
 *                 type: string
 *                 example: Potongan rambut sangat pendek dan praktis
 *               faceShapes:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["Oval", "Persegi"]
 *               isAiActive:
 *                 type: boolean
 *                 example: true
 *     responses:
 *       201:
 *         description: Hairstyle created successfully
 */
router.post('/', authenticate, authorize('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const {
      name,
      hairType = 'Lurus',
      maintenanceLevel = 2,
      description,
      imageUrl: providedImageUrl,
      faceShapes = ['Oval'],
      isAiActive = true,
    } = req.body;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) throw new AppError('Nama model rambut wajib diisi', 400);

    const parsedLevel = Math.round(Number(maintenanceLevel));
    if (!Number.isFinite(parsedLevel) || parsedLevel < 1 || parsedLevel > 5) {
      throw new AppError('Level perawatan harus bilangan bulat antara 1 sampai 5', 400);
    }

    const hairstyleId = crypto.randomUUID();
    const slug = cleanName.toLowerCase().replace(/\s+/g, '-');
    const finalImageUrl =
      typeof providedImageUrl === 'string' && providedImageUrl.trim() !== ''
        ? providedImageUrl.trim()
        : `/hairstyles/${slug}.jpg`;

    await conn.beginTransaction();

    await conn.query(
      `INSERT INTO hairstyles (id, name, hair_type, maintenance_level, image_url, description, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        hairstyleId,
        cleanName,
        (typeof hairType === 'string' && hairType.trim()) || 'Lurus',
        parsedLevel,
        finalImageUrl,
        typeof description === 'string' && description.trim() !== '' ? description.trim() : null,
        Boolean(isAiActive),
      ]
    );

    const shapeList = Array.isArray(faceShapes) && faceShapes.length > 0 ? faceShapes : ['Oval'];
    for (const shapeName of shapeList) {
      const dbShape = mapShapeToDb(String(shapeName));
      const [fs] = await conn.query<RowDataPacket[]>(
        'SELECT id FROM face_shapes WHERE LOWER(shape_name) = LOWER(?) OR LOWER(shape_name) = LOWER(?) LIMIT 1',
        [dbShape, String(shapeName).trim()]
      );
      if (fs.length > 0) {
        await conn.query(
          'INSERT INTO hairstyle_face_shapes (hairstyle_id, face_shape_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
          [hairstyleId, fs[0].id]
        );
      }
    }

    await conn.commit();
    return sendSuccess(res, { id: slug, uuid: hairstyleId, name: cleanName }, 'Model rambut berhasil ditambahkan', 201);
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

/**
 * @openapi
 * /api/hairstyles/{id}:
 *   put:
 *     tags:
 *       - Hairstyles
 *     summary: Update hairstyle details in catalog
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               hairType:
 *                 type: string
 *               maintenanceLevel:
 *                 type: integer
 *               description:
 *                 type: string
 *               isAiActive:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Hairstyle updated successfully
 */
router.put('/:id', authenticate, authorize('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { id } = req.params;
    const { name, hairType, maintenanceLevel, description, imageUrl, faceShapes, isAiActive } = req.body;

    const [find] = await conn.query<RowDataPacket[]>(
      'SELECT id FROM hairstyles WHERE id = ? OR LOWER(REPLACE(name, \' \', \'-\')) = LOWER(?) OR name ILIKE ? LIMIT 1',
      [id, id, `%${id.replace(/-/g, ' ')}%`]
    );
    if (find.length === 0) throw new AppError('Model rambut tidak ditemukan', 404);
    const actualId = find[0].id;

    let parsedLevel: number | null = null;
    if (maintenanceLevel !== undefined && maintenanceLevel !== null && maintenanceLevel !== '') {
      parsedLevel = Math.round(Number(maintenanceLevel));
      if (!Number.isFinite(parsedLevel) || parsedLevel < 1 || parsedLevel > 5) {
        throw new AppError('Level perawatan harus bilangan bulat antara 1 sampai 5', 400);
      }
    }

    const cleanName = typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
    const cleanHairType = typeof hairType === 'string' && hairType.trim() !== '' ? hairType.trim() : null;
    const cleanDescription = typeof description === 'string' ? description.trim() : null;
    const cleanImageUrl = typeof imageUrl === 'string' && imageUrl.trim() !== '' ? imageUrl.trim() : null;

    await conn.beginTransaction();

    await conn.query(
      `UPDATE hairstyles
       SET name = COALESCE(?, name),
           hair_type = COALESCE(?, hair_type),
           maintenance_level = COALESCE(?, maintenance_level),
           description = COALESCE(?, description),
           image_url = COALESCE(?, image_url),
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [
        cleanName,
        cleanHairType,
        parsedLevel,
        cleanDescription,
        cleanImageUrl,
        typeof isAiActive === 'boolean' ? isAiActive : null,
        actualId,
      ]
    );

    if (Array.isArray(faceShapes)) {
      await conn.query('DELETE FROM hairstyle_face_shapes WHERE hairstyle_id = ?', [actualId]);
      for (const shapeName of faceShapes) {
        const dbShape = mapShapeToDb(String(shapeName));
        const [fs] = await conn.query<RowDataPacket[]>(
          'SELECT id FROM face_shapes WHERE LOWER(shape_name) = LOWER(?) OR LOWER(shape_name) = LOWER(?) LIMIT 1',
          [dbShape, String(shapeName).trim()]
        );
        if (fs.length > 0) {
          await conn.query(
            'INSERT INTO hairstyle_face_shapes (hairstyle_id, face_shape_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
            [actualId, fs[0].id]
          );
        }
      }
    }

    await conn.commit();
    return sendSuccess(res, { id: actualId }, 'Model rambut berhasil diperbarui');
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

/**
 * @openapi
 * /api/hairstyles/{id}:
 *   delete:
 *     tags:
 *       - Hairstyles
 *     summary: Delete a hairstyle and its related face shape mapping
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Hairstyle deleted successfully
 */
router.delete('/:id', authenticate, authorize('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { id } = req.params;
    const [find] = await conn.query<RowDataPacket[]>(
      'SELECT id, name FROM hairstyles WHERE id = ? OR LOWER(REPLACE(name, \' \', \'-\')) = LOWER(?) OR name ILIKE ? LIMIT 1',
      [id, id, `%${id.replace(/-/g, ' ')}%`]
    );
    if (find.length === 0) throw new AppError('Model rambut tidak ditemukan', 404);
    const actualId = find[0].id;

    await conn.beginTransaction();
    await conn.query('UPDATE bookings SET requested_hairstyle_id = NULL WHERE requested_hairstyle_id = ?', [actualId]);
    await conn.query('UPDATE customers SET favorite_hairstyle_id = NULL WHERE favorite_hairstyle_id = ?', [actualId]);
    await conn.query('DELETE FROM ai_recommendations WHERE hairstyle_id = ?', [actualId]);
    await conn.query('DELETE FROM hairstyle_face_shapes WHERE hairstyle_id = ?', [actualId]);
    await conn.query('DELETE FROM hairstyles WHERE id = ?', [actualId]);
    await conn.commit();

    return sendSuccess(res, { id: actualId }, `Model rambut "${find[0].name}" berhasil dihapus`);
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

export default router;
