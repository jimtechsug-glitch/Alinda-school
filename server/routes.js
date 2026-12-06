const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const axios = require('axios');
const { User, Subject, Material, Activity, Submission, Lesson, Feedback, ChatbotResponse, Combination, Tenant, ActivationKey } = require('./models');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'alinda_digital_learners_secret_key_2026';

// ==========================================
// MIDDLEWARES
// ==========================================
function verifyToken(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'Access Denied: No Token Provided' });

  try {
    const verified = jwt.verify(token, JWT_SECRET);
    req.user = verified;
    next();
  } catch (err) {
    res.status(403).json({ message: 'Invalid Token' });
  }
}

const requireRole = (roles) => (req, res, next) => {
  verifyToken(req, res, () => {
    if (roles.includes(req.user.role) || req.user.role === 'superadmin') {
      next();
    } else {
      res.status(403).json({ message: 'Unauthorized access: insufficient permissions' });
    }
  });
};

// ==========================================
// 1. AUTHENTICATION & PORTALS
// ==========================================

// Register User
router.post('/auth/register', async (req, res) => {
  try {
    const { name, phone, username, password, role, level, combination, principalSubjects, subsidiarySubjects, inviteCode } = req.body;
    if (!name || !phone || !username || !password || !role) {
      return res.status(400).json({ message: 'Please enter all fields' });
    }

    if (role === 'teacher' || role === 'admin' || role === 'superadmin') {
      return res.status(403).json({ message: 'Only students can self-register. Staff must be added by administrators.' });
    }

    if (role === 'student' && !inviteCode) {
      return res.status(400).json({ message: 'Invite code is required' });
    }

    const { Tenant } = require('./models');
    let tenantId = null;
    if (role === 'student') {
      const tenant = await Tenant.findOne({ inviteCode });
      if (!tenant) return res.status(400).json({ message: 'Invalid invite code' });
      tenantId = tenant.id;
    }

    const existing = await User.findOne({ username });
    if (existing) {
      return res.status(400).json({ message: 'Username already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const isApproved = false; // Students must be approved by school admin

    const user = await User.create({
      name,
      phone,
      username,
      password: hashedPassword,
      role,
      level,
      combination, // Save A-Level combination (e.g. PCM, BCM)
      isApproved,
      profile: '',
      principalSubjects: typeof principalSubjects === 'string' ? principalSubjects : JSON.stringify(principalSubjects),
      subsidiarySubjects: typeof subsidiarySubjects === 'string' ? subsidiarySubjects : JSON.stringify(subsidiarySubjects),
      tenantId
    });

    res.status(201).json({
      message: 'Registration pending school admin approval.',
      user: { id: user.id, username: user.username, role: user.role, isApproved: user.isApproved }
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error during registration', error: err.message });
  }
});

// Login User
router.post('/auth/login', async (req, res) => {
  try {
    const { loginKey, password } = req.body; // Can be username or phone number
    if (!loginKey || !password) {
      return res.status(400).json({ message: 'Please fill in all fields' });
    }

    let user = await User.findOne({ username: loginKey });
    if (!user) user = await User.findOne({ phone: loginKey });
    if (!user) return res.status(400).json({ message: 'Invalid credentials' });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) return res.status(400).json({ message: 'Invalid credentials' });

    if (!user.isApproved) {
      return res.status(403).json({ message: 'Your account is pending administrator approval.' });
    }
    if (user.isSuspended) {
      return res.status(403).json({ message: 'Your account has been suspended. Please contact the administrator.' });
    }

    const { Tenant } = require('./models');
    if (user.role !== 'superadmin' && user.tenantId) {
      const tenant = await Tenant.findById(user.tenantId);
      if (tenant) {
        if (tenant.status === 'suspended') {
          return res.status(403).json({ message: 'Your school platform has been suspended.' });
        }
        if (tenant.trialEndDate && new Date() > new Date(tenant.trialEndDate)) {
          if (tenant.status !== 'expired') {
            await Tenant.update(tenant.id, { status: 'expired' });
            tenant.status = 'expired';
          }
        }
        if (tenant.status === 'expired' && user.role !== 'admin') {
          return res.status(403).json({ message: 'Your school platform subscription has expired. Please contact your school administrator.' });
        }
      }
    }

    const token = jwt.sign({ 
      id: user.id, 
      username: user.username, 
      role: user.role, 
      name: user.name, 
      level: user.level,
      combination: user.combination,
      tenantId: user.tenantId 
    }, JWT_SECRET, { expiresIn: '1d' });

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        role: user.role,
        level: user.level,
        combination: user.combination,
        phone: user.phone,
        assignedTeacherId: user.assignedTeacherId,
        profile: user.profile,
        photoData: user.photoData,
        tenantId: user.tenantId
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Login server error', error: err.message });
  }
});

// Edit Profile (Teachers and Students)
router.put('/auth/profile', requireRole(['teacher', 'student']), async (req, res) => {
  try {
    const { name, phone, profile, photoData } = req.body;
    const updateObj = {};
    if (name !== undefined) updateObj.name = name;
    if (phone !== undefined) updateObj.phone = phone;
    if (profile !== undefined) updateObj.profile = profile;
    if (photoData !== undefined) updateObj.photoData = photoData;

    const updated = await User.update(req.user.id, updateObj);
    res.json({ message: 'Profile updated successfully', user: updated });
  } catch (err) {
    res.status(500).json({ message: 'Profile update failed', error: err.message });
  }
});

// Change Password (All Authenticated Users)
router.put('/auth/change-password', verifyToken, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: 'Current password and new password are required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ message: 'New password must be at least 6 characters long' });
    }
    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      return res.status(400).json({ message: 'New password and confirmation do not match' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User account not found' });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Incorrect current password' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await User.update(user.id, { password: hashedPassword });

    res.json({ message: 'Password changed successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Password change failed', error: err.message });
  }
});

// ==========================================
// SUPER-ADMIN MANAGEMENT
// ==========================================

// Get all tenants (Superadmin)
router.get('/superadmin/tenants', requireRole(['superadmin']), async (req, res) => {
  try {
    const tenants = await Tenant.findAll({});
    res.json(tenants);
  } catch (err) {
    res.status(500).json({ message: 'Failed to retrieve tenants', error: err.message });
  }
});

// Create a new Tenant/School (Superadmin)
router.post('/superadmin/tenants', requireRole(['superadmin']), async (req, res) => {
  try {
    const { name, trialDays = 14 } = req.body;
    if (!name) return res.status(400).json({ message: 'School name is required' });

    // Generate unique invite code
    const inviteCode = name.substring(0, 3).toUpperCase() + Math.floor(1000 + Math.random() * 9000);
    const startDate = new Date();
    const endDate = new Date();
    endDate.setDate(startDate.getDate() + trialDays);

    const tenant = await Tenant.create({
      name,
      inviteCode,
      trialStartDate: startDate,
      trialEndDate: endDate,
      status: 'active',
      revenueGenerated: 0
    });

    // Auto-seed subjects from default school
    try {
      const defaultTenant = await Tenant.findOne({ inviteCode: 'DEFAULT' }).catch(() => null);
      const defaultTenantId = defaultTenant ? String(defaultTenant.id) : null;
      
      let defaultSubjects = [];
      if (defaultTenantId) {
        defaultSubjects = await Subject.findAll({ tenantId: defaultTenantId }).catch(() => []);
      }
      if (!defaultSubjects || defaultSubjects.length === 0) {
        defaultSubjects = await Subject.findAll({ tenantId: null }).catch(() => []);
      }

      if (defaultSubjects && defaultSubjects.length > 0) {
        for (const sub of defaultSubjects) {
          await Subject.create({
            name: sub.name,
            level: sub.level,
            className: sub.className,
            description: sub.description,
            category: sub.category || 'Both',
            code: sub.code,
            classification: sub.classification,
            tenantId: String(tenant.id)
          }).catch(() => null);
        }
      }
    } catch (seedErr) {
      console.error('Error auto-seeding subjects:', seedErr.message);
    }

    res.status(201).json({ message: 'School Platform created and subjects auto-seeded', tenant });
  } catch (err) {
    res.status(500).json({ message: 'Failed to create tenant', error: err.message });
  }
});

// Update Tenant (Superadmin)
router.put('/superadmin/tenants/:id', requireRole(['superadmin']), async (req, res) => {
  try {
    const { name, status, trialDays } = req.body;
    const tenant = await Tenant.findById(req.params.id);
    if (!tenant) return res.status(404).json({ message: 'School Platform not found' });

    const updateData = {};
    if (name) updateData.name = name;
    if (status) updateData.status = status;
    if (trialDays) {
      const currentEnd = new Date(tenant.trialEndDate || Date.now());
      currentEnd.setDate(currentEnd.getDate() + Number(trialDays));
      updateData.trialEndDate = currentEnd;
    }
    const updated = await Tenant.update(req.params.id, updateData);
    res.json({ message: 'School Platform updated successfully', tenant: updated });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update tenant', error: err.message });
  }
});

// Suspend/Unsuspend Tenant (Superadmin)
router.put('/superadmin/tenants/:id/suspend', requireRole(['superadmin']), async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.params.id);
    if (!tenant) return res.status(404).json({ message: 'School Platform not found' });

    const newStatus = tenant.status === 'suspended' ? 'active' : 'suspended';
    const updated = await Tenant.update(req.params.id, { status: newStatus });
    res.json({ message: `School Platform state changed to ${newStatus}`, tenant: updated });
  } catch (err) {
    res.status(500).json({ message: 'Failed to toggle tenant suspension', error: err.message });
  }
});

// Delete Tenant (Superadmin)
router.delete('/superadmin/tenants/:id', requireRole(['superadmin']), async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.params.id);
    if (!tenant) return res.status(404).json({ message: 'School Platform not found' });

    await Tenant.delete(req.params.id);
    res.json({ message: 'School Platform deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete tenant', error: err.message });
  }
});

// Create School Admin for a Tenant (Superadmin)
router.post('/superadmin/tenants/:id/admin', requireRole(['superadmin']), async (req, res) => {
  try {
    const { name, phone, username, password } = req.body;
    const tenantId = req.params.id;
    const tenant = await Tenant.findById(tenantId);
    if (!tenant) return res.status(404).json({ message: 'School Platform not found' });

    const existing = await User.findOne({ username });
    if (existing) return res.status(400).json({ message: 'Username already exists' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const adminUser = await User.create({
      name,
      phone,
      username,
      password: hashedPassword,
      role: 'admin',
      isApproved: true,
      tenantId,
      profile: 'School Administrator'
    });

    res.status(201).json({ message: 'School Admin created successfully', user: adminUser });
  } catch (err) {
    res.status(500).json({ message: 'Failed to create school admin', error: err.message });
  }
});

// Generate Activation Key (Superadmin)
router.post('/superadmin/activation-keys', requireRole(['superadmin']), async (req, res) => {
  try {
    const { durationDays = 90, price = 500000, count = 1 } = req.body;
    const keys = [];
    for (let i = 0; i < count; i++) {
      const keyString = 'ALINDA-' + Math.random().toString(36).substring(2, 10).toUpperCase();
      const key = await ActivationKey.create({
        key: keyString,
        durationDays,
        price,
        isUsed: false
      });
      keys.push(key);
    }
    res.status(201).json({ message: `${count} activation keys generated`, keys });
  } catch (err) {
    res.status(500).json({ message: 'Failed to generate keys', error: err.message });
  }
});

// Get Activation Keys (Superadmin)
router.get('/superadmin/activation-keys', requireRole(['superadmin']), async (req, res) => {
  try {
    const keys = await ActivationKey.findAll({});
    res.json(keys);
  } catch (err) {
    res.status(500).json({ message: 'Failed to retrieve keys', error: err.message });
  }
});

// Apply Activation Key (School Admin)
router.post('/admin/apply-key', requireRole(['admin']), async (req, res) => {
  try {
    const { key } = req.body;
    if (!key) return res.status(400).json({ message: 'Activation key is required' });
    
    const activationKey = await ActivationKey.findOne({ key, isUsed: false });
    if (!activationKey) return res.status(400).json({ message: 'Invalid or already used activation key' });
    
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) return res.status(404).json({ message: 'Tenant not found' });
    
    let newEndDate = new Date();
    if (tenant.trialEndDate && new Date(tenant.trialEndDate) > new Date()) {
       newEndDate = new Date(tenant.trialEndDate);
    }
    newEndDate.setDate(newEndDate.getDate() + activationKey.durationDays);
    
    await Tenant.update(tenant.id, { 
      trialEndDate: newEndDate, 
      status: 'active',
      revenueGenerated: tenant.revenueGenerated + activationKey.price
    });
    
    await ActivationKey.update(activationKey.id, {
       isUsed: true,
       tenantId: tenant.id
    });
    
    res.json({ message: 'Activation key applied successfully! School subscription extended.', newEndDate });
  } catch (err) {
    res.status(500).json({ message: 'Failed to apply key', error: err.message });
  }
});

// Create Teacher (School Admin)
router.post('/admin/teachers', requireRole(['admin']), async (req, res) => {
  try {
    const { name, phone, username, password, profile } = req.body;
    const existing = await User.findOne({ username });
    if (existing) return res.status(400).json({ message: 'Username already exists' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const teacher = await User.create({
      name,
      phone,
      username,
      password: hashedPassword,
      role: 'teacher',
      isApproved: true,
      tenantId: req.user.tenantId,
      profile: profile || 'Facilitator'
    });
    res.status(201).json({ message: 'Teacher created successfully', teacher });
  } catch (err) {
    res.status(500).json({ message: 'Failed to create teacher', error: err.message });
  }
});

// ==========================================
// ADMIN USER MANAGEMENT
// ==========================================

// Get All Users (Admin & SuperAdmin)
router.get('/admin/users', requireRole(['admin']), async (req, res) => {
  try {
    let query = {};
    if (req.user.role !== 'superadmin') {
      query.tenantId = req.user.tenantId;
    }
    const users = await User.findAll(query);
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: 'Failed to retrieve users', error: err.message });
  }
});

// Approve Student (Admin)
router.put('/admin/approve-student/:id', requireRole(['admin']), async (req, res) => {
  try {
    const student = await User.findById(req.params.id);
    if (!student) return res.status(404).json({ message: 'Student not found' });

    const updated = await User.update(req.params.id, { isApproved: true });
    res.json({ message: 'Student registration approved successfully', user: updated });
  } catch (err) {
    res.status(500).json({ message: 'Approval failed', error: err.message });
  }
});

// Assign Student to Teacher (Admin)
router.put('/admin/assign-teacher', requireRole(['admin']), async (req, res) => {
  try {
    const { studentId, teacherId } = req.body;
    if (!studentId || !teacherId) return res.status(400).json({ message: 'Student ID and Teacher ID are required' });

    const updated = await User.update(studentId, { assignedTeacherId: teacherId });
    res.json({ message: 'Student successfully assigned to teacher', student: updated });
  } catch (err) {
    res.status(500).json({ message: 'Assignment failed', error: err.message });
  }
});

// Edit User (Admin) — update name, phone, profile, level, combination, principalSubjects, subsidiarySubjects, or reset password
router.put('/admin/users/:id', requireRole(['admin']), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const { name, phone, profile, level, combination, principalSubjects, subsidiarySubjects, password } = req.body;
    const updateObj = {
      name: name || user.name,
      phone: phone || user.phone,
      profile: profile !== undefined ? profile : user.profile,
      level: level !== undefined ? level : user.level,
      combination: combination !== undefined ? combination : user.combination,
      principalSubjects: principalSubjects !== undefined ? (typeof principalSubjects === 'string' ? principalSubjects : JSON.stringify(principalSubjects)) : user.principalSubjects,
      subsidiarySubjects: subsidiarySubjects !== undefined ? (typeof subsidiarySubjects === 'string' ? subsidiarySubjects : JSON.stringify(subsidiarySubjects)) : user.subsidiarySubjects,
    };

    if (password && password.trim().length >= 6) {
      updateObj.password = await bcrypt.hash(password.trim(), 10);
    }

    const updated = await User.update(req.params.id, updateObj);
    res.json({ message: 'User updated successfully', user: updated });
  } catch (err) {
    res.status(500).json({ message: 'User update failed', error: err.message });
  }
});

// Delete User (Admin)
router.delete('/admin/users/:id', requireRole(['admin']), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.role === 'admin') return res.status(403).json({ message: 'Cannot delete an admin account' });

    await User.delete(req.params.id);
    res.json({ message: `${user.role === 'teacher' ? 'Teacher' : 'Student'} account deleted successfully` });
  } catch (err) {
    res.status(500).json({ message: 'User deletion failed', error: err.message });
  }
});

// Suspend / Unsuspend User (Admin)
router.put('/admin/users/:id/suspend', requireRole(['admin']), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.role === 'admin') return res.status(403).json({ message: 'Cannot suspend an admin account' });

    const newStatus = !user.isSuspended;
    const updated = await User.update(req.params.id, { isSuspended: newStatus });
    res.json({ 
      message: newStatus ? 'User account suspended successfully' : 'User account unsuspended successfully', 
      user: updated 
    });
  } catch (err) {
    res.status(500).json({ message: 'Suspend toggle failed', error: err.message });
  }
});

// Retrieve all teachers (for Guest and Admin/Student view)
router.get('/teachers', async (req, res) => {
  try {
    let query = { role: 'teacher' };
    const authHeader = req.headers.authorization;
    let isAdmin = false;
    let userTenantId = null;

    if (authHeader) {
      try {
        const tok = authHeader.split(' ')[1];
        const dec = jwt.verify(tok, JWT_SECRET);
        isAdmin = dec.role === 'admin';
        userTenantId = dec.tenantId;
      } catch (_) {}
    }

    if (userTenantId) {
      query.tenantId = userTenantId;
    }

    const teachers = await User.findAll(query);
    
    if (isAdmin) {
      res.json(teachers);
    } else {
      const cleanTeachers = teachers.map(t => ({
        id: t.id,
        name: t.name,
        phone: t.phone,
        profile: t.profile,
        photoData: t.photoData
      }));
      res.json(cleanTeachers);
    }
  } catch (err) {
    res.status(500).json({ message: 'Error retrieving teachers', error: err.message });
  }
});


// ==========================================
// 2. CURRICULUM, SUBJECTS & MATERIALS
// ==========================================

// Add Subject (Admin)
router.post('/subjects', requireRole(['admin']), async (req, res) => {
  try {
    const { name, level, className, description, category, code, classification } = req.body;
    if (!name || !level) {
      return res.status(400).json({ message: 'Subject name and level are required' });
    }

    const subject = await Subject.create({
      name,
      level,
      className: className || level,
      description,
      category: category || 'Both',
      code: code || null,
      classification: classification || null,
      tenantId: req.user.tenantId
    });
    res.status(201).json({ message: 'Subject created successfully', subject });
  } catch (err) {
    res.status(500).json({ message: 'Subject creation failed', error: err.message });
  }
});

// Edit Subject (Admin)
router.put('/subjects/:id', requireRole(['admin']), async (req, res) => {
  try {
    const { name, level, className, description, category, code, classification } = req.body;
    if (!name || !level) {
      return res.status(400).json({ message: 'Subject name and level are required' });
    }

    const updated = await Subject.update(req.params.id, {
      name,
      level,
      className: className || level,
      description,
      category: category || 'Both',
      code: code || null,
      classification: classification || null
    });
    res.json({ message: 'Subject updated successfully', subject: updated });
  } catch (err) {
    res.status(500).json({ message: 'Subject update failed', error: err.message });
  }
});

// List Subjects
router.get('/subjects', async (req, res) => {
  try {
    let query = {};
    const authHeader = req.headers.authorization;
    if (authHeader) {
      try {
        const tok = authHeader.split(' ')[1];
        const dec = jwt.verify(tok, JWT_SECRET);
        if (dec.role !== 'superadmin' && dec.tenantId) {
          query.tenantId = dec.tenantId;
        }
      } catch (_) {}
    }
    const subjects = await Subject.findAll(query);
    res.json(subjects);
  } catch (err) {
    res.status(500).json({ message: 'Error loading subjects', error: err.message });
  }
});

// Delete Subject (Admin)
router.delete('/subjects/:id', requireRole(['admin']), async (req, res) => {
  try {
    await Subject.delete(req.params.id);
    res.json({ message: 'Subject deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete subject', error: err.message });
  }
});

// Bulk Delete Subjects (Admin)
router.post('/subjects/bulk-delete', requireRole(['admin']), async (req, res) => {
  try {
    const { ids } = req.body; // Array of IDs to delete, or string 'all'
    if (!ids) {
      return res.status(400).json({ message: 'Subject IDs or action is required' });
    }

    if (ids === 'all') {
      const allSubjects = await Subject.findAll({});
      for (const s of allSubjects) {
        await Subject.delete(s.id);
      }
      return res.json({ message: 'All subjects deleted successfully' });
    }

    if (Array.isArray(ids)) {
      for (const id of ids) {
        await Subject.delete(id);
      }
      return res.json({ message: `${ids.length} subjects deleted successfully` });
    }

    res.status(400).json({ message: 'Invalid bulk delete payload' });
  } catch (err) {
    res.status(500).json({ message: 'Bulk deletion failed', error: err.message });
  }
});

// A' Level Combinations CRUD
// Add Combination (Admin)
router.post('/combinations', requireRole(['admin']), async (req, res) => {
  try {
    const { code, name, subjectIds } = req.body;
    if (!code || !name || !subjectIds) {
      return res.status(400).json({ message: 'Code, name, and subjectIds are required' });
    }

    const comb = await Combination.create({
      code,
      name,
      subjectIds: typeof subjectIds === 'string' ? subjectIds : JSON.stringify(subjectIds),
      tenantId: req.user.tenantId
    });
    res.status(201).json({ message: 'Combination created successfully', combination: comb });
  } catch (err) {
    res.status(500).json({ message: 'Combination creation failed', error: err.message });
  }
});

// Edit Combination (Admin)
router.put('/combinations/:id', requireRole(['admin']), async (req, res) => {
  try {
    const { code, name, subjectIds } = req.body;
    if (!code || !name || !subjectIds) {
      return res.status(400).json({ message: 'Code, name, and subjectIds are required' });
    }

    const updated = await Combination.update(req.params.id, {
      code,
      name,
      subjectIds: typeof subjectIds === 'string' ? subjectIds : JSON.stringify(subjectIds)
    });
    res.json({ message: 'Combination updated successfully', combination: updated });
  } catch (err) {
    res.status(500).json({ message: 'Combination update failed', error: err.message });
  }
});

// List Combinations (Public/Auth)
router.get('/combinations', async (req, res) => {
  try {
    let query = {};
    const authHeader = req.headers.authorization;
    if (authHeader) {
      try {
        const token = authHeader.split(' ')[1];
        const dec = jwt.verify(token, JWT_SECRET);
        if (dec.role !== 'superadmin') {
          query.tenantId = dec.tenantId;
        }
      } catch (_) {}
    }
    const combinations = await Combination.findAll(query);
    res.json(combinations);
  } catch (err) {
    res.status(500).json({ message: 'Error loading combinations', error: err.message });
  }
});

// Delete Combination (Admin)
router.delete('/combinations/:id', requireRole(['admin']), async (req, res) => {
  try {
    await Combination.delete(req.params.id);
    res.json({ message: 'Combination deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete combination', error: err.message });
  }
});

// Upload Notes & Materials (Admin and Teachers)
router.post('/materials', requireRole(['admin', 'teacher']), async (req, res) => {
  try {
    const { title, type, contentUrl, subjectId, classLevel, combination, fileName, fileType, fileData } = req.body;
    if (!title || !type || !subjectId) {
      return res.status(400).json({ message: 'Title, type, and subject are required' });
    }

    const material = await Material.create({
      title,
      type,
      contentUrl, // Can be text content or link
      subjectId,
      teacherId: req.user.id,
      classLevel: classLevel || null,
      combination: combination || null,
      fileName: fileName || null,
      fileType: fileType || null,
      fileData: fileData || null, // Holds base64 encoded document content
      tenantId: req.user.tenantId
    });
    res.status(201).json({ message: 'Material uploaded successfully', material });
  } catch (err) {
    res.status(500).json({ message: 'Upload failed', error: err.message });
  }
});

// Get Materials (with Uganda Class/Level and A-Level Combination filtering)
router.get('/materials', async (req, res) => {
  try {
    let query = {};
    let usersQuery = {};
    const authHeader = req.headers.authorization;
    let decoded = null;
    
    if (authHeader) {
      try {
        const token = authHeader.split(' ')[1];
        decoded = jwt.verify(token, JWT_SECRET);
        if (decoded && decoded.role !== 'superadmin' && decoded.tenantId) {
          query.tenantId = decoded.tenantId;
          usersQuery.tenantId = decoded.tenantId;
        }
      } catch (err) {}
    }

    const materials = await Material.findAll(query);
    const users = await User.findAll(usersQuery);

    const materialsWithCreator = materials.map(m => {
      const creator = users.find(u => String(u.id || u._id) === String(m.teacherId));
      const matId = m.id || m._id ? (m.id || m._id).toString() : undefined;
      return {
        ...m,
        id: matId,
        creatorName: creator ? creator.name : 'System/Admin',
        creatorRole: creator ? creator.role : 'admin'
      };
    });
    
    // Check if token exists in header to filter for student roles
    if (decoded) {
      try {
        if (decoded.role === 'student') {
          // Always read level/combination from live DB (not JWT) so admin class-updates take effect immediately
          const liveStudent = users.find(u => u.id == decoded.id);
          const studentLevel = (liveStudent ? liveStudent.level : decoded.level) || '';
          const rawCombo = liveStudent ? liveStudent.combination : decoded.combination;
          const studentCombo = rawCombo ? rawCombo.toUpperCase().trim() : '';

          const filtered = materialsWithCreator.filter(m => {
            // 0. Block filter: hide blocked materials from students
            if (m.isBlocked) return false;

            // If no classLevel is set, it is public to all students.
            if (!m.classLevel) return true;

            const noteLevel = m.classLevel;

            // 1. P1-P3 students: view all notes uploaded at primary level for P1 to P3
            if (['P1', 'P2', 'P3'].includes(studentLevel)) {
              return ['P1', 'P2', 'P3'].includes(noteLevel);
            }

            // 2. P4-P7 students: view all notes uploaded at primary level for P1 to P7
            if (['P4', 'P5', 'P6', 'P7'].includes(studentLevel)) {
              return ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].includes(noteLevel);
            }

            // 3. S1-S4 students: view all notes uploaded at O' level (S1-S4)
            if (['S1', 'S2', 'S3', 'S4'].includes(studentLevel)) {
              return ['S1', 'S2', 'S3', 'S4'].includes(noteLevel);
            }

            // 4. S5-S6 students: view all notes uploaded at A'level matching their combination
            if (['S5', 'S6'].includes(studentLevel)) {
              if (!['S5', 'S6'].includes(noteLevel)) return false;
              if (m.combination) {
                const noteCombo = m.combination.toUpperCase().trim();
                if (noteCombo && studentCombo !== noteCombo) {
                  return false;
                }
              }
              return true;
            }
            
            // Fallback for any other class level notes
            return noteLevel === studentLevel;
          });
          return res.json(filtered);
        }
      } catch (tokenErr) {
        // Fallback for expired token: only general resources (not blocked)
        const publicMaterials = materialsWithCreator.filter(m => !m.classLevel && !m.isBlocked);
        return res.json(publicMaterials);
      }
    }
    
    // Default (Admins, Teachers see all; Guests see general public materials where classLevel is not set)
    if (!authHeader) {
      const publicMaterials = materialsWithCreator.filter(m => !m.classLevel && !m.isBlocked);
      return res.json(publicMaterials);
    }
    
    res.json(materialsWithCreator);
  } catch (err) {
    res.status(500).json({ message: 'Error loading materials', error: err.message });
  }
});

// Edit Material (Admin)
router.put('/materials/:id', requireRole(['admin']), async (req, res) => {
  try {
    const { title, type, classLevel, combination, contentUrl } = req.body;
    const mat = await Material.findById(req.params.id);
    if (!mat) return res.status(404).json({ message: 'Material not found' });

    const updated = await Material.update(req.params.id, {
      title: title || mat.title,
      type: type || mat.type,
      classLevel: classLevel !== undefined ? classLevel : mat.classLevel,
      combination: combination !== undefined ? combination : mat.combination,
      contentUrl: contentUrl !== undefined ? contentUrl : mat.contentUrl,
    });
    res.json({ message: 'Material updated successfully', material: updated });
  } catch (err) {
    res.status(500).json({ message: 'Material update failed', error: err.message });
  }
});

// Block / Unblock Material (Admin)
router.put('/materials/:id/block', requireRole(['admin']), async (req, res) => {
  try {
    const mat = await Material.findById(req.params.id);
    if (!mat) return res.status(404).json({ message: 'Material not found' });

    const newBlocked = !mat.isBlocked;
    const updated = await Material.update(req.params.id, { isBlocked: newBlocked });
    res.json({ 
      message: newBlocked ? 'Material blocked — students cannot see it' : 'Material unblocked — students can see it', 
      material: updated 
    });
  } catch (err) {
    res.status(500).json({ message: 'Block toggle failed', error: err.message });
  }
});

// Delete Material (Admin & Teacher who created it)
router.delete('/materials/:id', requireRole(['admin', 'teacher']), async (req, res) => {
  try {
    const mat = await Material.findById(req.params.id);
    if (!mat) {
      return res.status(404).json({ message: 'Material not found' });
    }
    
    // Teachers can only delete their own materials
    if (req.user.role === 'teacher' && String(mat.teacherId) !== String(req.user.id)) {
      return res.status(403).json({ message: 'You are not authorized to modify this material.' });
    }

    await Material.delete(req.params.id);
    res.json({ message: 'Material deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete material', error: err.message });
  }
});


// ==========================================
// 3. ACTIVITIES & ASSESSMENTS
// ==========================================

// Create Activity (Admin & Teachers)
router.post('/activities', requireRole(['admin', 'teacher']), async (req, res) => {
  try {
    const { title, instructions, levelType, maxScore, subjectId, classLevel, combination, fileName, fileType, fileData } = req.body;
    if (!title || !instructions || !levelType || !subjectId) {
      return res.status(400).json({ message: 'Title, instructions, level type, and subject are required' });
    }

    const activity = await Activity.create({
      title,
      instructions,
      levelType, // Primary, O-Level, A-Level
      maxScore: Number(maxScore) || (levelType === 'O-Level' ? 3 : 100),
      subjectId,
      teacherId: req.user.id,
      classLevel: classLevel || null,
      combination: combination || null,
      fileName: fileName || null,
      fileType: fileType || null,
      fileData: fileData || null,
    });
    res.status(201).json({ message: 'Activity created successfully', activity });
  } catch (err) {
    res.status(500).json({ message: 'Failed to create activity', error: err.message });
  }
});

// List activities (with level & combination filtering for students)
router.get('/activities', async (req, res) => {
  try {
    const activities = await Activity.findAll({});
    const users = await User.findAll({});

    const authHeader = req.headers.authorization;
    if (authHeader) {
      try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);

        if (decoded.role === 'student') {
          // Always read level/combination from live DB so admin class-updates take effect immediately
          const liveStudent = users.find(u => u.id == decoded.id);
          const studentLevel = (liveStudent ? liveStudent.level : decoded.level) || '';
          const rawCombo = liveStudent ? liveStudent.combination : decoded.combination;
          const studentCombo = rawCombo ? rawCombo.toUpperCase().trim() : '';

          const filtered = activities.filter(a => {
            // 0. Block filter
            if (a.isBlocked) return false;

            // If no classLevel set, public to all students
            if (!a.classLevel) return true;

            // Exact class match — activities are class-specific
            if (a.classLevel !== studentLevel) return false;

            // A-Level combination filter for S5/S6
            if (['S5', 'S6'].includes(studentLevel) && a.combination) {
              const actCombo = a.combination.toUpperCase().trim();
              if (actCombo && studentCombo !== actCombo) return false;
            }

            return true;
          });
          return res.json(filtered);
        }
      } catch (tokenErr) {
        // Expired/invalid token — return only unfiltered public activities (not blocked)
        return res.json(activities.filter(a => !a.classLevel && !a.isBlocked));
      }
    }

    res.json(activities);
  } catch (err) {
    res.status(500).json({ message: 'Failed to retrieve activities' });
  }
});

// Edit Activity (Admin)
router.put('/activities/:id', requireRole(['admin']), async (req, res) => {
  try {
    const { title, instructions, levelType, classLevel, combination, maxScore } = req.body;
    const act = await Activity.findById(req.params.id);
    if (!act) return res.status(404).json({ message: 'Activity not found' });

    const updated = await Activity.update(req.params.id, {
      title: title || act.title,
      instructions: instructions || act.instructions,
      levelType: levelType || act.levelType,
      classLevel: classLevel !== undefined ? classLevel : act.classLevel,
      combination: combination !== undefined ? combination : act.combination,
      maxScore: maxScore !== undefined ? Number(maxScore) : act.maxScore,
    });
    res.json({ message: 'Activity updated successfully', activity: updated });
  } catch (err) {
    res.status(500).json({ message: 'Activity update failed', error: err.message });
  }
});

// Block / Unblock Activity (Admin)
router.put('/activities/:id/block', requireRole(['admin']), async (req, res) => {
  try {
    const act = await Activity.findById(req.params.id);
    if (!act) return res.status(404).json({ message: 'Activity not found' });

    const newBlocked = !act.isBlocked;
    const updated = await Activity.update(req.params.id, { isBlocked: newBlocked });
    res.json({ 
      message: newBlocked ? 'Activity blocked — students cannot see it' : 'Activity unblocked — students can see it', 
      activity: updated 
    });
  } catch (err) {
    res.status(500).json({ message: 'Block toggle failed', error: err.message });
  }
});

// Delete Activity
router.delete('/activities/:id', requireRole(['admin', 'teacher']), async (req, res) => {
  try {
    await Activity.delete(req.params.id);
    res.json({ message: 'Activity deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete activity' });
  }
});

// Submit Activity Attempt (Students)
router.post('/submissions', requireRole(['student']), async (req, res) => {
  try {
    const { activityId, studentAnswer, fileName, fileType, fileData } = req.body;
    if (!activityId) {
      return res.status(400).json({ message: 'Activity ID is required' });
    }
    if (!studentAnswer && !fileData) {
      return res.status(400).json({ message: 'Please write an answer or upload a PDF document.' });
    }

    // Check if student already submitted this
    const submissions = await Submission.findAll({ activityId, studentId: req.user.id });
    if (submissions.length > 0) {
      return res.status(400).json({ message: 'You have already submitted an attempt for this activity.' });
    }

    const sub = await Submission.create({
      activityId,
      studentId: req.user.id,
      studentAnswer: studentAnswer || '',
      fileName: fileName || null,
      fileType: fileType || null,
      fileData: fileData || null,
      isMarked: false
    });
    res.status(201).json({ message: 'Activity submitted successfully to your teacher for marking.', submission: sub });
  } catch (err) {
    res.status(500).json({ message: 'Submission failed', error: err.message });
  }
});

// Get Submissions (Teachers & Students)
router.get('/submissions', verifyToken, async (req, res) => {
  try {
    let subs = [];
    if (req.user.role === 'student') {
      subs = await Submission.findAll({ studentId: req.user.id });
    } else {
      // Teachers & Admin can see all
      subs = await Submission.findAll({});
    }
    res.json(subs);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load submissions', error: err.message });
  }
});

// Mark Submission (Teachers)
router.put('/submissions/:id/mark', requireRole(['teacher']), async (req, res) => {
  try {
    const { score, feedback } = req.body;
    if (score === undefined || score === null) {
      return res.status(400).json({ message: 'Please enter a mark' });
    }

    const sub = await Submission.findById(req.params.id);
    if (!sub) return res.status(404).json({ message: 'Submission not found' });

    // Validate score ranges
    const act = await Activity.findById(sub.activityId);
    if (act && act.levelType === 'O-Level') {
      const s = Number(score);
      if (![1, 2, 3].includes(s)) {
        return res.status(400).json({ message: 'O-Level NLSC assessment score must be 1 (Basic), 2 (Achieving), or 3 (Advanced).' });
      }
    }

    const updated = await Submission.update(req.params.id, {
      score: Number(score),
      feedback,
      isMarked: true,
      markedAt: new Date()
    });

    res.json({ message: 'Submission marked and score submitted successfully', submission: updated });
  } catch (err) {
    res.status(500).json({ message: 'Failed to mark submission', error: err.message });
  }
});


// ==========================================
// 4. SCHEDULES & LIVE LESSONS
// ==========================================

// Create Live Lesson Link (Admin & Teachers)
router.post('/lessons', requireRole(['admin', 'teacher']), async (req, res) => {
  try {
    const { title, scheduleTime, meetUrl, subjectId, level } = req.body;
    if (!title || !scheduleTime || !meetUrl || !subjectId || !level) {
      return res.status(400).json({ message: 'All live lesson scheduling fields are required' });
    }

    const lesson = await Lesson.create({
      title,
      scheduleTime,
      meetUrl,
      subjectId,
      level,
      teacherId: req.user.id
    });
    res.status(201).json({ message: 'Live lesson scheduled successfully', lesson });
  } catch (err) {
    res.status(500).json({ message: 'Scheduling failed', error: err.message });
  }
});

// View upcoming lessons
router.get('/lessons', async (req, res) => {
  try {
    const lessons = await Lesson.findAll({});
    const users = await User.findAll({});
    const lessonsWithTeacher = lessons.map(l => {
      const creator = users.find(u => u.id == l.teacherId);
      return {
        ...l,
        creatorName: creator ? creator.name : 'Unknown',
        creatorRole: creator ? creator.role : ''
      };
    });
    res.json(lessonsWithTeacher);
  } catch (err) {
    res.status(500).json({ message: 'Error retrieving lessons' });
  }
});

// Delete scheduled lesson
router.delete('/lessons/:id', requireRole(['admin', 'teacher']), async (req, res) => {
  try {
    await Lesson.delete(req.params.id);
    res.json({ message: 'Lesson schedule deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Error deleting lesson' });
  }
});


// ==========================================
// 5. GUEST FEEDBACKS & WHATSAPP CHATBOT
// ==========================================

// Post Guest Feedback
router.post('/guest/feedback', async (req, res) => {
  try {
    const { name, email, message } = req.body;
    if (!name || !email || !message) {
      return res.status(400).json({ message: 'Please enter all feedback fields' });
    }

    const feed = await Feedback.create({ name, email, message });
    res.status(201).json({ message: 'Thank you for your feedback! The Administrator has been notified.', feedback: feed });
  } catch (err) {
    res.status(500).json({ message: 'Failed to record feedback' });
  }
});

// View Guest Feedbacks (SuperAdmin)
router.get('/superadmin/feedbacks', requireRole(['superadmin']), async (req, res) => {
  try {
    const list = await Feedback.findAll({});
    res.json(list);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load feedbacks' });
  }
});

// Create/Update Chatbot Responses (SuperAdmin)
router.post('/superadmin/chatbot', requireRole(['superadmin']), async (req, res) => {
  try {
    const { keyword, response } = req.body;
    if (!keyword || !response) return res.status(400).json({ message: 'Keyword and Response are required' });

    const existing = await ChatbotResponse.findOne({ keyword: keyword.toLowerCase() });
    let record;
    if (existing) {
      record = await ChatbotResponse.update(existing.id, { response });
    } else {
      record = await ChatbotResponse.create({ keyword: keyword.toLowerCase(), response });
    }
    res.json({ message: 'Chatbot rule saved successfully', chatbot: record });
  } catch (err) {
    res.status(500).json({ message: 'Failed to save chatbot rule' });
  }
});

// Get Chatbot Response (Guests & Widgets)
router.get('/chatbot', async (req, res) => {
  try {
    const { query } = req.query;
    if (!query) return res.status(400).json({ message: 'Query is empty' });

    const normalized = query.toLowerCase().trim();
    const rules = await ChatbotResponse.findAll({});
    
    // Look for matching keyword
    const match = rules.find(rule => normalized.includes(rule.keyword));

    if (match) {
      return res.json({ reply: match.response });
    }

    // Default Ugandan chatbot replies
    if (normalized.includes('hello') || normalized.includes('hi')) {
      return res.json({ reply: "Gyebaleko! (Hello!) Welcome to Alinda Digital Learners Chatbot. How can I help you today? You can ask about 'fees', 'admission', 'contacts', or 'subjects'." });
    } else if (normalized.includes('fee')) {
      return res.json({ reply: "Our digital learning terms are:\nPrimary (P1-P7): UGX 150,000\nO-Level (S1-S4): UGX 200,000\nA-Level (S5-S6): UGX 250,000.\nThis covers interactive notes, AutoAssistant AI research, and live lesson conferencing." });
    } else if (normalized.includes('admission') || normalized.includes('register') || normalized.includes('join')) {
      return res.json({ reply: "Register on our Auth portal. Once registered, the Admin approves your account, and you will select your class (Primary, O-Level, or A-Level) to begin attending live lessons." });
    } else if (normalized.includes('contact') || normalized.includes('phone') || normalized.includes('call')) {
      return res.json({ reply: "You can contact our main registrar at +256 700 000 000 or email info@alindadigital.ug." });
    } else if (normalized.includes('subject') || normalized.includes('class')) {
      return res.json({ reply: "We support P1-P7 Primary curriculum, S1-S4 O-Level (following the new Ugandan Competency-Based NLSC), and S5-S6 A-Level principal/subsidiary combinations." });
    }

    res.json({ reply: "Webale! Thank you for your question. I couldn't match a quick answer for that. You can type 'contacts' to reach a real representative, or register and login to ask our AutoAssistant AI." });
  } catch (err) {
    res.status(500).json({ message: 'Chatbot match error' });
  }
});


// Helper: Decode common HTML entities from scraped snippets
function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

// Helper: Extract core subject/topic from natural-language or UI-prefixed questions
function extractSearchSubject(query) {
  let q = (query || '').trim();
  // Strip UI subject prompt prefixes e.g. "Explain this O-Level Biology topic for Uganda UCE: "
  q = q.replace(/^explain this[^:]*:\s*/i, '');
  // Strip common conversational / question wrappers
  q = q
    .replace(/^(please\s+|can you\s+|could you\s+)/i, '')
    .replace(/^(what (?:is|are|was|were)(?: the)?|define|explain(?: the)?|describe(?: the)?|tell me about|how (?:does|do|did|is|are|can i|to)|why (?:does|do|did|is|are)|who (?:is|was|are|were)|where (?:is|are|was)|when (?:did|was|were))\s+/i, '')
    .replace(/\b(in uganda|for uganda|uneb|ncdc|o-level|a-level|ple|uce|uace|step by step|with examples?)\b/gi, '')
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return q || (query || '').trim();
}

// Helper to perform web searches using DuckDuckGo HTML interface
async function searchWeb(query) {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const { data: html } = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      timeout: 6000
    });

    const results = [];
    const snippetMatches = [...html.matchAll(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/g)];
    const titleMatches = [...html.matchAll(/class="result__a"[^>]*>([\s\S]*?)<\/a>/g)];
    const urlMatches = [...html.matchAll(/uddg=([^&"]+)/g)];

    const maxResults = Math.min(5, snippetMatches.length, titleMatches.length);
    for (let i = 0; i < maxResults; i++) {
      const title = decodeHtmlEntities(titleMatches[i][1].replace(/<[^>]+>/g, ''));
      const snippet = decodeHtmlEntities(snippetMatches[i][1].replace(/<[^>]+>/g, ''));
      let resultUrl = '';
      if (urlMatches[i]) {
        try { resultUrl = decodeURIComponent(urlMatches[i][1]); } catch { resultUrl = ''; }
      }
      if (title && snippet) {
        results.push({ title, url: resultUrl, snippet });
      }
    }

    console.log(`[searchWeb] Extracted ${results.length} results for: "${query}"`);
    return results;
  } catch (error) {
    console.error('[searchWeb] Error:', error.message);
    return [];
  }
}

// Optional / Flexible Auth middleware for AI assistant (allows both authenticated users and guests)
function optionalAuth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (token && token !== 'null' && token !== 'undefined') {
    try {
      const verified = jwt.verify(token, JWT_SECRET);
      req.user = verified;
    } catch (err) {
      req.user = { username: 'guest', role: 'guest', level: 'General Study' };
    }
  } else {
    req.user = { username: 'guest', role: 'guest', level: 'General Study' };
  }
  next();
}

// Helper: Safe recursive-descent arithmetic evaluator (no eval)
function safeEvaluateArithmetic(rawExpr) {
  const expr = rawExpr
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/\^/g, '^')
    .replace(/\s+/g, '');

  if (!expr || !/^[\d.+\-*/^()%a-z]+$/i.test(expr)) return null;
  // Require at least one math operator or sqrt so plain years/numbers aren't treated as calculations
  if (!/[+\-*/^%]|sqrt\(/i.test(expr)) return null;

  let pos = 0;
  const peek = () => expr[pos];
  const consume = () => expr[pos++];

  function parseExpression() {
    let val = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = consume();
      const right = parseTerm();
      val = op === '+' ? val + right : val - right;
    }
    return val;
  }

  function parseTerm() {
    let val = parsePower();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = consume();
      const right = parsePower();
      if (op === '*') val *= right;
      else if (op === '/') {
        if (right === 0) throw new Error('Division by zero');
        val /= right;
      } else {
        if (right === 0) throw new Error('Division by zero');
        val %= right;
      }
    }
    return val;
  }

  function parsePower() {
    let base = parseUnary();
    if (peek() === '^') {
      consume();
      const exp = parsePower();
      base = Math.pow(base, exp);
    }
    return base;
  }

  function parseUnary() {
    if (peek() === '+') { consume(); return parseUnary(); }
    if (peek() === '-') { consume(); return -parseUnary(); }
    return parsePrimary();
  }

  function parsePrimary() {
    if (expr.slice(pos, pos + 5).toLowerCase() === 'sqrt(') {
      pos += 5;
      const inner = parseExpression();
      if (consume() !== ')') throw new Error('Missing )');
      if (inner < 0) throw new Error('Square root of negative');
      return Math.sqrt(inner);
    }
    if (peek() === '(') {
      consume();
      const val = parseExpression();
      if (consume() !== ')') throw new Error('Missing )');
      return val;
    }
    const start = pos;
    while (pos < expr.length && /[\d.]/.test(expr[pos])) pos++;
    if (start === pos) throw new Error('Unexpected token');
    const num = parseFloat(expr.slice(start, pos));
    if (isNaN(num)) throw new Error('Invalid number');
    return num;
  }

  try {
    const result = parseExpression();
    if (pos !== expr.length || !isFinite(result)) return null;
    return Math.round(result * 100000) / 100000;
  } catch (_) {
    return null;
  }
}

// Helper: Solve Math & Geometry expressions accurately
function solveMathQuery(query) {
  const q = query.trim();
  const ql = q.toLowerCase();

  // 1. Quadratic Equation: ax^2 + bx + c = 0 (or ax² + bx + c = 0)
  const quadMatch = ql.match(/([+-]?\s*\d*)\s*x\s*(?:\^2|²)\s*([+-]\s*\d*\s*x)?\s*([+-]\s*\d+)?\s*=\s*([+-]?\s*\d+)/i);
  if (quadMatch) {
    let aStr = (quadMatch[1] || '1').replace(/\s+/g, '');
    if (aStr === '' || aStr === '+') aStr = '1';
    if (aStr === '-') aStr = '-1';
    const a = parseFloat(aStr);

    let b = 0;
    if (quadMatch[2]) {
      let bStr = quadMatch[2].replace(/x|\s+/gi, '');
      if (bStr === '' || bStr === '+') bStr = '1';
      if (bStr === '-') bStr = '-1';
      b = parseFloat(bStr);
    }
    const cLeft = quadMatch[3] ? parseFloat(quadMatch[3].replace(/\s+/g, '')) : 0;
    const rhs = parseFloat((quadMatch[4] || '0').replace(/\s+/g, ''));
    const c = cLeft - rhs;

    if (!isNaN(a) && !isNaN(b) && !isNaN(c) && a !== 0) {
      const disc = b * b - 4 * a * c;
      const fmt = n => Math.round(n * 10000) / 10000;
      let rootsText;
      if (disc > 0) {
        const x1 = fmt((-b + Math.sqrt(disc)) / (2 * a));
        const x2 = fmt((-b - Math.sqrt(disc)) / (2 * a));
        rootsText = `Since Δ > 0, there are **two distinct real roots**:\n\n- **x₁ = \`${x1}\`**\n- **x₂ = \`${x2}\`**`;
      } else if (disc === 0) {
        const x0 = fmt(-b / (2 * a));
        rootsText = `Since Δ = 0, there is **one repeated real root**:\n\n- **x = \`${x0}\`**`;
      } else {
        const realPart = fmt(-b / (2 * a));
        const imagPart = fmt(Math.sqrt(-disc) / (2 * a));
        rootsText = `Since Δ < 0, there are **no real roots** (complex roots: \`${realPart} ± ${imagPart}i\`).`;
      }
      const answer = `## 📐 Quadratic Equation Solution\n\n` +
        `**Standard Form:** \`${a}x² ${b >= 0 ? '+ ' + b : '- ' + Math.abs(b)}x ${c >= 0 ? '+ ' + c : '- ' + Math.abs(c)} = 0\`\n\n` +
        `**Coefficients:** a = ${a}, b = ${b}, c = ${c}\n\n` +
        `**Step 1 — Discriminant (Δ = b² − 4ac):**\n` +
        `Δ = (${b})² − 4(${a})(${c}) = ${b * b} − ${4 * a * c} = **${disc}**\n\n` +
        `**Step 2 — Quadratic Formula:** \`x = (-b ± √Δ) / 2a\`\n\n` +
        `${rootsText}`;
      return { equation: `${a}x² + ${b}x + ${c} = 0`, answer };
    }
  }

  // 2. Linear Equation: ax + b = c (avoid matching x^2)
  if (!/x\s*(?:\^|²)/i.test(ql)) {
    const linMatch = ql.match(/(?:solve\s+)?([+-]?\s*\d*)\s*x\s*([+-]\s*\d+)?\s*=\s*([+-]?\s*\d+)/i);
    if (linMatch) {
      let aStr = (linMatch[1] || '1').replace(/\s+/g, '');
      if (aStr === '' || aStr === '+') aStr = '1';
      if (aStr === '-') aStr = '-1';
      const a = parseFloat(aStr);
      const b = parseFloat((linMatch[2] || '0').replace(/\s+/g, ''));
      const c = parseFloat((linMatch[3] || '0').replace(/\s+/g, ''));

      if (!isNaN(a) && !isNaN(b) && !isNaN(c) && a !== 0) {
        const rhs = c - b;
        const xVal = Math.round((rhs / a) * 10000) / 10000;
        const eqDisplay = `${a !== 1 ? (a === -1 ? '-' : a) : ''}x ${b >= 0 ? '+ ' + b : '- ' + Math.abs(b)} = ${c}`;

        const answer = `## 📐 Linear Equation Step-by-Step Solution\n\n` +
          `**Equation:** \`${eqDisplay}\`\n\n` +
          `**Step 1:** Move the constant term to the right side:\n` +
          `\`${a !== 1 ? a : ''}x = ${c} ${b >= 0 ? '- ' + b : '+ ' + Math.abs(b)} = ${rhs}\`\n\n` +
          `**Step 2:** Divide both sides by ${a}:\n` +
          `\`x = ${rhs} ÷ ${a} = ${xVal}\`\n\n` +
          `**Final Answer:** **\`x = ${xVal}\`**`;
        return { equation: eqDisplay, answer };
      }
    }
  }

  // 3. Percentage calculation: X% of Y
  const pctMatch = ql.match(/(\d+(?:\.\d+)?)\s*%\s*(?:of)\s*(\d+(?:\.\d+)?)/i);
  if (pctMatch) {
    const pct = parseFloat(pctMatch[1]);
    const num = parseFloat(pctMatch[2]);
    const result = Math.round(((pct / 100) * num) * 10000) / 10000;
    const answer = `## 📐 Percentage Calculation\n\n` +
      `**Problem:** Find **${pct}% of ${num}**\n\n` +
      `**Formula:** \`Value = (Percentage ÷ 100) × Total\`\n\n` +
      `**Working:** \`(${pct} ÷ 100) × ${num} = ${result}\`\n\n` +
      `**Final Answer:** **\`${result}\`**`;
    return { equation: `${pct}% of ${num}`, answer };
  }

  // 4. Circle Geometry: Area or Circumference with radius / diameter
  const circleMatch = ql.match(/(?:area|circumference|perimeter)\s+(?:of\s+)?(?:a\s+)?circle.*?(?:radius|r|diameter|d)\s*(?:=|of|is|\s)\s*(\d+(?:\.\d+)?)/i);
  if (circleMatch) {
    const val = parseFloat(circleMatch[1]);
    const isDiameter = ql.includes('diameter') || /\bd\s*=/.test(ql);
    const r = isDiameter ? val / 2 : val;

    const area = Math.round((Math.PI * r * r) * 100) / 100;
    const circ = Math.round((2 * Math.PI * r) * 100) / 100;

    const answer = `## ⭕ Circle Geometry Solution\n\n` +
      `**Given:** Radius \`r = ${r}\` units ${isDiameter ? `(from diameter d = ${val})` : ''}\n\n` +
      `1. **Area:** \`A = πr² = 3.14159 × ${r}² = ${area} sq units\`\n` +
      `2. **Circumference:** \`C = 2πr = 2 × 3.14159 × ${r} = ${circ} units\`\n\n` +
      `**Final Answers:** Area = **\`${area}\` sq units**, Circumference = **\`${circ}\` units**`;
    return { equation: `Circle radius ${r}`, answer };
  }

  // 5. Statistics on explicit list of numbers: mean/median/mode/range of 2, 4, 6...
  const statsListMatch = ql.match(/\b(mean|average|median|mode|range)\b.*?:\s*([\d.,\s-]+)|\b(mean|average|median|mode|range)\s+of\s+([\d.,\s-]+)/i);
  if (statsListMatch) {
    const rawNums = (statsListMatch[2] || statsListMatch[4] || '')
      .split(/[\s,]+/)
      .map(Number)
      .filter(n => !isNaN(n));
    if (rawNums.length >= 2) {
      const sorted = [...rawNums].sort((a, b) => a - b);
      const sum = rawNums.reduce((s, n) => s + n, 0);
      const mean = Math.round((sum / rawNums.length) * 10000) / 10000;
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
      const range = sorted[sorted.length - 1] - sorted[0];

      const freq = {};
      rawNums.forEach(n => { freq[n] = (freq[n] || 0) + 1; });
      const maxF = Math.max(...Object.values(freq));
      const modes = maxF > 1 ? Object.keys(freq).filter(k => freq[k] === maxF).join(', ') : 'No mode (all values appear once)';

      const answer = `## 📊 Statistics Calculation\n\n` +
        `**Data (sorted):** \`${sorted.join(', ')}\` (n = ${rawNums.length})\n\n` +
        `- **Mean (Average):** \`${sum} ÷ ${rawNums.length} = ${mean}\`\n` +
        `- **Median (Middle value):** \`${median}\`\n` +
        `- **Mode (Most frequent):** \`${modes}\`\n` +
        `- **Range (Max − Min):** \`${sorted[sorted.length - 1]} − ${sorted[0]} = ${range}\``;
      return { equation: `Stats (${rawNums.join(', ')})`, answer };
    }
  }

  // 6. Direct arithmetic expression e.g. "what is 25 * 4 + 10", "calculate (12+8)/4", "sqrt(144)"
  const strippedMath = q
    .replace(/^(?:what\s+is|calculate|compute|evaluate|solve|find|=)\s+/i, '')
    .replace(/[?=]+$/g, '')
    .trim();
  if (/^[\d\s.+\-*/^()%×÷−sqrt]+$/i.test(strippedMath)) {
    const val = safeEvaluateArithmetic(strippedMath);
    if (val !== null) {
      const answer = `## 🧮 Calculation Result\n\n` +
        `**Expression:** \`${strippedMath}\`\n\n` +
        `**Result:** **\`${val}\`**`;
      return { equation: strippedMath, answer };
    }
  }

  return null;
}

// Helper: Fetch Wikipedia summary using the core topic/subject
async function fetchWikipediaKnowledge(query) {
  try {
    const cleanTopic = extractSearchSubject(query);
    const headers = { 'User-Agent': 'AlindaDigitalLearners/1.0 (contact@alindaschool.ug)' };
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanTopic)}&srlimit=3&format=json`;
    const res = await axios.get(searchUrl, { headers, timeout: 5500 });
    const hits = res.data?.query?.search || [];
    if (hits.length === 0) return null;

    const topHit = hits[0];
    const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topHit.title.replace(/ /g, '_'))}`;
    const sumRes = await axios.get(summaryUrl, { headers, timeout: 5500 });
    const extract = (sumRes.data?.extract || topHit.snippet.replace(/<[^>]+>/g, '') || '').trim();
    if (!extract) return null;

    return {
      title: sumRes.data?.title || topHit.title,
      extract,
      url: sumRes.data?.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(topHit.title.replace(/ /g, '_'))}`
    };
  } catch (err) {
    return null;
  }
}

// Helper: Check whether Wikipedia result is relevant to the user's query
function isRelevantReference(query, title, text) {
  const stopWords = new Set(['what', 'which', 'where', 'when', 'who', 'why', 'how', 'does', 'did', 'the', 'and', 'for', 'with', 'from', 'into', 'this', 'that', 'explain', 'define', 'describe', 'tell', 'about', 'uganda', 'ncdc', 'uneb', 'olevel', 'alevel', 'level', 'topic', 'study', 'mean']);
  const tokens = extractSearchSubject(query)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(w => w.length >= 3 && !stopWords.has(w));
  if (tokens.length === 0) return true;
  const haystack = `${title || ''} ${text || ''}`.toLowerCase();
  return tokens.some(t => haystack.includes(t));
}

// Helper: Synthesize Built-in + Wikipedia + Web results into a precise answer
function formatSynthesizedAnswer(query, builtInResult, wikiData, webData, resolvedKey, userLevel) {
  const levelLabel = resolvedKey === 'primary' ? 'Primary (PLE)'
    : resolvedKey === 'alevel' ? 'A-Level (UACE)'
    : 'O-Level (UCE)';
  const examName = resolvedKey === 'primary' ? 'PLE' : resolvedKey === 'alevel' ? 'UACE' : 'UCE';

  const relevantWiki = wikiData && isRelevantReference(query, wikiData.title, wikiData.extract) ? wikiData : null;
  const relevantWeb = (webData || []).filter(r => r.title && r.snippet && isRelevantReference(query, r.title, r.snippet));

  // If the built-in engine has an exact curriculum match, lead with it and enrich with Wikipedia/Web if helpful
  if (builtInResult && builtInResult.matched) {
    let output = builtInResult.answer;
    if (relevantWiki && !builtInResult.isConversational) {
      output += `\n\n### 📖 Additional Reference: ${relevantWiki.title}\n\n${relevantWiki.extract}`;
    }
    return output;
  }

  // Otherwise, lead directly with Wikipedia + Web search answers tailored to the exact question!
  if (relevantWiki || relevantWeb.length > 0) {
    let output = '';
    if (relevantWiki) {
      output += `## 📚 ${relevantWiki.title}\n\n${relevantWiki.extract}\n\n`;
    } else {
      output += `## 📚 Research Answer: ${extractSearchSubject(query)}\n\n`;
    }

    if (relevantWeb.length > 0) {
      output += `### 🔍 Key Details\n`;
      relevantWeb.slice(0, 4).forEach(r => {
        output += `- **${r.title}:** ${r.snippet}\n`;
      });
      output += '\n';
    }

    output += `### 💡 ${examName} Study Guidance (${userLevel || levelLabel})\n`;
    output += `- Focus on the **definition**, **key mechanisms/causes**, and **real-world examples** when revising for **UNEB ${examName}**.\n`;
    return output.trim();
  }

  // Last resort: generic study guidance if no online or built-in match was found
  return builtInResult.answer;
}

// ══════════════════════════════════════════════════════════════════════════════
// COMPREHENSIVE BUILT-IN ACADEMIC KNOWLEDGE ENGINE
// Uses strict word-boundary matching to avoid false positives
// ══════════════════════════════════════════════════════════════════════════════
function builtInAcademicEngine(query, resolvedKey, userLevel) {
  const raw = (query || '').trim();
  const q = raw.toLowerCase();
  const core = extractSearchSubject(raw).toLowerCase();

  const lvl = (userLevel || '').toUpperCase();
  const isALevel = resolvedKey === 'alevel' || ['S5', 'S6', 'A-LEVEL'].some(k => lvl.includes(k));
  const isPrimary = resolvedKey === 'primary' || lvl.startsWith('P') || lvl === 'PRIMARY';
  const levelNote = isPrimary ? '*(Primary Curriculum — PLE)*'
    : isALevel ? '*(A-Level — UACE)*'
    : '*(O-Level — UCE / NLSC)*';
  const levelTag = userLevel || (isPrimary ? 'Primary (PLE)' : isALevel ? 'A-Level (UACE)' : 'O-Level (UCE)');

  // ── CONVERSATIONAL / GREETINGS ─────────────────────────────────────────────
  if (/^(hi|hello|hey|greetings|good\s+(morning|afternoon|evening)|how\s+are\s+you|who\s+are\s+you|what\s+can\s+you\s+do|help)[!?.]*$/i.test(q)) {
    return {
      matched: true,
      isConversational: true,
      topic: 'Greeting',
      answer: `Hello! I'm **AutoAssistant AI**, your Uganda NCDC & UNEB academic assistant for **${levelTag}**.\n\nAsk me any specific question — for example:\n- *"Explain photosynthesis with the equation"*\n- *"Solve 2x + 5 = 17"*\n- *"What are the causes of the First World War?"*\n- *"Explain ionic and covalent bonding"*`
    };
  }
  if (/^(thanks|thank\s+you|webale|ok|okay|got\s+it)[!?.]*$/i.test(q)) {
    return {
      matched: true,
      isConversational: true,
      topic: 'Acknowledgement',
      answer: `You're welcome! Let me know if you have another question or want a worked example for **${levelTag}**.`
    };
  }

  // ── MATHEMATICS: SIMULTANEOUS EQUATIONS ────────────────────────────────────
  if (/\b(simultaneous\s+equations?|substitution\s+method|elimination\s+method)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Simultaneous Equations',
      answer: `## 📐 Simultaneous Linear Equations ${levelNote}

Simultaneous equations are two or more equations with the same unknowns (usually $x$ and $y$) that must be satisfied at the same time.

### Method 1: Substitution Method
1. Rearrange one equation to make one variable the subject (e.g. $y = \\dots$).
2. Substitute that expression into the second equation.
3. Solve for the remaining variable, then substitute back to find the other.

**Worked Example:** Solve:
- Equation (1): \`2x + y = 7\`
- Equation (2): \`3x - 2y = 7\`

**Steps:**
1. From (1), make \`y\` the subject: \`y = 7 - 2x\`
2. Substitute into (2): \`3x - 2(7 - 2x) = 7\`
3. Expand: \`3x - 14 + 4x = 7\` → \`7x = 21\` → **\`x = 3\`**
4. Substitute back: \`y = 7 - 2(3) = 1\` → **\`y = 1\`**

### Method 2: Elimination Method
Multiply one or both equations so the coefficients of either \`x\` or \`y\` have the same magnitude, then add or subtract the equations to eliminate that variable.

> 💡 **Exam Tip (${levelTag}):** Always substitute both values back into **both** original equations to verify your solution.`
    };
  }

  // ── MATHEMATICS: FRACTIONS ─────────────────────────────────────────────────
  if (/\b(fractions?|numerator|denominator|improper\s+fractions?|mixed\s+numbers?)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Fractions',
      answer: `## ➗ Fractions: Adding & Subtracting ${levelNote}

A fraction \`a/b\` has a **numerator** (top number, \`a\`) and a **denominator** (bottom number, \`b\`).

### 1. Fractions with the Same Denominator
Keep the denominator and add or subtract the numerators:
- \`2/7 + 3/7 = 5/7\`
- \`5/8 - 2/8 = 3/8\`

### 2. Fractions with Different Denominators
1. Find the **LCM (Lowest Common Multiple)** of the denominators.
2. Convert each fraction into an equivalent fraction with that common denominator.
3. Add or subtract the numerators, then simplify.

**Worked Example:** \`1/3 + 2/5\`
- LCM of 3 and 5 is **15**
- \`1/3 = 5/15\` and \`2/5 = 6/15\`
- \`5/15 + 6/15 = 11/15\`

> 💡 **Exam Tip (${levelTag}):** For mixed numbers (like \`2 1/3\`), convert them to improper fractions first (\`7/3\`) before calculating, then simplify your final answer.`
    };
  }

  // ── MATHEMATICS: QUADRATICS ────────────────────────────────────────────────
  if (/\b(quadratics?|quadratic\s+equations?|completing\s+the\s+square|discriminant)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Quadratic Equations',
      answer: `## 📐 Quadratic Equations ${levelNote}

**Standard Form:** \`ax² + bx + c = 0\` (where \`a ≠ 0\`)

### Method 1: Factorisation
Find two numbers that multiply to \`ac\` and add to \`b\`.
- **Example:** \`x² + 5x + 6 = 0\` → \`(x + 2)(x + 3) = 0\` → **\`x = -2\` or \`x = -3\`**

### Method 2: Quadratic Formula
\`x = (-b ± √(b² - 4ac)) / 2a\`

**Discriminant (\`Δ = b² - 4ac\`):**
- \`Δ > 0\`: Two distinct real roots
- \`Δ = 0\`: One repeated real root
- \`Δ < 0\`: No real roots

### Method 3: Completing the Square
**Example:** \`x² + 6x + 5 = 0\` → \`(x + 3)² - 9 + 5 = 0\` → \`(x + 3)² = 4\` → \`x + 3 = ±2\` → **\`x = -1\` or \`-5\`**

> 💡 **Exam Tip (${levelTag}):** Always check your roots by substituting them back into the original equation.`
    };
  }

  // ── MATHEMATICS: TRIGONOMETRY ──────────────────────────────────────────────
  if (/\b(trigonometr\w*|sine\s+rule|cosine\s+rule|pythagor\w*|hypotenuse|soh\s*cah\s*toa)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Trigonometry & Pythagoras',
      answer: `## 📐 Trigonometry & Pythagoras ${levelNote}

### Pythagoras' Theorem (Right-Angled Triangles)
\`a² + b² = c²\` (where \`c\` is the hypotenuse)

### Trigonometric Ratios (SOH-CAH-TOA)
- **\`sin θ = Opposite / Hypotenuse\`**
- **\`cos θ = Adjacent / Hypotenuse\`**
- **\`tan θ = Opposite / Adjacent\`**

### Special Angles
| Angle | sin | cos | tan |
|---|---|---|---|
| 0° | 0 | 1 | 0 |
| 30° | ½ | √3/2 | 1/√3 |
| 45° | √2/2 | √2/2 | 1 |
| 60° | √3/2 | ½ | √3 |
| 90° | 1 | 0 | undefined |

### Sine & Cosine Rules (Non-Right Triangles)
- **Sine Rule:** \`a / sin A = b / sin B = c / sin C\`
- **Cosine Rule:** \`a² = b² + c² - 2bc cos A\`

> 💡 **Exam Tip (${levelTag}):** Make sure your calculator is in **DEGREE (DEG)** mode before UNEB exams.`
    };
  }

  // ── MATHEMATICS: CALCULUS ──────────────────────────────────────────────────
  if (/\b(calculus|differentiation|integration|integration\s+by\s+parts|derivatives?|integrals?)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Calculus',
      answer: `## 📐 Calculus: Differentiation & Integration ${levelNote}

### Differentiation (Rate of Change / Gradient)
- Power rule: If \`y = axⁿ\`, then \`dy/dx = a·n·xⁿ⁻¹\`
- Product rule: \`d(uv)/dx = u(dv/dx) + v(du/dx)\`
- Chain rule: \`dy/dx = (dy/du) × (du/dx)\`

### Integration (Reverse of Differentiation)
- Power rule: \`∫ xⁿ dx = xⁿ⁺¹/(n + 1) + C\` (for \`n ≠ -1\`)
- **Integration by Parts:** \`∫ u dv = uv - ∫ v du\`

**Worked Example (Integration by Parts):** Find \`∫ x eˣ dx\`
1. Let \`u = x\` (\`du = dx\`) and \`dv = eˣ dx\` (\`v = eˣ\`)
2. Apply formula: \`∫ x eˣ dx = x eˣ - ∫ eˣ dx = x eˣ - eˣ + C = eˣ(x - 1) + C\`

> 💡 **Exam Tip (${levelTag}):** Never forget the constant of integration **\`+ C\`** for indefinite integrals in UACE Pure Maths.`
    };
  }

  // ── MATHEMATICS: STATISTICS & PROBABILITY ──────────────────────────────────
  if (/\b(statistics?|standard\s+deviation|probabilit\w*|histograms?|cumulative\s+frequency|mean\s+median\s+mode)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Statistics & Probability',
      answer: `## 📊 Statistics & Probability ${levelNote}

### Measures of Central Tendency & Spread
Given data: \`3, 5, 7, 7, 9, 11, 14\`
| Measure | Definition / Formula | Result |
|---|---|---|
| **Mean** | \`Sum of values ÷ Number of values\` | \`56 ÷ 7 = 8\` |
| **Median** | Middle value when ordered | \`7\` |
| **Mode** | Most frequent value | \`7\` |
| **Range** | \`Maximum − Minimum\` | \`14 − 3 = 11\` |

### Probability
\`P(A) = Number of favourable outcomes ÷ Total possible outcomes\`
- \`0 ≤ P(A) ≤ 1\`
- Independent events (AND): \`P(A ∩ B) = P(A) × P(B)\`
- Mutually exclusive events (OR): \`P(A ∪ B) = P(A) + P(B)\`

> 💡 **Exam Tip (${levelTag}):** For grouped frequency tables, calculate the mean using class **midpoints** (\`x\`) and \`Σfx / Σf\`.`
    };
  }

  // ── BIOLOGY: PHOTOSYNTHESIS ────────────────────────────────────────────────
  if (/\b(photosynthes\w*|chlorophyll|calvin\s+cycle|light[- ]dependent|dark\s+reaction)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Photosynthesis',
      answer: `## 🌿 Photosynthesis ${levelNote}

**Definition:** Photosynthesis is the process by which green plants use **sunlight energy** (trapped by chlorophyll), **water**, and **carbon dioxide** to manufacture **glucose** and release **oxygen**.

**Overall Equation:**
- Word: \`Carbon dioxide + Water → (Sunlight, Chlorophyll) → Glucose + Oxygen\`
- Chemical: \`6CO₂ + 6H₂O → C₆H₁₂O₆ + 6O₂\`

### Two Main Stages
1. **Light-Dependent Stage (Grana/Thylakoids):** Light energy splits water molecules (**photolysis**) into hydrogen ions and oxygen gas; ATP and NADPH are formed.
2. **Light-Independent Stage / Calvin Cycle (Stroma):** CO₂ is reduced using ATP and NADPH to synthesise glucose.

### Limiting Factors
| Factor | Effect on Rate |
|---|---|
| Light intensity | Increases rate until another factor becomes limiting |
| CO₂ concentration | Increases rate up to saturation point |
| Temperature | Increases up to optimum (~25–35°C); enzymes denature above ~40°C |

> 💡 **Exam Tip (${levelTag}):** In UNEB Biology, state **both** the word and balanced chemical equation, and mention the site (chloroplast).`
    };
  }

  // ── BIOLOGY: OSMOSIS & DIFFUSION ───────────────────────────────────────────
  if (/\b(osmosis|diffusion|active\s+transport|plasmolysis|turgor|semi-?permeable)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Transport Across Membranes',
      answer: `## 🔬 Diffusion, Osmosis & Active Transport ${levelNote}

| Process | Definition | Energy (ATP)? | Membrane Needed? |
|---|---|---|---|
| **Diffusion** | Movement of particles from high concentration to low concentration | No (passive) | Not required |
| **Osmosis** | Movement of **water molecules** from high water potential (dilute) to low water potential (concentrated) across a selectively permeable membrane | No (passive) | Yes |
| **Active Transport** | Movement of ions/molecules **against** a concentration gradient (low → high) | Yes (ATP) | Yes (carrier proteins) |

### Effects of Osmosis on Cells
- **Plant cell in hypotonic (dilute) solution:** Absorbs water, becomes **turgid** (cell wall prevents bursting).
- **Plant cell in hypertonic (concentrated) solution:** Loses water, cytoplasm shrinks away from cell wall (**plasmolysis**).
- **Animal cell in pure water:** Swells and bursts (**haemolysis** in red blood cells) because it lacks a cell wall.

> 💡 **Exam Tip (${levelTag}):** Always include **"water molecules"** and **"semi-permeable / selectively permeable membrane"** in your definition of osmosis.`
    };
  }

  // ── BIOLOGY: PARTS OF A FLOWER / PLANT REPRODUCTION ────────────────────────
  if (/\b(parts\s+of\s+a?\s*flower|pollination|stamen|pistil|carpel|sepal|anther|stigma)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Parts of a Flower',
      answer: `## 🌸 Parts of a Flower and Their Functions ${levelNote}

A typical flowering plant reproduces sexually using the flower:

| Part | Structure / Group | Function |
|---|---|---|
| **Sepals** | Outermost green leaf-like ring (calyx) | Protect the flower while it is still a bud |
| **Petals** | Brightly coloured ring (corolla) | Attract insects/birds for pollination |
| **Anther** | Male part (part of stamen) | Produces pollen grains (male gametes) |
| **Filament** | Male part (part of stamen) | Holds the anther up to expose pollen |
| **Stigma** | Female part (top of pistil/carpel) | Sticky surface that receives pollen grains |
| **Style** | Female part (stalk of pistil) | Connects stigma to ovary; pollen tube grows down it |
| **Ovary** | Female part (base of pistil) | Contains **ovules** (female gametes); develops into fruit after fertilisation |

> 💡 **Exam Tip (${levelTag}):** Know the difference between **insect-pollinated** flowers (bright petals, nectar, sticky pollen) and **wind-pollinated** flowers (small/dull petals, feathery stigma, light smooth pollen).`
    };
  }

  // ── BIOLOGY: WATER CYCLE ───────────────────────────────────────────────────
  if (/\b(water\s+cycle|hydrological\s+cycle)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'The Water Cycle',
      answer: `## 💧 The Water Cycle (Hydrological Cycle) ${levelNote}

The water cycle is the continuous movement of water between the Earth's surface, living organisms, and the atmosphere.

### Step-by-Step Stages
1. **Evaporation:** Heat from the sun turns liquid water from lakes (e.g. Lake Victoria), rivers, and soil into water vapour.
2. **Transpiration:** Plants release water vapour through tiny leaf pores (**stomata**) into the air.
3. **Condensation:** As warm water vapour rises and cools high in the atmosphere, it condenses into tiny water droplets around dust particles to form **clouds**.
4. **Precipitation:** When droplets in clouds become too heavy, water falls back to Earth as **rain**, hail, or snow.
5. **Collection & Surface Runoff:** Rainwater flows over land into streams, rivers, lakes, or soaks into the soil (**infiltration**) to replenish groundwater.

> 💡 **Exam Tip (${levelTag}):** Always label **Evaporation**, **Transpiration**, **Condensation**, **Precipitation**, and **Runoff** when drawing the water cycle diagram.`
    };
  }

  // ── BIOLOGY: LIFE CYCLE OF A BUTTERFLY ─────────────────────────────────────
  if (/\b(butterfly|metamorphosis|chrysalis|caterpillar)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Life Cycle of a Butterfly',
      answer: `## 🦋 Life Cycle of a Butterfly (Complete Metamorphosis) ${levelNote}

A butterfly goes through **complete metamorphosis**, meaning it has **four distinct stages**:

1. **Egg:** Laid by an adult female butterfly on the underside of host plant leaves.
2. **Larva (Caterpillar):** Hatches from the egg; feeds heavily on leaves and moults several times as it grows rapidly.
3. **Pupa (Chrysalis):** Non-feeding resting stage enclosed in a protective case; inside, larval tissues break down and reorganise into adult structures.
4. **Adult (Imago):** Emerges with wings, dries them, and flies to feed on nectar and reproduce.

> 💡 **Exam Tip (${levelTag}):** Contrast **complete metamorphosis** (4 stages: butterfly, housefly, mosquito) with **incomplete metamorphosis** (3 stages: egg → nymph → adult, e.g. grasshopper, cockroach).`
    };
  }

  // ── BIOLOGY: HUMAN BODY ORGANS / DIGESTION ─────────────────────────────────
  if (/\b(organs?\s+of\s+the\s+human\s+body|human\s+organs?|digestive\s+system|digestion)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Human Body Organs',
      answer: `## 🫀 Major Organs of the Human Body ${levelNote}

| Organ | System | Main Function |
|---|---|---|
| **Brain** | Nervous | Controls thoughts, memory, movement, and body coordination |
| **Heart** | Circulatory | Pumps blood containing oxygen and nutrients around the body |
| **Lungs** | Respiratory | Exchange gases: take in oxygen (O₂) and remove carbon dioxide (CO₂) |
| **Stomach & Intestines** | Digestive | Break down food and absorb nutrients and water into the blood |
| **Liver** | Digestive / Metabolic | Produces bile, detoxifies harmful substances, stores glycogen |
| **Kidneys** | Excretory | Filter blood to remove urea, excess salts, and water as urine |
| **Skin** | Integumentary | Protects against germs, regulates temperature via sweat |

> 💡 **Exam Tip (${levelTag}):** In UNEB Science/Biology, link each organ to **what goes in**, **what comes out**, and **its system**.`
    };
  }

  // ── BIOLOGY: CELL DIVISION & GENETICS / DNA ────────────────────────────────
  if (/\b(cell\s+divis\w*|mitosis|meiosis|chromosomes?|dna\s+replication|protein\s+synthesis|genetics|heredit\w*|mendel\w*)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Cell Division, DNA & Genetics',
      answer: `## 🔬 Cell Division, DNA & Genetics ${levelNote}

### Mitosis vs Meiosis
| Feature | Mitosis | Meiosis |
|---|---|---|
| **Purpose** | Growth & tissue repair | Production of gametes (sex cells) |
| **Daughter cells** | **2** genetically identical diploid (\`2n\`) cells | **4** genetically varied haploid (\`n\`) cells |
| **Crossing over** | No | Yes (Prophase I — creates variation) |

### DNA Replication & Protein Synthesis
1. **DNA Replication (Semi-conservative):** Helicase unzips the double helix; **DNA polymerase** pairs free nucleotides (\`A–T\`, \`C–G\`) to build two identical DNA molecules.
2. **Transcription (Nucleus):** **RNA polymerase** makes a complementary **mRNA** strand from the DNA template (\`A–U\`, \`C–G\`).
3. **Translation (Ribosome):** **tRNA** anticodons match mRNA codons to assemble amino acids into a polypeptide chain.

### Mendelian Genetics
- **Monohybrid cross (\`Tt × Tt\`):** Genotypes \`1 TT : 2 Tt : 1 tt\`; Phenotypes \`3 Dominant : 1 Recessive\`.

> 💡 **Exam Tip (${levelTag}):** Always show parental genotypes, gametes in circles, and a **Punnett square** in genetics questions.`
    };
  }

  // ── BIOLOGY: CIRCULATORY SYSTEM ────────────────────────────────────────────
  if (/\b(circulat\w*|heart|blood\s+vessels?|blood\s+groups?|arteries|artery|veins?|capillar\w*|haemoglobin|hemoglobin)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Human Circulatory System & Blood',
      answer: `## ❤️ The Human Circulatory System & Blood Groups ${levelNote}

**Function:** Transports oxygen, digested nutrients, hormones, and heat; removes CO₂ and urea; defends against infection.

### Double Circulation
- **Pulmonary circuit:** Right Ventricle → Pulmonary Artery → Lungs (oxygenation) → Pulmonary Vein → Left Atrium
- **Systemic circuit:** Left Ventricle → Aorta → Body tissues → Vena Cava → Right Atrium

### Blood Vessels
| Vessel | Wall | Valves | Direction |
|---|---|---|---|
| **Artery** | Thick, muscular & elastic | No (except aorta/pulmonary base) | Away from heart (high pressure) |
| **Vein** | Thin, wider lumen | Yes (prevent backflow) | Towards heart (low pressure) |
| **Capillary** | 1 cell thick | No | Site of exchange with tissues |

### Blood Groups (ABO System)
- **Group A** (A antigen, anti-B antibody) | **Group B** (B antigen, anti-A) | **Group AB** (universal recipient) | **Group O** (universal donor)

> 💡 **Exam Tip (${levelTag}):** The **pulmonary artery** is the only artery carrying deoxygenated blood, and the **pulmonary vein** is the only vein carrying oxygenated blood.`
    };
  }

  // ── BIOLOGY: RESPIRATION ───────────────────────────────────────────────────
  if (/\b(respirat\w*|aerobic|anaerobic|glycolysis|krebs\s+cycle)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Respiration',
      answer: `## 💨 Cellular Respiration ${levelNote}

**Definition:** Respiration is the enzyme-controlled breakdown of glucose inside living cells to release usable energy (**ATP**).

### Aerobic Respiration (With Oxygen)
\`C₆H₁₂O₆ + 6O₂ → 6CO₂ + 6H₂O + 38 ATP\`
1. **Glycolysis** (Cytoplasm) → 2 Pyruvate + 2 ATP
2. **Link Reaction & Krebs Cycle** (Mitochondrial matrix) → CO₂ + NADH/FADH₂
3. **Oxidative Phosphorylation** (Cristae) → ~34 ATP

### Anaerobic Respiration (Without Oxygen)
- **In animals:** \`Glucose → Lactic acid + 2 ATP\` *(causes muscle cramp/oxygen debt)*
- **In yeast/plants:** \`Glucose → Ethanol + CO₂ + 2 ATP\` *(fermentation)*

> 💡 **Exam Tip (${levelTag}):** Never confuse **breathing** (gaseous exchange) with **respiration** (chemical release of ATP inside cells).`
    };
  }

  // ── CHEMISTRY: CHEMICAL BONDING ────────────────────────────────────────────
  if (/\b(chemical\s+bond\w*|ionic\s+bond\w*|covalent\s+bond\w*|metallic\s+bond\w*)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Ionic & Covalent Chemical Bonding',
      answer: `## ⚛️ Ionic and Covalent Chemical Bonding ${levelNote}

Atoms bond to achieve a stable full outer electron shell (octet/duplet).

| Feature | Ionic (Electrovalent) Bonding | Covalent Bonding |
|---|---|---|
| **How it forms** | **Transfer** of electrons from a metal to a non-metal | **Sharing** of electron pairs between non-metals |
| **Particles formed** | Positive cations & negative anions (held by electrostatic attraction) | Neutral molecules |
| **Melting/Boiling point** | High (strong giant ionic lattice) | Usually low (weak intermolecular forces, except giant structures like diamond) |
| **Electrical conductivity** | Conducts when **molten or dissolved** in water | Does not conduct electricity (no free ions) |
| **Examples** | Sodium chloride (\`NaCl\`), Magnesium oxide (\`MgO\`) | Water (\`H₂O\`), Methane (\`CH₄\`), Carbon dioxide (\`CO₂\`) |

> 💡 **Exam Tip (${levelTag}):** When drawing dot-and-cross diagrams, show **brackets and charges** (\`[Na]⁺ [Cl]⁻\`) for ionic bonds, and **overlapping circles** for covalent bonds.`
    };
  }

  // ── CHEMISTRY: HABER PROCESS & LE CHATELIER ────────────────────────────────
  if (/\b(haber\s+process|le\s+chatelier|ammonia\s+production|dynamic\s+equilibrium)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Haber Process & Le Chatelier’s Principle',
      answer: `## ⚗️ The Haber Process & Le Chatelier's Principle ${levelNote}

**Le Chatelier's Principle:** If a system at dynamic equilibrium is subjected to a change in temperature, pressure, or concentration, the equilibrium shifts to oppose that change.

### The Haber Process (Industrial Ammonia Production)
\`N₂(g) + 3H₂(g) ⇌ 2NH₃(g)    ΔH = -92 kJ/mol (exothermic)\`

| Condition | Choice | Explanation (Le Chatelier & Kinetics) |
|---|---|---|
| **Temperature** | **450 °C** (compromise) | Forward reaction is exothermic, so low temp favours NH₃, but too low makes the rate too slow |
| **Pressure** | **200 atm** | 4 moles of gas on left → 2 moles on right; high pressure shifts equilibrium right toward NH₃ |
| **Catalyst** | **Finely divided Iron (Fe)** | Speeds up both forward and reverse reactions equally to reach equilibrium faster |

> 💡 **Exam Tip (${levelTag}):** Remember a catalyst increases the **rate** of reaching equilibrium, **not** the equilibrium yield.`
    };
  }

  // ── CHEMISTRY: PERIODIC TABLE & ATOMIC STRUCTURE ───────────────────────────
  if (/\b(periodic\s+table|atomic\s+structure|atomic\s+number|mass\s+number|valency|electron\s+config\w*)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Periodic Table & Atomic Structure',
      answer: `## ⚗️ The Periodic Table & Atomic Structure ${levelNote}

- **Protons (+)** in nucleus = Atomic number (\`Z\`)
- **Neutrons (0)** in nucleus = Mass number (\`A\`) − Atomic number (\`Z\`)
- **Electrons (−)** orbit in shells (e.g. Sodium \`Z = 11\` → \`2, 8, 1\`; Chlorine \`Z = 17\` → \`2, 8, 7\`)

### Key Groups
- **Group I (Alkali Metals — Li, Na, K):** Very reactive metals; react with water to form alkaline solutions + H₂ gas.
- **Group VII (Halogens — F, Cl, Br, I):** Reactive non-metals with valency 1; reactivity decreases down the group.
- **Group VIII / 0 (Noble Gases — He, Ne, Ar):** Full outer shells, chemically unreactive.

> 💡 **Exam Tip (${levelTag}):** Group number = number of outer-shell electrons; Period number = number of occupied electron shells.`
    };
  }

  // ── CHEMISTRY: ACIDS, BASES & SALTS ────────────────────────────────────────
  if (/\b(acids?|bases?|alkalis?|ph\s*(?:scale|value|level)?|neutralis\w*|salts?|indicators?|titrations?)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Acids, Bases & Neutralisation',
      answer: `## 🧪 Acids, Bases & Neutralisation ${levelNote}

- **Acid:** Proton (H⁺) donor; produces H⁺ ions in water; **pH < 7** (e.g. \`HCl\`, \`H₂SO₄\`, \`HNO₃\`).
- **Base:** Proton (H⁺) acceptor; soluble bases are **alkalis** producing OH⁻ ions; **pH > 7** (e.g. \`NaOH\`, \`KOH\`, \`NH₃\`).
- **Neutralisation:** \`Acid + Base → Salt + Water\` (e.g. \`HCl + NaOH → NaCl + H₂O\`).

### Common Indicators
| Indicator | Acid Colour | Alkali Colour |
|---|---|---|
| Litmus | Red | Blue |
| Phenolphthalein | Colourless | Pink |
| Methyl orange | Red/Pink | Yellow |

> 💡 **Exam Tip (${levelTag}):** In titration calculations, always convert volume from cm³ to dm³ (divide by 1000) before using \`moles = molarity × volume(dm³)\`.`
    };
  }

  // ── PHYSICS: NEWTON'S LAWS & MOTION ────────────────────────────────────────
  if (/\b(newton|newtons?|laws?\s+of\s+motion|momentum|impulse|kinematics|acceleration)\b/i.test(q)) {
    return {
      matched: true,
      topic: "Newton's Laws of Motion",
      answer: `## ⚡ Newton's Laws of Motion ${levelNote}

1. **First Law (Inertia):** An object remains at rest or moves at constant velocity unless acted upon by a resultant external force. *(Example: passengers lurch forward when a bus brakes suddenly.)*
2. **Second Law:** The rate of change of momentum is directly proportional to the applied resultant force: **\`F = ma\`** (Force in N, mass in kg, acceleration in m/s²).
3. **Third Law:** For every action force, there is an equal and opposite reaction force acting on different bodies. *(Example: rocket exhaust pushes down, rocket accelerates up.)*

### Equations of Uniformly Accelerated Motion
- \`v = u + at\`
- \`s = ut + ½at²\`
- \`v² = u² + 2as\`

> 💡 **Exam Tip (${levelTag}):** In UNEB Physics, use \`g = 10 m/s²\` unless \`9.8 m/s²\` is stated in the question, and always include SI units.`
    };
  }

  // ── PHYSICS: ELECTRICITY & ELECTROMAGNETIC INDUCTION ──────────────────────
  if (/\b(electromagnetic\s+induction|faraday|lenz|transformer|generator|dynamo)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Electromagnetic Induction',
      answer: `## ⚡ Electromagnetic Induction ${levelNote}

**Definition:** Electromagnetic induction is the production of an induced electromotive force (e.m.f.) across a conductor whenever the magnetic flux linking it changes.

### Key Laws
1. **Faraday's Law:** The magnitude of the induced e.m.f. is directly proportional to the rate of change of magnetic flux linkage.
2. **Lenz's Law:** The direction of the induced current always opposes the change in magnetic flux producing it *(conservation of energy)*.

### Transformers
\`V_s / V_p = N_s / N_p\` (for an ideal transformer, \`V_p I_p = V_s I_s\`)
- **Step-up transformer:** \`N_s > N_p\` (increases voltage for long-distance transmission, reducing \`I²R\` heat losses).
- **Step-down transformer:** \`N_s < N_p\` (reduces voltage for safe domestic use).

> 💡 **Exam Tip (${levelTag}):** Transformers only work on **alternating current (a.c.)** because a changing magnetic field is required.`
    };
  }

  if (/\b(electric\w*|ohm'?s\s+law|circuits?|voltage|current|resistance|ampere)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Electricity & Circuits',
      answer: `## ⚡ Electricity & Circuits ${levelNote}

- **Ohm's Law:** At constant temperature, current through a metallic conductor is directly proportional to potential difference: **\`V = IR\`**.
- **Power:** \`P = IV = I²R = V²/R\` (Watts, W)
- **Charge:** \`Q = It\` (Coulombs, C)

### Series vs Parallel Circuits
| Property | Series | Parallel |
|---|---|---|
| Current | Same everywhere | Splits at junctions |
| Voltage | Shared across components | Same across each branch |
| Total Resistance | \`R_T = R₁ + R₂\` | \`1/R_T = 1/R₁ + 1/R₂\` |

> 💡 **Exam Tip (${levelTag}):** Ammeters have low resistance and connect in **series**; voltmeters have high resistance and connect in **parallel**.`
    };
  }

  // ── PHYSICS: WAVES, LIGHT, SOUND & QUANTUM ─────────────────────────────────
  if (/\b(quantum\s+mechanics|photoelectric\s+effect|planck|photon|work\s+function)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Photoelectric Effect & Quantum Physics',
      answer: `## ⚡ Quantum Mechanics & The Photoelectric Effect ${levelNote}

**Photoelectric Effect:** The emission of electrons from a clean metal surface when illuminated by electromagnetic radiation of frequency above a **threshold frequency (\`f₀\`)**.

### Einstein's Photoelectric Equation
\`hf = Φ + KE_max = hf₀ + ½mv_max²\`
- \`h\` = Planck's constant (\`6.63 × 10⁻³⁴ J·s\`)
- \`Φ = hf₀\` = Work function (minimum energy needed to eject an electron)

### Key Observations (Explained by Photon Theory, Not Wave Theory)
1. Electrons are emitted **instantaneously** if \`f ≥ f₀\`, regardless of intensity.
2. Increasing **frequency** increases maximum kinetic energy (\`KE_max\`) of emitted electrons.
3. Increasing **intensity** increases the **number** of electrons emitted per second (photoelectric current), provided \`f ≥ f₀\`.

> 💡 **Exam Tip (${levelTag}):** In UACE Physics, convert electron-volts (eV) to Joules by multiplying by \`1.6 × 10⁻¹⁹\` before solving for velocity or frequency.`
    };
  }

  if (/\b(waves?|wavelengths?|sound\s+waves?|refract\w*|reflect\w*|diffract\w*|snell|electromagnetic\s+spectrum)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Waves, Light & Sound',
      answer: `## 🌊 Waves, Light & Sound ${levelNote}

**Wave Equation:** \`v = fλ\` (where \`v\` = speed in m/s, \`f\` = frequency in Hz, \`λ\` = wavelength in m).
- **Transverse waves** (e.g. light, water): vibrations perpendicular to travel direction.
- **Longitudinal waves** (e.g. sound): vibrations parallel to travel direction; cannot travel through a vacuum.
- **Snell's Law:** \`n₁ sin θ₁ = n₂ sin θ₂\`

> 💡 **Exam Tip (${levelTag}):** Remember the EM spectrum order from longest wavelength to shortest: Radio → Microwave → Infrared → Visible → UV → X-rays → Gamma.`
    };
  }

  // ── HISTORY & UGANDA/WORLD HISTORY ─────────────────────────────────────────
  if (/\b(first\s+world\s+war|world\s+war\s*(?:1|i)|ww1|wwi)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Causes of the First World War (1914–1918)',
      answer: `## 📜 Causes of the First World War (1914–1918) ${levelNote}

Historians summarise the long-term causes with **MAIN**, plus the immediate trigger:

1. **Militarism & Arms Race:** Britain and Germany competed intensely to build dreadnought battleships and massive standing armies.
2. **Alliances:** Europe split into two rival armed camps — the **Triple Entente** (Britain, France, Russia) and the **Triple Alliance** (Germany, Austria-Hungary, Italy).
3. **Imperialism:** Rivalry over African and Asian colonies (e.g. Moroccan Crises of 1905 & 1911) heightened tension.
4. **Nationalism:** Balkan nationalism ("powder keg of Europe") threatened Austria-Hungary; Serbia sought union with Slavic peoples.
5. **Immediate Trigger (28 June 1914):** Assassination of Archduke **Franz Ferdinand** of Austria-Hungary in Sarajevo by **Gavrilo Princip** (Black Hand) led Austria-Hungary to declare war on Serbia, triggering the alliance system.

> 💡 **Exam Tip (${levelTag}):** Distinguish clearly between **long-term causes** (alliances, arms race, imperialism, nationalism) and the **immediate cause** (Sarajevo assassination).`
    };
  }

  if (/\b(history|uganda\s+agreement|independence|pre-?colonial|buganda|bunyoro|idi\s+amin|obote|museveni|nationalism|pan-?african\w*|world\s+war|colonial\w*)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'History Essay & Uganda History',
      answer: `## 📜 History ${levelNote}

### Key Milestones in Uganda's History
| Year | Milestone |
|---|---|
| Pre-colonial | Organised kingdoms (Buganda, Bunyoro, Ankole, Toro) and chieftaincies |
| 1894 | Uganda declared a British Protectorate |
| 1900 | Buganda Agreement signed |
| **9 Oct 1962** | **Uganda gains Independence** (Apollo Milton Obote as Prime Minister; Sir Edward Mutesa II as President in 1963) |
| 1971–1979 | Idi Amin's military regime; ousted in 1979 |
| 1986 | NRM led by Yoweri Museveni takes power |

### How to Write a Grade-A History Essay
1. **Introduction:** Define key terms and state the time period/context directly.
2. **Body Paragraphs (PEEL):** Point → Explanation → Specific Evidence (dates, names, places) → Link back to the question.
3. **Balance:** Address both sides if asked *"To what extent..."* or *"Assess..."*.
4. **Conclusion:** Give a clear summary judgement without introducing new points.

> 💡 **Exam Tip (${levelTag}):** Avoid vague storytelling—UNEB examiners award marks for **distinct, well-explained points** backed by names, dates, and outcomes.`
    };
  }

  // ── GEOGRAPHY: UGANDA PHYSICAL FEATURES, DEFORESTATION, SOIL EROSION ───────
  if (/\b(deforestation|afforestation|reforestation)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Deforestation in Uganda',
      answer: `## 🌳 Deforestation in Uganda ${levelNote}

**Definition:** Deforestation is the large-scale clearing or destruction of natural forests (such as Mabira, Budongo, and Bugoma) faster than they are replaced.

### Main Causes in Uganda
- Demand for **charcoal and firewood** (primary cooking energy)
- Clearing land for **agriculture** and settlement due to rapid population growth
- Commercial **logging/timber** harvesting and brick-making

### Effects
1. **Soil erosion & landslides** (e.g. Mt. Elgon / Bududa) due to loss of tree roots
2. **Climate disruption** — reduced rainfall reliability, prolonged droughts, higher local temperatures
3. **Loss of biodiversity** — destruction of habitats for chimpanzees, birds, and medicinal plants
4. **Silting of lakes and rivers** from washed-away topsoil

### Solutions
- Afforestation & re-afforestation (NFA tree-planting campaigns)
- Promoting energy-saving stoves, biogas, and solar/hydro electricity
- Enforcing forest reserve laws and agroforestry

> 💡 **Exam Tip (${levelTag}):** Cite real Ugandan examples (**Mabira Forest**, **Budongo Forest**, **Mt. Elgon**) to score full marks.`
    };
  }

  if (/\b(physical\s+features|uganda\s+geography|rift\s+valley|rwenzori|mount\s+elgon|lake\s+victoria|river\s+nile|soil\s+erosion|climate\s+of\s+uganda)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Geography of Uganda',
      answer: `## 🌍 Geography & Physical Features of Uganda ${levelNote}

### Major Physical Features of Uganda
1. **Plateau:** Covers most of central Uganda (~1,000–1,400 m above sea level).
2. **Mountains:**
   - **Mt. Rwenzori** (Block/Horst mountain on DRC border — Margherita Peak, 5,109 m, snow-capped)
   - **Mt. Elgon** (Volcanic mountain in Eastern Uganda — 4,321 m)
   - **Mufumbiro Ranges** (Volcanic mountains in South-West)
3. **Western Rift Valley:** Contains Lakes Albert, Edward, and George.
4. **Drainage:** Lake Victoria (largest freshwater lake in Africa), Lake Kyoga, and the **River Nile** (flows north from Jinja to South Sudan).

### Soil Erosion Prevention
- Terracing (on steep slopes like Kigezi), contour ploughing, mulching, strip cropping, and afforestation.

> 💡 **Exam Tip (${levelTag}):** Whenever asked about Uganda's physical features, distinguish between **block/fault** formation (Rwenzori) and **volcanic** formation (Elgon).`
    };
  }

  // ── ECONOMICS & ENTREPRENEURSHIP ──────────────────────────────────────────
  if (/\b(supply\s+and\s+demand|perfect\s+competition|monopoly|oligopoly|inflation|economics?|elasticity|entrepreneur\w*)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Economics',
      answer: `## 💰 Economics ${levelNote}

### Demand & Supply
- **Law of Demand:** Other factors constant (*ceteris paribus*), as price rises, quantity demanded falls.
- **Law of Supply:** Other factors constant, as price rises, quantity supplied increases.
- **Equilibrium:** Price where \`Quantity Demanded = Quantity Supplied\`.
- *Uganda Example:* During dry seasons, tomato/matooke supply drops in Kampala markets, shifting supply left and raising prices.

### Perfect Competition (Market Structure)
1. **Many buyers and sellers** — each firm is a **price taker**
2. **Homogeneous (identical) products** (e.g. agricultural produce like maize or beans in rural markets)
3. **Free entry and exit** in the long run (so firms earn only **normal profits** in the long run)
4. **Perfect knowledge** of market prices and no transport costs

> 💡 **Exam Tip (${levelTag}):** Draw clearly labelled **Price vs Quantity** diagrams (showing \`D\`, \`S\`, equilibrium \`Pe\`, \`Qe\`) — diagrams carry high marks in UNEB Economics.`
    };
  }

  // ── ICT / COMPUTER SCIENCE ────────────────────────────────────────────────
  if (/\b(computer\s+studies|computer\s+science|hardware|software|cpu|ram|rom|algorithms?|spreadsheets?|databases?|networks?)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'ICT & Computer Science',
      answer: `## 💻 ICT & Computer Science ${levelNote}

- **Hardware:** Physical parts (Input: keyboard/mouse; Processing: CPU; Storage: RAM/ROM/SSD; Output: monitor/printer).
- **RAM vs ROM:** **RAM** is volatile working memory (lost when power is off); **ROM** is non-volatile permanent memory storing boot firmware.
- **Software:** **System software** (OS like Windows/Linux, drivers) vs **Application software** (word processors, spreadsheets, browsers).
- **Networks:** **LAN** (local building/school) vs **WAN** (across cities/countries, e.g. the Internet).

> 💡 **Exam Tip (${levelTag}):** Always contrast RAM vs ROM and give concrete examples of input, output, and storage devices.`
    };
  }

  // ── CITIZENSHIP & LIFE SKILLS ──────────────────────────────────────────────
  if (/\b(good\s+citizen|duties\s+of\s+a\s+citizen|citizenship|human\s+rights|life\s+skills)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'Citizenship & Duties in Uganda',
      answer: `## 🌟 Duties of a Good Citizen in Uganda ${levelNote}

Under the **1995 Constitution of Uganda**, responsible citizens should:
1. **Obey national laws** and respect the Constitution.
2. **Pay taxes** honestly to fund roads, schools, and hospitals.
3. **Protect the environment** (plant trees, avoid littering and wetland destruction).
4. **Respect the rights and property of others** and live peacefully in the community.
5. **Participate in community work** (*Bulungi Bwansi* / cleaning) and vote in elections when eligible.
6. **Protect public property** and report crime or corruption.

> 💡 **Exam Tip (${levelTag}):** Give practical examples from your home, school, and local community in Uganda.`
    };
  }

  // ── UNEB MARKING TIPS ──────────────────────────────────────────────────────
  if (/\b(marking\s+scheme|exam\s+tips?|how\s+to\s+pass\s+uneb)\b/i.test(q)) {
    return {
      matched: true,
      topic: 'UNEB Marking Scheme Tips',
      answer: `## 💡 UNEB Examination & Marking Scheme Tips ${levelNote}

1. **Answer the exact command word:** *State/List* = brief points; *Describe* = give details/steps; *Explain* = give reasons/mechanisms (**"because..."**); *Compare/Distinguish* = contrast both items.
2. **Label diagrams neatly in pencil** with straight label lines that touch the structure.
3. **Show all calculation working** — UNEB awards **method marks (M)** even if the final arithmetic slips, and deducts marks for missing **units**.
4. **Use scientific/subject terms** accurately (e.g. *osmoregulation*, *active transport*, *electromagnetic induction*).

> 💡 **Exam Tip (${levelTag}):** Never leave a question completely blank—write relevant formulae, definitions, or labelled sketches to earn partial credit.`
    };
  }

  // ── DEFAULT (unmatched) ────────────────────────────────────────────────────
  return {
    matched: false,
    topic: core || raw,
    answer: `## 📚 AutoAssistant AI — ${levelNote}

I received your question: **"${raw}"**

I could not reach an external AI model or online reference for this specific query right now. Try:
- Adding a specific subject or keyword (e.g. *"Explain osmosis in Biology"*, *"Solve 3x - 4 = 11"*, *"What are the duties of a good citizen in Uganda?"*)
- Checking that an API key (\`GEMINI_API_KEY\`, \`OPENAI_API_KEY\`, or \`ANTHROPIC_API_KEY\`) is configured on the server for full open-ended AI answers.`
  };
}

// ==========================================
// 6. AUTOASSISTANT AI — MULTI-AGENT NCDC/UNEB ENGINE
// ==========================================

// ── NCDC Curriculum System Prompt Builder ───────────────────────────────────
function buildNCDCSystemPrompt(levelKey, levelLabel) {
  const examName = levelKey === 'primary' ? 'PLE (Primary Leaving Examinations)'
    : levelKey === 'alevel' ? 'UACE (Uganda Advanced Certificate of Education)'
    : 'UCE (Uganda Certificate of Education)';

  const curriculumContext = {
    primary: `Student level: Uganda Primary (P1–P7) preparing for ${examName}. Keep explanations simple, clear, and relatable with Uganda examples.`,
    olevel: `Student level: Uganda O-Level (S1–S4, NLSC) preparing for ${examName}. Provide clear step-by-step explanations and relevant Uganda/UNEB context.`,
    alevel: `Student level: Uganda A-Level (S5–S6) preparing for ${examName}. Provide rigorous, university-entrance depth, complete derivations, and UACE-level precision.`
  };

  const ctx = curriculumContext[levelKey] || curriculumContext.olevel;

  return `You are AutoAssistant AI, an accurate, helpful academic assistant for Alinda Digital Learners (Uganda NCDC / UNEB e-learning platform).
${ctx}

CORE RULES (HIGHEST PRIORITY):
1. Answer the user's EXACT question directly, accurately, and precisely. Never go off-topic or pad with unrelated material.
2. Match your response length and format to the user's input:
   - If the user greets you, asks a quick factual question, asks for a short definition, or asks a simple calculation, give a direct, concise, accurate answer without forcing a multi-section essay template.
   - If the user asks to explain a topic, solve a multi-step problem, or prepare for an exam, structure the response cleanly with Markdown headings (e.g. Overview, Step-by-Step Explanation / Working, Key Definitions, Example, and UNEB ${examName} Tips where relevant).
   - If the user asks a follow-up question, use the conversation history and answer only what they asked.
3. For maths and sciences, verify every step of your arithmetic and equations before answering. Write formulas cleanly using readable Unicode symbols (×, ÷, ², ³, √, ±, ≤, ≥, →, ⇒, π, θ) or clean inline code/expressions rather than raw messy LaTeX when possible.
4. Stay strictly factual and relevant to the user's prompt.`;
}

// Sanitize conversation history from client
function sanitizeHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];
  return rawHistory
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim().length > 0)
    .slice(-8)
    .map(m => ({ role: m.role, text: m.text.trim().slice(0, 3000) }));
}

// ── Multi-Agent Cascade Request ──────────────────────────────────────────────
async function queryGemini(model, tool, systemPrompt, question, apiKey, history = []) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const contents = [
    ...history.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }]
    })),
    { role: 'user', parts: [{ text: question }] }
  ];

  const body = {
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents,
    generationConfig: { temperature: 0.2, maxOutputTokens: 3500, topP: 0.9 }
  };
  if (tool) body.tools = [tool];

  const r = await axios.post(url, body, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 45000
  });

  const cand = r.data && r.data.candidates && r.data.candidates[0];
  const parts = cand && cand.content && cand.content.parts;
  const text = parts ? parts.filter(p => p.text).map(p => p.text).join('\n').trim() : '';
  if (!text) throw new Error('Empty Gemini response');

  const gMeta = (cand && cand.groundingMetadata) || {};
  const seen = {};
  const sources = (gMeta.groundingChunks || [])
    .filter(c => c.web && c.web.uri && !seen[c.web.uri] && (seen[c.web.uri] = true))
    .map(c => {
      let dom = c.web.uri;
      try { dom = new URL(c.web.uri).hostname.replace('www.', ''); } catch (_) {}
      return { title: c.web.title || dom, url: c.web.uri, domain: dom };
    }).slice(0, 6);

  return { text, sources, queries: gMeta.webSearchQueries || [], webGrounded: tool !== null && sources.length > 0 };
}

async function queryOpenAI(model, systemPrompt, question, apiKey, history = []) {
  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.map(m => ({ role: m.role, content: m.text })),
    { role: 'user', content: question }
  ];

  const r = await axios.post('https://api.openai.com/v1/chat/completions', {
    model,
    messages,
    temperature: 0.2,
    max_tokens: 3500
  }, {
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    timeout: 40000
  });

  const text = (r.data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('Empty OpenAI response');
  return { text, sources: [], queries: [], webGrounded: false };
}

async function queryClaude(model, systemPrompt, question, apiKey, history = []) {
  const messages = [
    ...history.map(m => ({ role: m.role, content: m.text })),
    { role: 'user', content: question }
  ];

  const r = await axios.post('https://api.anthropic.com/v1/messages', {
    model,
    max_tokens: 3500,
    temperature: 0.2,
    system: systemPrompt,
    messages
  }, {
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json'
    },
    timeout: 40000
  });

  const text = (r.data?.content?.[0]?.text || '').trim();
  if (!text) throw new Error('Empty Claude response');
  return { text, sources: [], queries: [], webGrounded: false };
}

router.post('/ai/research', verifyToken, async (req, res) => {
  const { query, levelKey, agent, history } = req.body;
  const cleanQuery = (query || '').trim();

  if (!cleanQuery) {
    return res.status(400).json({ message: 'Please enter a valid question.' });
  }

  const GEMINI_KEY  = process.env.GEMINI_API_KEY;
  const OPENAI_KEY  = process.env.OPENAI_API_KEY;
  const CLAUDE_KEY  = process.env.ANTHROPIC_API_KEY;

  const userLevel = req.user?.level || '';
  const resolvedKey = levelKey || (
    /^p\d|primary/i.test(userLevel) ? 'primary' :
    /^s[56]|a.level/i.test(userLevel) ? 'alevel' : 'olevel'
  );

  const levelLabels = { primary: 'Primary (PLE)', olevel: 'O-Level (UCE)', alevel: 'A-Level (UACE)' };
  const lvlLabel = (levelLabels[resolvedKey] || 'O-Level (UCE)') + (userLevel ? ' · ' + userLevel : '');
  const chatHistory = sanitizeHistory(history);

  const sysPrompt = buildNCDCSystemPrompt(resolvedKey, lvlLabel);

  // 1. Build all possible agent targets (including non-grounded Gemini fallback in case search tool fails)
  const allAgents = {
    gemini: {
      name: 'Gemini 2.5 Flash',
      icon: 'gemini',
      fn: async () => {
        try {
          return await queryGemini('gemini-2.5-flash', { google_search: {} }, sysPrompt, cleanQuery, GEMINI_KEY, chatHistory);
        } catch (err) {
          console.warn('[AutoAssistant] Gemini search-grounded failed, retrying plain Gemini 2.5 Flash:', err.message);
          return await queryGemini('gemini-2.5-flash', null, sysPrompt, cleanQuery, GEMINI_KEY, chatHistory);
        }
      }
    },
    geminiBackup: {
      name: 'Gemini 2.0 Flash',
      icon: 'gemini',
      fn: () => queryGemini('gemini-2.0-flash', null, sysPrompt, cleanQuery, GEMINI_KEY, chatHistory)
    },
    openai: {
      name: 'GPT-4o (ChatGPT)',
      icon: 'openai',
      fn: () => queryOpenAI('gpt-4o', sysPrompt, cleanQuery, OPENAI_KEY, chatHistory)
    },
    openaiBackup: {
      name: 'GPT-4o Mini',
      icon: 'openai',
      fn: () => queryOpenAI('gpt-4o-mini', sysPrompt, cleanQuery, OPENAI_KEY, chatHistory)
    },
    claude: {
      name: 'Claude 3.5 Haiku',
      icon: 'claude',
      fn: async () => {
        try {
          return await queryClaude('claude-3-5-haiku-latest', sysPrompt, cleanQuery, CLAUDE_KEY, chatHistory);
        } catch (_) {
          return await queryClaude('claude-3-haiku-20240307', sysPrompt, cleanQuery, CLAUDE_KEY, chatHistory);
        }
      }
    },
    copilot: {
      name: 'Copilot (Web Grounded)',
      icon: 'copilot',
      fn: async () => {
        const webResults = await searchWeb(cleanQuery);
        const groundedPrompt = webResults.length > 0
          ? `${cleanQuery}\n\nWeb search context (use only if relevant):\n${webResults.slice(0, 4).map(w => `- ${w.title}: ${w.snippet} (${w.url})`).join('\n')}`
          : cleanQuery;
        const result = GEMINI_KEY
          ? await queryGemini('gemini-2.5-flash', null, sysPrompt, groundedPrompt, GEMINI_KEY, chatHistory)
          : await queryOpenAI('gpt-4o-mini', sysPrompt, groundedPrompt, OPENAI_KEY, chatHistory);
        const sources = webResults.slice(0, 5).map(w => {
          let dom = w.url;
          try { dom = new URL(w.url).hostname.replace('www.', ''); } catch (_) {}
          return { title: w.title, url: w.url, domain: dom };
        }).filter(s => s.url);
        return { text: result.text, sources, queries: [cleanQuery], webGrounded: sources.length > 0 };
      }
    }
  };

  // Determine prioritised agents list based on selection
  const priorityList = [];
  const selected = (agent || 'auto').toLowerCase();

  if (selected === 'gemini') {
    if (GEMINI_KEY) { priorityList.push(allAgents.gemini, allAgents.geminiBackup); }
  } else if (selected === 'openai' || selected === 'chatgpt') {
    if (OPENAI_KEY) { priorityList.push(allAgents.openai, allAgents.openaiBackup); }
  } else if (selected === 'claude') {
    if (CLAUDE_KEY) { priorityList.push(allAgents.claude); }
  } else if (selected === 'copilot') {
    if (GEMINI_KEY || OPENAI_KEY) { priorityList.push(allAgents.copilot); }
  }

  // Add remaining fallback options in default order
  const defaultOrder = ['gemini', 'openai', 'claude', 'geminiBackup', 'openaiBackup', 'copilot'];
  defaultOrder.forEach(key => {
    const act = allAgents[key];
    if (act && !priorityList.some(p => p.name === act.name)) {
      if (key.startsWith('gemini')) {
        if (GEMINI_KEY) priorityList.push(act);
      } else if (key.startsWith('openai')) {
        if (OPENAI_KEY) priorityList.push(act);
      } else if (key === 'claude') {
        if (CLAUDE_KEY) priorityList.push(act);
      } else if (key === 'copilot') {
        if (GEMINI_KEY || OPENAI_KEY) priorityList.push(act);
      }
    }
  });

  // Try each agent in our prioritized cascade
  for (const act of priorityList) {
    try {
      console.log(`[AutoAssistant] Trying ${act.name} (Selected: ${selected}) for: "${cleanQuery.slice(0, 60)}"`);
      const result = await act.fn();
      console.log(`[AutoAssistant] ${act.name} OK — ${result.text.length} chars | ${result.sources.length} sources`);

      return res.json({
        answer: result.text,
        agent: act.name,
        agentIcon: act.icon,
        source: act.icon,
        level: lvlLabel,
        levelKey: resolvedKey,
        webSources: result.sources,
        searchQueries: result.queries,
        webGrounded: result.webGrounded
      });
    } catch (err) {
      const errMsg = (err.response && err.response.data && JSON.stringify(err.response.data).slice(0, 200)) || err.message;
      console.error(`[AutoAssistant] ${act.name} failed: ${errMsg}`);
    }
  }

  // ── FALLBACK ENGINE: Exact Math Solver + Word-Boundary Knowledge + Live Search ──
  console.log('[AutoAssistant] Cloud LLM unavailable or unconfigured. Using Academic Research Fallback...');
  try {
    // 1. Exact Math Solver first
    const mathResult = solveMathQuery(cleanQuery);
    if (mathResult) {
      return res.json({
        answer: mathResult.answer,
        agent: 'Math & Academic Engine',
        agentIcon: 'local',
        source: 'local',
        level: lvlLabel,
        levelKey: resolvedKey,
        webSources: [],
        searchQueries: [],
        webGrounded: false
      });
    }

    // 2. Built-in NCDC knowledge check
    const builtInResult = builtInAcademicEngine(cleanQuery, resolvedKey, userLevel);

    // 3. Conversational greetings return immediately without slow web lookups
    if (builtInResult.isConversational) {
      return res.json({
        answer: builtInResult.answer,
        agent: 'AutoAssistant Engine',
        agentIcon: 'local',
        source: 'local',
        level: lvlLabel,
        levelKey: resolvedKey,
        webSources: [],
        searchQueries: [],
        webGrounded: false
      });
    }

    // 4. Fetch live Wikipedia + DuckDuckGo references in parallel to ensure precise, relevant answers
    const [wikiData, webData] = await Promise.all([
      fetchWikipediaKnowledge(cleanQuery),
      builtInResult.matched ? Promise.resolve([]) : searchWeb(extractSearchSubject(cleanQuery))
    ]);

    const finalAnswer = formatSynthesizedAnswer(cleanQuery, builtInResult, wikiData, webData, resolvedKey, userLevel);

    const webSources = [];
    if (wikiData && wikiData.url && isRelevantReference(cleanQuery, wikiData.title, wikiData.extract)) {
      webSources.push({ title: `Wikipedia: ${wikiData.title}`, url: wikiData.url, domain: 'en.wikipedia.org' });
    }
    (webData || []).forEach(r => {
      if (r.url && webSources.length < 4 && isRelevantReference(cleanQuery, r.title, r.snippet)) {
        let dom = r.url;
        try { dom = new URL(r.url).hostname.replace('www.', ''); } catch (_) {}
        if (!webSources.some(s => s.url === r.url)) {
          webSources.push({ title: r.title || dom, url: r.url, domain: dom });
        }
      }
    });

    return res.json({
      answer: finalAnswer,
      agent: webSources.length > 0 ? 'Academic & Web Engine' : 'Local Academic Engine',
      agentIcon: 'local',
      source: 'local',
      level: lvlLabel,
      levelKey: resolvedKey,
      webSources,
      searchQueries: webSources.length > 0 ? [extractSearchSubject(cleanQuery)] : [],
      webGrounded: webSources.length > 0
    });
  } catch (fallbackErr) {
    console.error(`[AutoAssistant] Local fallback failed: ${fallbackErr.message}`);
    return res.status(503).json({ message: 'AutoAssistant is temporarily unavailable. Please try again in a moment.' });
  }
});
// ==========================================
// 7. PERFORMANCE REPORTS (UGANDA GRADING CALCULATIONS)
// ==========================================
router.get('/performance/report/:studentId', verifyToken, async (req, res) => {
  try {
    const student = await User.findById(req.params.studentId);
    if (!student) return res.status(404).json({ message: 'Student not found' });

    // Retrieve all submissions by this student
    const allSubs = await Submission.findAll({ studentId: req.params.studentId });
    const markedSubs = allSubs.filter(s => s.isMarked);

    // Retrieve all activities to map subjects
    const activities = await Activity.findAll({});
    const subjects = await Subject.findAll({});

    // Group scores by subject
    const subjectGrades = {};

    for (const sub of markedSubs) {
      const act = activities.find(a => a.id == sub.activityId);
      if (!act) continue;

      const subject = subjects.find(s => s.id == act.subjectId);
      if (!subject) continue;

      if (!subjectGrades[subject.name]) {
        subjectGrades[subject.name] = {
          subjectId: subject.id,
          subjectName: subject.name,
          className: subject.className,
          level: subject.level,
          scores: []
        };
      }
      subjectGrades[subject.name].scores.push(sub.score);
    }

    // Now calculate Uganda grade metrics per subject
    const reportData = Object.values(subjectGrades).map(subject => {
      const totalScore = subject.scores.reduce((a, b) => a + b, 0);
      const average = subject.scores.length > 0 ? (totalScore / subject.scores.length) : 0;
      
      let grade = '';
      let descriptor = '';
      let pointValue = 0;

      if (subject.level === 'Primary') {
        // Primary Grading PLE: Divisions & D1-U
        // average is standard 0-100 mark
        const avg = Math.round(average);
        if (avg >= 90) { grade = 'D1'; descriptor = 'Distinction 1'; pointValue = 1; }
        else if (avg >= 80) { grade = 'D2'; descriptor = 'Distinction 2'; pointValue = 2; }
        else if (avg >= 70) { grade = 'C3'; descriptor = 'Credit 3'; pointValue = 3; }
        else if (avg >= 60) { grade = 'C4'; descriptor = 'Credit 4'; pointValue = 4; }
        else if (avg >= 55) { grade = 'C5'; descriptor = 'Credit 5'; pointValue = 5; }
        else if (avg >= 50) { grade = 'C6'; descriptor = 'Credit 6'; pointValue = 6; }
        else if (avg >= 45) { grade = 'P7'; descriptor = 'Pass 7'; pointValue = 7; }
        else if (avg >= 40) { grade = 'P8'; descriptor = 'Pass 8'; pointValue = 8; }
        else { grade = 'F9'; descriptor = 'Fail 9'; pointValue = 9; }
      } 
      else if (subject.level === 'O-Level') {
        // NLSC Uganda (New Lower Secondary): Continuous Competency rating 1 to 3
        const avg = Math.round(average * 10) / 10;
        if (avg >= 2.5) { grade = '3 (Advanced)'; descriptor = 'Outstanding / Excellent'; pointValue = 3; }
        else if (avg >= 1.5) { grade = '2 (Achieving)'; descriptor = 'Intermediate / Achieving'; pointValue = 2; }
        else if (avg >= 0.5) { grade = '1 (Basic)'; descriptor = 'Basic / Beginning'; pointValue = 1; }
        else { grade = 'U (Unachieved)'; descriptor = 'Remedial Help Needed'; pointValue = 0; }
      } 
      else {
        // A-Level Uganda (UACE): Principal points scale A to F
        // average is standard 0-100 mark
        const avg = Math.round(average);
        if (avg >= 80) { grade = 'A'; descriptor = 'Excellent (Principal Pass)'; pointValue = 6; }
        else if (avg >= 70) { grade = 'B'; descriptor = 'Very Good (Principal Pass)'; pointValue = 5; }
        else if (avg >= 60) { grade = 'C'; descriptor = 'Good (Principal Pass)'; pointValue = 4; }
        else if (avg >= 50) { grade = 'D'; descriptor = 'Satisfactory (Principal Pass)'; pointValue = 3; }
        else if (avg >= 40) { grade = 'E'; descriptor = 'Pass (Principal Pass)'; pointValue = 2; }
        else if (avg >= 35) { grade = 'O'; descriptor = 'Subsidiary Pass'; pointValue = 1; }
        else { grade = 'F'; descriptor = 'Fail'; pointValue = 0; }
      }

      return {
        subjectName: subject.subjectName,
        className: subject.className,
        level: subject.level,
        activitiesCount: subject.scores.length,
        averageScore: Math.round(average * 100) / 100,
        grade,
        descriptor,
        pointValue
      };
    });

    // Compile Overall Performance Summary
    let totalPoints = reportData.reduce((acc, curr) => acc + curr.pointValue, 0);
    let summaryDescriptor = '';
    
    if (student.level && student.level.startsWith('P')) {
      // Primary: Calculate PLE division
      // Division is determined by summing point values of 4 core subjects
      const primaryCount = reportData.length;
      if (primaryCount >= 4) {
        if (totalPoints <= 12) summaryDescriptor = 'Division 1 (First Grade)';
        else if (totalPoints <= 24) summaryDescriptor = 'Division 2 (Second Grade)';
        else if (totalPoints <= 28) summaryDescriptor = 'Division 3 (Third Grade)';
        else if (totalPoints <= 32) summaryDescriptor = 'Division 4 (Fourth Grade)';
        else summaryDescriptor = 'Division U (Ungraded)';
      } else {
        summaryDescriptor = `PLE Progressing (Registered: ${primaryCount}/4 subjects)`;
      }
    } else if (student.level && (student.level.startsWith('S1') || student.level.startsWith('S2') || student.level.startsWith('S3') || student.level.startsWith('S4'))) {
      // O-Level NLSC: Competency Average Summary
      const averageCompetency = reportData.length > 0 ? (totalPoints / reportData.length) : 0;
      summaryDescriptor = `O-Level average competency: ${Math.round(averageCompetency * 10) / 10} / 3.0`;
    } else {
      // A-Level: Sum principal points (max 20 points: e.g. 3 subjects * 6 = 18 + General paper/Sub ICT)
      summaryDescriptor = `A-Level aggregate points: ${totalPoints} Points`;
    }

    res.json({
      studentName: student.name,
      level: student.level,
      summaryDescriptor,
      subjects: reportData
    });
  } catch (err) {
    res.status(500).json({ message: 'Performance calculation failed', error: err.message });
  }
});

// ==========================================
module.exports = router;
