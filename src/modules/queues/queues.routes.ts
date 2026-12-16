import { Router, Request, Response, NextFunction } from 'express';
import { dbPool } from '../../config/db';
import { sendSuccess } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { authenticate, authorize } from '../../middlewares/auth';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import crypto from 'crypto';

const router = Router();

/**
 * @openapi
 * /api/queues:
 *   get:
 *     tags:
 *       - Queues
 *     summary: Get live queue list with status, date, and barber filters
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [all, waiting, in_progress, completed, skipped]
 *       - in: query
 *         name: date
 *         schema:
 *           type: string
 *         description: Date formatted YYYY-MM-DD
 *       - in: query
 *         name: barberId
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Queue items
 */
router.get('/', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, date, barberId } = req.query;

    let enforcedBarberId: string | undefined;
    if (req.user?.role === 'barber') {
      const [barberProfile] = await dbPool.query<RowDataPacket[]>(
        'SELECT id FROM barbers WHERE user_id = ? LIMIT 1',
        [req.user.id]
      );
      if (barberProfile.length === 0) {
        return sendSuccess(res, [], 'OK', 200, { totalCount: 0 });
      }
      enforcedBarberId = barberProfile[0].id;
    }

    let query = `
      SELECT 
        q.id as queue_id,
        q.queue_number,
        q.status as queue_status,
        q.estimated_wait_time_mins,
        q.joined_at,
        b.id as booking_id,
        b.booking_date,
        b.start_time,
        b.status as booking_status,
        b.total_price,
        c.full_name as customer_name,
        c.phone_number as customer_phone,
        br.id as barber_id,
        br.full_name as barber_name,
        (SELECT STRING_AGG(s.name, ', ') 
         FROM booking_services bs 
         JOIN services s ON s.id = bs.service_id 
         WHERE bs.booking_id = b.id) as services
      FROM queues q
      JOIN bookings b ON b.id = q.booking_id
      LEFT JOIN customers c ON c.id = b.customer_id
      LEFT JOIN barbers br ON br.id = b.barber_id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (status && typeof status === 'string' && status !== 'all') {
      query += ` AND q.status = ?`;
      params.push(status);
    }

    if (date && typeof date === 'string') {
      query += ` AND b.booking_date = ?`;
      params.push(date);
    }

    if (enforcedBarberId) {
      query += ` AND b.barber_id = ?`;
      params.push(enforcedBarberId);
    } else if (barberId && typeof barberId === 'string' && barberId !== 'all') {
      query += ` AND b.barber_id = ?`;
      params.push(barberId);
    }

    query += ` ORDER BY q.joined_at ASC`;

    const [rows] = await dbPool.query<RowDataPacket[]>(query, params);
    return sendSuccess(res, rows, 'OK', 200, { totalCount: rows.length });
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /api/queues/check-in:
 *   post:
 *     tags:
 *       - Queues
 *     summary: Customer arrives at barbershop, generates queue number
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - bookingId
 *             properties:
 *               bookingId:
 *                 type: string
 *     responses:
 *       201:
 *         description: Check-in successful, queue number assigned
 *       404:
 *         description: Booking not found
 */
router.post('/check-in', authenticate, authorize('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { bookingId } = req.body;
    if (!bookingId) throw new AppError('bookingId wajib diisi', 400);

    await conn.beginTransaction();

    const [booking] = await conn.query<RowDataPacket[]>(
      'SELECT id, status, booking_date FROM bookings WHERE id = ? FOR UPDATE',
      [bookingId]
    );
    if (booking.length === 0) {
      await conn.rollback();
      throw new AppError('Booking tidak ditemukan', 404);
    }

    const [existingQueue] = await conn.query<RowDataPacket[]>(
      'SELECT id, queue_number, status FROM queues WHERE booking_id = ? FOR UPDATE',
      [bookingId]
    );
    if (existingQueue.length > 0) {
      await conn.commit();
      return sendSuccess(res, existingQueue[0], 'Pelanggan sudah terdaftar di antrian');
    }

    // Generate queue number like A-001, A-002 for today (PostgreSQL-safe without aggregate FOR UPDATE)
    const [todayQueues] = await conn.query<RowDataPacket[]>(
      'SELECT queue_number FROM queues WHERE joined_at::date = CURRENT_DATE FOR UPDATE'
    );
    let maxSeq = 0;
    for (const row of todayQueues) {
      const match = String(row.queue_number || '').match(/(\d+)$/);
      if (match) {
        const num = Number(match[1]);
        if (num > maxSeq) maxSeq = num;
      }
    }
    const nextSeq = String(Math.max(todayQueues.length, maxSeq) + 1).padStart(3, '0');
    const queueNumber = `A-${nextSeq}`;

    const queueId = crypto.randomUUID();
    await conn.query(
      `INSERT INTO queues (id, booking_id, queue_number, estimated_wait_time_mins, status)
       VALUES (?, ?, ?, 15, 'waiting')`,
      [queueId, bookingId, queueNumber]
    );

    await conn.query(
      "UPDATE bookings SET status = 'in_queue', check_in_method = 'manual_cashier', checked_in_at = CURRENT_TIMESTAMP WHERE id = ?",
      [bookingId]
    );

    await conn.commit();

    return sendSuccess(res, { queueId, queueNumber, status: 'waiting' }, 'Check-in berhasil, nomor antrian diterbitkan', 201);
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

/**
 * @openapi
 * /api/queues/{id}/status:
 *   patch:
 *     tags:
 *       - Queues
 *     summary: Update queue Kanban status (waiting -> in_progress -> completed / skipped)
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
 *             required:
 *               - status
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [waiting, in_progress, completed, skipped]
 *     responses:
 *       200:
 *         description: Queue status updated successfully
 *       404:
 *         description: Queue not found
 */
router.patch('/:id/status', authenticate, authorize('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { id } = req.params;
    const { status } = req.body; // 'waiting', 'in_progress', 'completed', 'skipped'

    if (!['waiting', 'in_progress', 'completed', 'skipped'].includes(status)) {
      throw new AppError('Status antrian tidak valid', 400);
    }

    await conn.beginTransaction();

    const [qRows] = await conn.query<RowDataPacket[]>('SELECT booking_id FROM queues WHERE id = ? FOR UPDATE', [id]);
    if (qRows.length === 0) {
      await conn.rollback();
      throw new AppError('Antrian tidak ditemukan', 404);
    }

    await conn.query(
      `UPDATE queues
       SET status = ?,
           called_at = CASE WHEN ? = 'in_progress' THEN COALESCE(called_at, CURRENT_TIMESTAMP) ELSE called_at END,
           completed_at = CASE WHEN ? = 'completed' THEN CURRENT_TIMESTAMP ELSE NULL END
       WHERE id = ?`,
      [status, status, status, id]
    );

    // Sync booking status
    let bookingStatus = 'in_queue';
    if (status === 'in_progress') bookingStatus = 'in_service';
    else if (status === 'completed') bookingStatus = 'completed';
    else if (status === 'skipped') bookingStatus = 'cancelled';

    await conn.query(
      `UPDATE bookings
       SET status = ?,
           service_started_at = CASE WHEN ? = 'in_service' THEN COALESCE(service_started_at, CURRENT_TIMESTAMP) ELSE service_started_at END,
           service_completed_at = CASE WHEN ? = 'completed' THEN CURRENT_TIMESTAMP ELSE NULL END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [bookingStatus, bookingStatus, bookingStatus, qRows[0].booking_id]
    );

    await conn.commit();

    return sendSuccess(res, { id, status, bookingStatus }, 'Status antrian berhasil diperbarui');
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

/**
 * @openapi
 * /api/queues/{id}:
 *   delete:
 *     tags:
 *       - Queues
 *     summary: Delete a queue item and cancel related booking
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Queue deleted successfully
 *       404:
 *         description: Queue not found
 */
router.delete('/:id', authenticate, authorize('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { id } = req.params;
    await conn.beginTransaction();

    const [qRows] = await conn.query<RowDataPacket[]>('SELECT booking_id FROM queues WHERE id = ? FOR UPDATE', [id]);
    if (qRows.length === 0) {
      await conn.rollback();
      throw new AppError('Antrian tidak ditemukan', 404);
    }

    await conn.query('DELETE FROM queues WHERE id = ?', [id]);
    await conn.query("UPDATE bookings SET status = 'cancelled' WHERE id = ?", [qRows[0].booking_id]);

    await conn.commit();
    return sendSuccess(res, { id }, 'Antrian berhasil dihapus');
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

/**
 * @openapi
 * /api/queues/walk-in:
 *   post:
 *     tags:
 *       - Queues
 *     summary: Register instant walk-in customer into active queue
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               customerName:
 *                 type: string
 *                 example: Budi Santoso
 *               customerPhone:
 *                 type: string
 *                 example: 081298765432
 *               barberId:
 *                 type: string
 *               serviceIds:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       201:
 *         description: Walk-in customer registered to queue
 */
router.post('/walk-in', authenticate, authorize('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { customerName = 'Pelanggan Walk-in', customerPhone, barberId, serviceIds = [] } = req.body;
    const cleanCustomerName =
      typeof customerName === 'string' && customerName.trim() !== '' ? customerName.trim() : 'Pelanggan Walk-in';
    const cleanCustomerPhone =
      typeof customerPhone === 'string' && customerPhone.trim() !== '' ? customerPhone.trim() : null;

    await conn.beginTransaction();

    // Pick or create customer safely (satisfying users FK and unique NOT NULL phone_number)
    let customerId: string | undefined;
    if (cleanCustomerPhone) {
      const [byPhone] = await conn.query<RowDataPacket[]>(
        'SELECT id FROM customers WHERE phone_number = ? LIMIT 1 FOR UPDATE',
        [cleanCustomerPhone]
      );
      if (byPhone.length > 0) customerId = byPhone[0].id;
    }
    if (!customerId && cleanCustomerName !== 'Pelanggan Walk-in') {
      const [byName] = await conn.query<RowDataPacket[]>(
        'SELECT id FROM customers WHERE LOWER(full_name) = LOWER(?) LIMIT 1 FOR UPDATE',
        [cleanCustomerName]
      );
      if (byName.length > 0) customerId = byName[0].id;
    }
    if (!customerId) {
      customerId = crypto.randomUUID();
      const walkInUserId = crypto.randomUUID();
      const walkInEmail = `walkin-${Date.now().toString(36)}-${crypto.randomInt(100, 999)}@trim.local`;
      const finalPhone = cleanCustomerPhone || `0800${crypto.randomInt(10000000, 99999999)}`;

      await conn.query(
        `INSERT INTO users (id, email, password_hash, role)
         VALUES (?, ?, '$2a$12$e8yM2dK5WvA8qKqj8/5Gzeu0uXk7n0Xk8vK3/b1q7w6YdC6Vf2d2i', 'customer')`,
        [walkInUserId, walkInEmail]
      );
      await conn.query(
        'INSERT INTO customers (id, user_id, full_name, phone_number) VALUES (?, ?, ?, ?)',
        [customerId, walkInUserId, cleanCustomerName, finalPhone]
      );
    }

    // Pick default barber if not specified
    let bId = barberId;
    if (!bId || bId === 'all') {
      const [barberRows] = await conn.query<RowDataPacket[]>('SELECT id FROM barbers WHERE is_active = TRUE LIMIT 1');
      bId = barberRows[0]?.id;
    }
    if (!bId) {
      throw new AppError('Belum ada kapster aktif yang tersedia untuk antrean walk-in', 400);
    }

    // Fetch selected services and compute total price & duration
    let totalPrice = 50000;
    let totalDuration = 30;
    let selectedServices: RowDataPacket[] = [];
    if (Array.isArray(serviceIds) && serviceIds.length > 0) {
      const [srvRows] = await conn.query<RowDataPacket[]>(
        'SELECT id, price, duration_minutes FROM services WHERE id = ANY(?::text[])',
        [serviceIds]
      );
      if (srvRows.length > 0) {
        selectedServices = srvRows;
        totalPrice = srvRows.reduce((sum, s) => sum + Number(s.price || 0), 0);
        totalDuration = srvRows.reduce((sum, s) => sum + Number(s.duration_minutes || 30), 0);
      }
    }

    const bookingId = crypto.randomUUID();
    const bookingCode = `TRIM-W-${Date.now().toString(36).toUpperCase()}`;
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:00`;
    const endMinutes = now.getHours() * 60 + now.getMinutes() + totalDuration;
    const endH = Math.floor(endMinutes / 60) % 24;
    const endM = endMinutes % 60;
    const endTimeStr = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}:00`;

    await conn.query(
      `INSERT INTO bookings (id, booking_code, customer_id, barber_id, booking_date, start_time, end_time, status, check_in_method, checked_in_at, total_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'in_queue', 'manual_cashier', CURRENT_TIMESTAMP, ?)`,
      [bookingId, bookingCode, customerId, bId, todayStr, timeStr, endTimeStr, totalPrice]
    );

    // Link booking services with id and price_at_booking (NOT NULL in schema)
    for (const s of selectedServices) {
      await conn.query(
        'INSERT INTO booking_services (id, booking_id, service_id, price_at_booking) VALUES (?, ?, ?, ?)',
        [crypto.randomUUID(), bookingId, s.id, Number(s.price || 0)]
      );
    }

    // Generate queue number safely without aggregate FOR UPDATE
    const [todayQueues] = await conn.query<RowDataPacket[]>(
      'SELECT queue_number FROM queues WHERE joined_at::date = CURRENT_DATE FOR UPDATE'
    );
    let maxSeq = 0;
    for (const row of todayQueues) {
      const match = String(row.queue_number || '').match(/(\d+)$/);
      if (match) {
        const num = Number(match[1]);
        if (num > maxSeq) maxSeq = num;
      }
    }
    const nextSeq = String(Math.max(todayQueues.length, maxSeq) + 1).padStart(3, '0');
    const queueNumber = `A-${nextSeq}`;

    const queueId = crypto.randomUUID();
    await conn.query(
      `INSERT INTO queues (id, booking_id, queue_number, estimated_wait_time_mins, status)
       VALUES (?, ?, ?, 15, 'waiting')`,
      [queueId, bookingId, queueNumber]
    );

    await conn.commit();

    return sendSuccess(
      res,
      { queueId, queueNumber, bookingId, customerName: cleanCustomerName, status: 'waiting' },
      'Antrean walk-in berhasil didaftarkan',
      201
    );
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

export default router;
