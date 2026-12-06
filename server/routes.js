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
    } else if (
      normalized.includes('contact') ||
      normalized.includes('phone') ||
      normalized.includes('call') ||
      normalized.includes('whatsapp') ||
      normalized.includes('number')
    ) {
      return res.json({ reply: "You can reach our official contact / WhatsApp line at +256 751 870051 or email info@alindadigital.ug." });
    } else if (normalized.includes('subject') || normalized.includes('class')) {
      return res.json({ reply: "We support P1-P7 Primary curriculum, S1-S4 O-Level (following the new Ugandan Competency-Based NLSC), and S5-S6 A-Level principal/subsidiary combinations." });
    }

    res.json({ reply: "Webale! Thank you for your question. I couldn't match a quick answer for that. You can type 'contacts' to reach a real representative, or register and login to ask our AutoAssistant AI." });
  } catch (err) {
    res.status(500).json({ message: 'Chatbot match error' });
  }
});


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

// ==========================================
// 6. AUTOASSISTANT AI — MULTI-AGENT NCDC/UNEB ENGINE
// (Powered by Gemini, OpenAI, Copilot & Claude — no Wikipedia scraping)
// ==========================================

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

// Sanitize conversation history and enforce strict alternating user/assistant turns
function sanitizeHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];
  const cleaned = rawHistory
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim().length > 0)
    .slice(-8)
    .map(m => ({ role: m.role, text: m.text.trim().slice(0, 2000) }));

  // Drop leading assistant messages and merge consecutive same-role messages (required by Gemini)
  const alternating = [];
  for (const msg of cleaned) {
    if (alternating.length === 0 && msg.role !== 'user') continue;
    const prev = alternating[alternating.length - 1];
    if (prev && prev.role === msg.role) {
      prev.text = `${prev.text}\n\n${msg.text}`;
    } else {
      alternating.push({ ...msg });
    }
  }
  // Ensure the history ends with 'assistant' so the new 'user' turn alternates cleanly
  if (alternating.length > 0 && alternating[alternating.length - 1].role === 'user') {
    alternating.pop();
  }
  return alternating;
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
  // Filter out Gemini thinking tokens (p.thought === true) so internal reasoning is never returned
  const text = parts ? parts.filter(p => p.text && !p.thought).map(p => p.text).join('\n').trim() : '';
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

const GEMINI_DEFAULT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3.5-flash'
];
let cachedGeminiModels = null;
let cachedGeminiModelsAt = 0;

async function discoverGeminiFlashModels(apiKey) {
  if (cachedGeminiModels && Date.now() - cachedGeminiModelsAt < 30 * 60 * 1000) {
    return cachedGeminiModels;
  }
  try {
    const r = await axios.get(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`, { timeout: 8000 });
    const models = (r.data?.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => (m.name || '').replace(/^models\//, ''))
      .filter(name => /^gemini/i.test(name) && !/embedding|imagen|veo|tts|audio|live|aqa/i.test(name));
    // Prefer flash / lite models newest-first
    models.sort((a, b) => {
      const score = n => (/flash/i.test(n) ? 10 : 0) + (/3\.5|3\.0|3-/i.test(n) ? 5 : /2\.5/i.test(n) ? 3 : 0);
      return score(b) - score(a);
    });
    cachedGeminiModels = models;
    cachedGeminiModelsAt = Date.now();
    return models;
  } catch (_) {
    return [];
  }
}

async function queryGeminiWithFallback(systemPrompt, question, apiKey, history = [], useSearch = true) {
  const tried = new Set();
  let lastErr = null;

  const isKeyOrQuotaFatal = (err) => {
    const status = err.response?.status;
    const msg = (err.response?.data?.error?.message || err.message || '').toLowerCase();
    return status === 401 || status === 403 || msg.includes('api key not valid') || msg.includes('api_key_invalid');
  };

  const tryModels = async (modelsList) => {
    for (const model of modelsList) {
      if (tried.has(model)) continue;
      tried.add(model);
      if (useSearch) {
        try {
          return await queryGemini(model, { google_search: {} }, systemPrompt, question, apiKey, history);
        } catch (err) {
          lastErr = err;
          console.warn(`[AutoAssistant] ${model} (search) failed:`, err.response?.data?.error?.message || err.message);
          if (isKeyOrQuotaFatal(err)) return null;
        }
      }
      try {
        return await queryGemini(model, null, systemPrompt, question, apiKey, history);
      } catch (err) {
        lastErr = err;
        console.warn(`[AutoAssistant] ${model} failed:`, err.response?.data?.error?.message || err.message);
        if (isKeyOrQuotaFatal(err)) return null;
      }
    }
    return null;
  };

  const primaryRes = await tryModels(GEMINI_DEFAULT_MODELS);
  if (primaryRes) return primaryRes;
  if (lastErr && isKeyOrQuotaFatal(lastErr)) throw lastErr;

  // Auto-discover available Gemini models for this API key if hardcoded defaults are deprecated
  const discovered = await discoverGeminiFlashModels(apiKey);
  if (discovered.length > 0) {
    const discoveredRes = await tryModels(discovered);
    if (discoveredRes) return discoveredRes;
  }

  throw lastErr || new Error('All Gemini models failed');
}

router.post('/ai/research', verifyToken, async (req, res) => {
  const { query, levelKey, agent, history } = req.body;
  const cleanQuery = (query || '').trim();

  if (!cleanQuery) {
    return res.status(400).json({ message: 'Please enter a valid question.' });
  }

  const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
  const OPENAI_KEY = (process.env.OPENAI_API_KEY || '').trim();
  const CLAUDE_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();

  const userLevel = req.user?.level || '';
  const resolvedKey = levelKey || (
    /^p\d|primary/i.test(userLevel) ? 'primary' :
    /^s[56]|a.level/i.test(userLevel) ? 'alevel' : 'olevel'
  );

  const levelLabels = { primary: 'Primary (PLE)', olevel: 'O-Level (UCE)', alevel: 'A-Level (UACE)' };
  const lvlLabel = (levelLabels[resolvedKey] || 'O-Level (UCE)') + (userLevel ? ' · ' + userLevel : '');
  const chatHistory = sanitizeHistory(history);

  const sysPrompt = buildNCDCSystemPrompt(resolvedKey, lvlLabel);

  const allAgents = {
    gemini: {
      name: 'Gemini AI',
      icon: 'gemini',
      fn: () => queryGeminiWithFallback(sysPrompt, cleanQuery, GEMINI_KEY, chatHistory, true)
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
    copilot: {
      name: 'Copilot AI',
      icon: 'copilot',
      fn: async () => {
        if (GEMINI_KEY) {
          try {
            return await queryGeminiWithFallback(sysPrompt, cleanQuery, GEMINI_KEY, chatHistory, true);
          } catch (err) {
            if (!OPENAI_KEY) throw err;
          }
        }
        return await queryOpenAI('gpt-4o-mini', sysPrompt, cleanQuery, OPENAI_KEY, chatHistory);
      }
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
    }
  };

  const priorityList = [];
  const selected = (agent || 'auto').toLowerCase();

  if (selected === 'gemini') {
    if (GEMINI_KEY) priorityList.push(allAgents.gemini);
  } else if (selected === 'openai' || selected === 'chatgpt') {
    if (OPENAI_KEY) priorityList.push(allAgents.openai, allAgents.openaiBackup);
  } else if (selected === 'copilot') {
    if (GEMINI_KEY || OPENAI_KEY) priorityList.push(allAgents.copilot);
  } else if (selected === 'claude') {
    if (CLAUDE_KEY) priorityList.push(allAgents.claude);
  }

  const defaultOrder = ['gemini', 'openai', 'copilot', 'claude', 'openaiBackup'];
  defaultOrder.forEach(key => {
    const act = allAgents[key];
    if (act && !priorityList.some(p => p.name === act.name)) {
      if (key === 'gemini') {
        if (GEMINI_KEY) priorityList.push(act);
      } else if (key.startsWith('openai')) {
        if (OPENAI_KEY) priorityList.push(act);
      } else if (key === 'copilot') {
        if (GEMINI_KEY || OPENAI_KEY) priorityList.push(act);
      } else if (key === 'claude') {
        if (CLAUDE_KEY) priorityList.push(act);
      }
    }
  });

  if (priorityList.length === 0) {
    console.error('[AutoAssistant] No AI API key is configured in environment variables.');
    return res.status(503).json({
      message: 'Auto Assistant unavailable now, Please again later!'
    });
  }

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
      const apiMsg = err.response?.data?.error?.message || err.response?.data?.message || err.message;
      console.error(`[AutoAssistant] ${act.name} failed:`, apiMsg);
    }
  }

  return res.status(503).json({
    message: 'Auto Assistant unavailable now, Please again later!'
  });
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
