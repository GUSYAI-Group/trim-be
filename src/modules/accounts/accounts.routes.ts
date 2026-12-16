import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { dbPool } from '../../config/db';
import { sendSuccess } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import crypto from 'crypto';
import { authenticate, authorize } from '../../middlewares/auth';

const router = Router();

// Guard accounts management to owner role
router.use(authenticate, authorize('owner'));

/**
 * @openapi
 * /api/accounts:
 *   get:
 *     tags:
 *       - Accounts
 *     summary: Get all system user accounts (Admin/Owner)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by email or name
 *       - in: query
 *         name: role
 *         schema:
 *           type: string
 *           enum: [all, owner, admin, barber, customer]
 *     responses:
 *       200:
 *         description: List of user accounts
 */
router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { search, role } = req.query;

    let query = `
      SELECT 
        u.id,
        u.email,
        u.role,
        u.is_active,
        u.created_at,
        u.updated_at,
        COALESCE(c.full_name, b.full_name, SUBSTRING_INDEX(u.email, '@', 1)) as display_name
      FROM users u
      LEFT JOIN customers c ON c.user_id = u.id
      LEFT JOIN barbers b ON b.user_id = u.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (role && typeof role === 'string' && role !== 'all') {
      query += ` AND u.role = ?`;
      params.push(role);
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      query += ` AND (u.email ILIKE ? OR c.full_name ILIKE ? OR b.full_name ILIKE ?)`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term);
    }

    query += ` ORDER BY u.created_at DESC`;

    const [rows] = await dbPool.query<RowDataPacket[]>(query, params);

    const data = rows.map((u, index) => {
      const name = u.display_name || u.email;
      const initials = name
        .split(' ')
        .map((p: string) => p[0])
        .join('')
        .slice(0, 2)
        .toUpperCase();

      return {
        id: index + 1,
        slug: `user-${u.id.slice(0, 8)}`,
        uuid: u.id,
        email: u.email,
        displayName: name,
        initials,
        role: u.role,
        isActive: Boolean(u.is_active),
        createdAt: u.created_at ? new Date(u.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-',
        updatedAt: u.updated_at ? new Date(u.updated_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-',
        isOwner: u.role === 'owner',
      };
    });

    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /api/accounts:
 *   post:
 *     tags:
 *       - Accounts
 *     summary: Create new system account (Owner/Admin)
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *             properties:
 *               email:
 *                 type: string
 *                 example: barber1@trim.id
 *               password:
 *                 type: string
 *                 example: password123
 *               role:
 *                 type: string
 *                 enum: [owner, admin, barber, customer]
 *                 example: barber
 *               displayName:
 *                 type: string
 *                 example: Ahmad Barber
 *               phone:
 *                 type: string
 *                 example: 08123456789
 *     responses:
 *       201:
 *         description: Account created successfully
 *       400:
 *         description: Email already registered or invalid input
 */
router.post('/', async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { email, password = 'password123', role = 'barber', displayName, phone } = req.body;
    const trimmedEmail = typeof email === 'string' ? email.trim() : '';
    if (!trimmedEmail) throw new AppError('Email wajib diisi', 400);

    const allowedRoles = ['owner', 'manager', 'admin', 'barber', 'customer'];
    if (!allowedRoles.includes(role)) {
      throw new AppError('Role akun tidak valid', 400);
    }

    const [existing] = await conn.query<RowDataPacket[]>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1',
      [trimmedEmail]
    );
    if (existing.length > 0) throw new AppError('Email sudah terdaftar', 400);

    const userId = crypto.randomUUID();
    const rawPassword = typeof password === 'string' && password.trim() !== '' ? password : 'password123';
    const hash = await bcrypt.hash(rawPassword, 10);
    const cleanDisplayName = (typeof displayName === 'string' && displayName.trim()) || trimmedEmail.split('@')[0];
    const cleanPhone = typeof phone === 'string' && phone.trim() !== ''
      ? phone.trim()
      : `0800${crypto.randomInt(10000000, 99999999)}`;

    await conn.beginTransaction();

    await conn.query(
      `INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`,
      [userId, trimmedEmail, hash, role]
    );

    if (role === 'barber') {
      const [dupPhone] = await conn.query<RowDataPacket[]>(
        'SELECT id FROM barbers WHERE phone_number = ? LIMIT 1',
        [cleanPhone]
      );
      if (dupPhone.length > 0) {
        throw new AppError('Nomor telepon sudah digunakan oleh kapster lain', 400);
      }
      const barberId = crypto.randomUUID();
      await conn.query(
        `INSERT INTO barbers (id, user_id, full_name, phone_number, specialty, is_active, average_rating)
         VALUES (?, ?, ?, ?, 'General Cut', TRUE, 5.0)`,
        [barberId, userId, cleanDisplayName, cleanPhone]
      );
    } else if (role === 'customer') {
      const [dupPhone] = await conn.query<RowDataPacket[]>(
        'SELECT id FROM customers WHERE phone_number = ? LIMIT 1',
        [cleanPhone]
      );
      if (dupPhone.length > 0) {
        throw new AppError('Nomor telepon sudah digunakan oleh pelanggan lain', 400);
      }
      const customerId = crypto.randomUUID();
      await conn.query(
        `INSERT INTO customers (id, user_id, full_name, phone_number)
         VALUES (?, ?, ?, ?)`,
        [customerId, userId, cleanDisplayName, cleanPhone]
      );
    }

    await conn.commit();
    return sendSuccess(res, { id: userId, email: trimmedEmail, role }, 'Akun berhasil dibuat', 201);
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

/**
 * @openapi
 * /api/accounts/{id}:
 *   get:
 *     tags:
 *       - Accounts
 *     summary: Get user account details by ID or UUID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Account details
 *       404:
 *         description: Account not found
 */
router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const cleanId = id.replace(/^user-/i, '');
    const [rows] = await dbPool.query<RowDataPacket[]>(
      `SELECT u.id, u.email, u.role, u.created_at, u.updated_at,
              COALESCE(c.full_name, b.full_name, SUBSTRING_INDEX(u.email, '@', 1)) as display_name,
              COALESCE(c.phone_number, b.phone_number, '') as phone
       FROM users u
       LEFT JOIN customers c ON c.user_id = u.id
       LEFT JOIN barbers b ON b.user_id = u.id
       WHERE u.id = ? OR u.id ILIKE ? OR LOWER(u.email) = LOWER(?)
       LIMIT 1`,
      [id, `${cleanId}%`, id]
    );

    if (rows.length === 0) throw new AppError('Akun tidak ditemukan', 404);

    const u = rows[0];
    const name = u.display_name || u.email;
    const initials = name
      .split(' ')
      .map((p: string) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    return sendSuccess(res, {
      uuid: u.id,
      email: u.email,
      displayName: name,
      initials,
      role: u.role,
      phone: u.phone,
      createdAt: u.created_at ? new Date(u.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-',
      updatedAt: u.updated_at ? new Date(u.updated_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-',
      isOwner: u.role === 'owner',
    });
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /api/accounts/{id}:
 *   put:
 *     tags:
 *       - Accounts
 *     summary: Update user account credentials or details
 *     security:
 *       - bearerAuth: []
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
 *               email:
 *                 type: string
 *               password:
 *                 type: string
 *               role:
 *                 type: string
 *                 enum: [owner, admin, barber, customer]
 *               displayName:
 *                 type: string
 *               phone:
 *                 type: string
 *     responses:
 *       200:
 *         description: Account updated successfully
 *       404:
 *         description: Account not found
 */
router.put('/:id', async (req: Request, res: Response, next: NextFunction) => {
  const conn = await dbPool.getConnection();
  try {
    const { id } = req.params;
    const { email, password, role, displayName, phone } = req.body;
    const cleanId = id.replace(/^user-/i, '');

    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT id, email, role FROM users WHERE id = ? OR id ILIKE ? LIMIT 1',
      [id, `${cleanId}%`]
    );
    if (rows.length === 0) throw new AppError('Akun tidak ditemukan', 404);
    const actualId = rows[0].id;
    const currentEmail = rows[0].email;

    const trimmedEmail = typeof email === 'string' && email.trim() !== '' ? email.trim() : null;
    if (trimmedEmail) {
      const [dupEmail] = await conn.query<RowDataPacket[]>(
        'SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id <> ? LIMIT 1',
        [trimmedEmail, actualId]
      );
      if (dupEmail.length > 0) throw new AppError('Email sudah digunakan oleh akun lain', 400);
    }

    const allowedRoles = ['owner', 'manager', 'admin', 'barber', 'customer'];
    if (role && !allowedRoles.includes(role)) {
      throw new AppError('Role akun tidak valid', 400);
    }

    await conn.beginTransaction();

    if (trimmedEmail) {
      await conn.query('UPDATE users SET email = ? WHERE id = ?', [trimmedEmail, actualId]);
    }
    if (role) {
      await conn.query('UPDATE users SET role = ? WHERE id = ?', [role, actualId]);
    }
    if (typeof password === 'string' && password.trim() !== '') {
      const hash = await bcrypt.hash(password, 10);
      await conn.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, actualId]);
    }

    const cleanName = typeof displayName === 'string' && displayName.trim() !== '' ? displayName.trim() : null;
    const cleanPhone = typeof phone === 'string' && phone.trim() !== '' ? phone.trim() : null;

    if (cleanName || cleanPhone) {
      await conn.query(
        'UPDATE barbers SET full_name = COALESCE(?, full_name), phone_number = COALESCE(?, phone_number) WHERE user_id = ?',
        [cleanName, cleanPhone, actualId]
      );
      await conn.query(
        'UPDATE customers SET full_name = COALESCE(?, full_name), phone_number = COALESCE(?, phone_number) WHERE user_id = ?',
        [cleanName, cleanPhone, actualId]
      );
    }

    // Ensure profile row exists if role switched to barber or customer
    const targetRole = role || rows[0].role;
    const fallbackName = cleanName || (trimmedEmail || currentEmail).split('@')[0];
    const fallbackPhone = cleanPhone || `0800${crypto.randomInt(10000000, 99999999)}`;

    if (targetRole === 'barber') {
      const [existingBarber] = await conn.query<RowDataPacket[]>('SELECT id FROM barbers WHERE user_id = ? LIMIT 1', [actualId]);
      if (existingBarber.length === 0) {
        await conn.query(
          `INSERT INTO barbers (id, user_id, full_name, phone_number, specialty, is_active, average_rating)
           VALUES (?, ?, ?, ?, 'General Cut', TRUE, 5.0)`,
          [crypto.randomUUID(), actualId, fallbackName, fallbackPhone]
        );
      }
    } else if (targetRole === 'customer') {
      const [existingCust] = await conn.query<RowDataPacket[]>('SELECT id FROM customers WHERE user_id = ? LIMIT 1', [actualId]);
      if (existingCust.length === 0) {
        await conn.query(
          `INSERT INTO customers (id, user_id, full_name, phone_number)
           VALUES (?, ?, ?, ?)`,
          [crypto.randomUUID(), actualId, fallbackName, fallbackPhone]
        );
      }
    }

    await conn.commit();
    return sendSuccess(res, { id: actualId }, 'Akun berhasil diperbarui');
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

/**
 * @openapi
 * /api/accounts/{id}:
 *   delete:
 *     tags:
 *       - Accounts
 *     summary: Delete user account
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Account deleted successfully
 *       404:
 *         description: Account not found
 */
router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const cleanId = id.replace(/^user-/i, '');
    const [rows] = await dbPool.query<RowDataPacket[]>(
      'SELECT id, email, role FROM users WHERE id = ? OR id ILIKE ? LIMIT 1',
      [id, `${cleanId}%`]
    );
    if (rows.length === 0) throw new AppError('Akun tidak ditemukan', 404);

    const actualId = rows[0].id;
    if (req.user?.id === actualId) {
      throw new AppError('Tidak dapat menghapus akun yang sedang aktif login', 400);
    }

    try {
      await dbPool.query<ResultSetHeader>('DELETE FROM users WHERE id = ?', [actualId]);
      return sendSuccess(res, { id: actualId }, 'Akun berhasil dihapus');
    } catch (_err) {
      await dbPool.query('UPDATE users SET is_active = FALSE WHERE id = ?', [actualId]);
      await dbPool.query('UPDATE barbers SET is_active = FALSE WHERE user_id = ?', [actualId]);
      return sendSuccess(
        res,
        { id: actualId, isActive: false },
        `Akun "${rows[0].email}" memiliki riwayat transaksi/booking, status dinonaktifkan`
      );
    }
  } catch (error) {
    next(error);
  }
});

export default router;

