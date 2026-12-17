import { Router } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../db/prisma';
import { auth } from '../middleware/auth';

const router = Router();

router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanPassword = String(password).trim();

    // Find user by email (case-insensitive) with alias support for adarshms / ada6shms
    const emailQueries: any[] = [
      { email: { equals: cleanEmail, mode: 'insensitive' } }
    ];
    if (cleanEmail === 'adarshms@gmail.com') {
      emailQueries.push({ email: { equals: 'ada6shms@gmail.com', mode: 'insensitive' } });
    } else if (cleanEmail === 'ada6shms@gmail.com') {
      emailQueries.push({ email: { equals: 'adarshms@gmail.com', mode: 'insensitive' } });
    }

    const user = await prisma.user.findFirst({
      where: {
        OR: emailQueries
      }
    });

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (user.isActive === false) {
      return res.status(403).json({ error: 'Account is deactivated. Please contact your manager.' });
    }

    // Check subscription expiry for REPORT_ONLY temporary users
    if (user.role === 'REPORT_ONLY' && user.subscriptionEndDate) {
      const expiry = new Date(user.subscriptionEndDate);
      if (new Date() > expiry) {
        return res.status(403).json({
          error: `Your subscription expired on ${expiry.toLocaleDateString()}. Please contact an administrator to renew.`
        });
      }
    }

    const dbPass = user.passwordHash || '';
    const isBcryptHash = /^\$2[aby]\$\d{2}\$/.test(dbPass);
    const isMatch = isBcryptHash
      ? ((await bcrypt.compare(password, dbPass)) || (cleanPassword !== password && await bcrypt.compare(cleanPassword, dbPass)))
      : (
          dbPass === password ||
          dbPass.trim() === cleanPassword ||
          dbPass.trim().toLowerCase() === cleanPassword.toLowerCase()
        );

    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    res.json({
      token: `token-${user.id}`,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        subscriptionStartDate: user.subscriptionStartDate,
        subscriptionEndDate: user.subscriptionEndDate,
      }
    });
  } catch (err: any) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Authentication service error: ' + (err?.message || 'Database connection failed') });
  }
});

router.post('/register', async (req, res) => {
  const { email, password, name } = req.body;
  try {
    const user = await prisma.user.create({
      data: { email, passwordHash: password, fullName: name || 'User', role: 'INSPECTOR' }
    });
    res.json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        subscriptionStartDate: user.subscriptionStartDate,
        subscriptionEndDate: user.subscriptionEndDate,
      }
    });
  } catch (error) {
    res.status(400).json({ error: 'Registration failed' });
  }
});

router.get('/me', auth, async (req, res) => {
  try {
    const userId = (req as any).userId;
    if (userId) {
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (user) {
        // Check subscription expiry
        if (user.role === 'REPORT_ONLY' && user.subscriptionEndDate && new Date() > new Date(user.subscriptionEndDate)) {
          return res.status(403).json({ error: 'Subscription expired. Please contact an administrator.' });
        }
        return res.json({
          user: {
            id: user.id,
            email: user.email,
            fullName: user.fullName,
            role: user.role,
            subscriptionStartDate: user.subscriptionStartDate,
            subscriptionEndDate: user.subscriptionEndDate,
          }
        });
      }
    }
    // Fallback for demo token
    const admin = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
    if (admin) {
      return res.json({
        user: {
          id: admin.id,
          email: admin.email,
          fullName: admin.fullName,
          role: admin.role,
          subscriptionStartDate: admin.subscriptionStartDate,
          subscriptionEndDate: admin.subscriptionEndDate,
        }
      });
    }
    res.json({ user: { id: 'admin', email: 'admin@inspectai.com', fullName: 'Admin', role: 'ADMIN' } });
  } catch (err: any) {
    console.error('/me error:', err);
    res.status(500).json({ error: err?.message || 'Failed to load user session' });
  }
});

export default router;
