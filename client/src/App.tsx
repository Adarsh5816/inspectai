import { BrowserRouter, Routes, Route, Navigate, Link, useNavigate, useParams, useLocation } from 'react-router-dom';
import { useState, useEffect, useCallback, useRef } from 'react';
import * as API from './api';
import { DeploymentGuardian } from './DeploymentGuardian';
import { AdminPage } from './AdminPage';
import { saveDraft, loadDraft, clearDraft, saveOpenWindow, getOpenWindow, clearOpenWindow } from './draftStorage';
import AutocompleteInput from './AutocompleteInput';
import { renderAsync } from 'docx-preview';

// ============================================================
// Auth Context
// ============================================================
function useAuth() {
  const [user, setUser] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const token = localStorage.getItem('token');
    if (token) {
      API.getMe()
        .then(r => {
          setUser(r.data.user);
          if (r.data.user?.id) {
            localStorage.setItem('token', `token-${r.data.user.id}`);
          }
        })
        .catch(() => localStorage.removeItem('token'))
        .finally(() => setLoading(false));
    } else {
      setLoading(false);
    }
  }, []);

  const login = async (email: string, password: string) => {
    const r = await API.login(email, password);
    localStorage.setItem('token', r.data.token);
    setUser(r.data.user);
  };

  const logout = () => { localStorage.removeItem('token'); setUser(null); };
  return { user, loading, login, logout };
}

// ============================================================
// Login Page
// ============================================================
function LoginPage({ onLogin }: { onLogin: (e: string, p: string) => Promise<void> }) {
  const [email, setEmail] = useState('admin@inspectai.com');
  const [password, setPassword] = useState('admin123');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true); setError('');
    try {
      await onLogin(email, password);
    } catch (err: any) {
      const serverMsg = err?.response?.data?.error;
      if (serverMsg) {
        setError(serverMsg);
      } else if (!err?.response || err.response.status >= 502) {
        setError('Unable to reach server. Please ensure the backend service is running.');
      } else {
        setError('Invalid credentials');
      }
    }
    setLoading(false);
  };

  return (
    <div className="min-h-screen bg-slate-900 flex items-center justify-center">
      <div className="bg-white rounded-xl shadow-2xl p-8 w-full max-w-md">
        <div className="text-center mb-8">
          <h1 className="text-3xl font-bold text-slate-800">INSPECT<span className="text-blue-600">AI</span></h1>
          <p className="text-slate-500 mt-1">AI-Powered Inspection Report Automation</p>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Email</label>
            <input type="email" value={email} onChange={e => setEmail(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Password</label>
            <input type="password" value={password} onChange={e => setPassword(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500" />
          </div>
          {error && <p className="text-red-600 text-sm">{error}</p>}
          <button type="submit" disabled={loading} className="w-full bg-blue-600 text-white py-2 rounded-lg hover:bg-blue-700 font-medium disabled:opacity-50">
            {loading ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
}

// ============================================================
// Layout
// ============================================================
function Layout({ user, onLogout, children }: { user: any; onLogout: () => void; children: React.ReactNode }) {
  const location = useLocation();
  const navItems = [
    { path: '/', label: 'Dashboard', icon: '📊' },
    { path: '/projects', label: 'Projects', icon: '📁' },
    { path: '/inspections', label: 'Inspections', icon: '🔍' },
    { path: '/documents', label: 'Documents', icon: '📄' },
    { path: '/photos', label: 'Photos', icon: '📸' },
    { path: '/logs', label: 'Template Logs', icon: '📋' },
    ...(user?.role === 'ADMIN' || user?.role === 'MANAGER'
      ? [{ path: '/admin', label: user.role === 'ADMIN' ? 'Admin & Team' : 'Team Management', icon: '👥' }]
      : []),
  ];

  const roleBadge = user?.role === 'ADMIN'
    ? 'bg-purple-100 text-purple-800 border-purple-200'
    : user?.role === 'MANAGER'
    ? 'bg-blue-100 text-blue-800 border-blue-200'
    : user?.role === 'REPORT_ONLY'
    ? 'bg-amber-100 text-amber-800 border-amber-200'
    : 'bg-emerald-100 text-emerald-800 border-emerald-200';

  const roleLabel = user?.role === 'ADMIN'
    ? '👑 Admin'
    : user?.role === 'MANAGER'
    ? '👔 Manager'
    : user?.role === 'REPORT_ONLY'
    ? '⚡ Report Generator'
    : '👷 Field Staff';

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <DeploymentGuardian user={user} />
      <nav className="bg-white border-b border-slate-200 px-4 sm:px-6 py-2.5 sm:py-3 flex items-center justify-between shadow-sm sticky top-0 z-40">
        <div className="flex items-center gap-4 sm:gap-8">
          <Link to="/" className="text-xl font-black text-slate-800 tracking-tight">INSPECT<span className="text-blue-600">AI</span></Link>
          <div className="hidden md:flex gap-1">
            {navItems.map(item => (
              <Link key={item.path} to={item.path}
                className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors ${location.pathname === item.path || (item.path !== '/' && location.pathname.startsWith(item.path)) ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100'}`}>
                {item.icon} {item.label}
              </Link>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2 sm:gap-3">
          <div className="flex items-center gap-1.5 sm:gap-2">
            <span className={`px-2 py-0.5 rounded-full text-[11px] sm:text-xs font-bold border ${roleBadge}`}>
              {roleLabel}
            </span>
            <span className="text-xs sm:text-sm font-semibold text-slate-700 truncate max-w-[120px] sm:max-w-none">{user?.fullName}</span>
          </div>
          <button onClick={onLogout} className="text-xs font-semibold px-2 py-1 text-red-600 hover:bg-red-50 rounded-lg transition">Logout</button>
        </div>
      </nav>

      {/* Subscription & Ephemeral Notice for REPORT_ONLY users */}
      {user?.role === 'REPORT_ONLY' && (
        <div className="bg-amber-50 border-b border-amber-200 px-4 py-2 text-xs text-amber-900 flex items-center justify-between flex-wrap gap-2 shadow-2xs">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-bold flex items-center gap-1">⚡ Quick Report Workspace</span>
            <span className="text-amber-700">| Upload RFI/ITP & generate instant reports.</span>
            <span className="bg-amber-200 text-amber-900 text-[10px] font-extrabold px-2 py-0.5 rounded-full uppercase tracking-wider">
              5-Day Storage Retention
            </span>
            <span className="text-amber-700 hidden sm:inline">Files are held for 5 days after download before auto-purging to optimize space.</span>
          </div>
          {user?.subscriptionEndDate && (
            <div className="text-amber-950 font-medium text-[11px] bg-amber-100/80 px-2 py-0.5 rounded border border-amber-300">
              Subscription valid until: <span className="font-bold">{new Date(user.subscriptionEndDate).toLocaleDateString()}</span>
            </div>
          )}
        </div>
      )}

      {/* Main Content Area */}
      <main className="flex-1 p-3 sm:p-6 pb-20 md:pb-8 max-w-7xl w-full mx-auto">{children}</main>

      {/* Mobile Bottom Navigation Bar */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-slate-200 px-2 py-1 shadow-lg flex justify-around items-center">
        {navItems.map(item => {
          const isActive = location.pathname === item.path || (item.path !== '/' && location.pathname.startsWith(item.path));
          return (
            <Link
              key={item.path}
              to={item.path}
              className={`flex flex-col items-center justify-center py-1.5 px-2 rounded-lg text-[10px] font-semibold transition-all ${
                isActive ? 'text-blue-600 font-bold scale-105' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <span className="text-lg leading-none mb-0.5">{item.icon}</span>
              <span className="truncate max-w-[65px]">{item.label.split(' ')[0]}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

// ============================================================
// Dashboard Page
// ============================================================
function DashboardPage() {
  const [stats, setStats] = useState({ projects: 0, inspections: 0, documents: 0 });
  const [inspections, setInspections] = useState<any[]>([]);
  const [loadError, setLoadError] = useState('');

  const loadDashboard = () => {
    setLoadError('');
    Promise.allSettled([API.getProjects(), API.getInspections()]).then(([pRes, iRes]) => {
      const pCount = pRes.status === 'fulfilled' ? (pRes.value.data?.length || 0) : 0;
      const iList = iRes.status === 'fulfilled' ? (iRes.value.data || []) : [];
      setStats({ projects: pCount, inspections: iList.length, documents: 0 });
      setInspections(iList.slice(0, 5));
      if (pRes.status === 'rejected' || iRes.status === 'rejected') {
        const errObj: any = pRes.status === 'rejected' ? pRes.reason : (iRes as any).reason;
        setLoadError(errObj?.response?.data?.error || errObj?.message || 'Unable to load dashboard data from server.');
      }
    });
  };

  useEffect(() => {
    loadDashboard();
  }, []);

  return (
    <div>
      <h1 className="text-2xl font-bold text-slate-800 mb-6">Dashboard</h1>
      {loadError && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 flex items-center justify-between gap-2">
          <span>Server connection error: {loadError}</span>
          <button onClick={loadDashboard} className="px-3 py-1 bg-red-600 text-white rounded text-xs font-medium">Retry</button>
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
        <StatCard title="Projects" value={stats.projects} icon="📁" color="blue" />
        <StatCard title="Inspections" value={stats.inspections} icon="🔍" color="green" />
        <StatCard title="Today" value={new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })} icon="📅" color="purple" />
      </div>
      <div className="bg-white rounded-xl border border-slate-200 p-6">
        <h2 className="text-lg font-semibold text-slate-800 mb-4">Recent Inspections</h2>
        {inspections.length === 0 ? (
          <p className="text-slate-500">No inspections yet. <Link to="/inspections/new" className="text-blue-600 hover:underline">Create one</Link></p>
        ) : (
          <div className="space-y-3">
            {inspections.map((insp: any) => (
              <Link key={insp.id} to={`/inspections/${insp.id}`} className="block p-4 border border-slate-200 rounded-lg hover:border-blue-300 hover:bg-blue-50 transition-colors">
                <div className="flex justify-between items-center">
                  <div>
                    <span className="font-medium text-slate-800">{insp.reportNumber}</span>
                    <span className="ml-3 text-sm text-slate-500">{insp.inspectionType}</span>
                  </div>
                  <StatusBadge status={insp.status} />
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function StatCard({ title, value, icon, color }: { title: string; value: any; icon: string; color: string }) {
  const colors: Record<string, string> = { blue: 'bg-blue-50 border-blue-200', green: 'bg-green-50 border-green-200', purple: 'bg-purple-50 border-purple-200' };
  return (
    <div className={`p-6 rounded-xl border ${colors[color]}`}>
      <div className="flex items-center gap-3">
        <span className="text-2xl">{icon}</span>
        <div><p className="text-sm text-slate-500">{title}</p><p className="text-2xl font-bold text-slate-800">{value}</p></div>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const colors: Record<string, string> = {
    DRAFT: 'bg-yellow-100 text-yellow-800', IN_PROGRESS: 'bg-blue-100 text-blue-800',
    ACCEPTABLE: 'bg-green-100 text-green-800', COMPLETED: 'bg-green-100 text-green-800',
    PENDING: 'bg-gray-100 text-gray-800', NOT_ACCEPTABLE: 'bg-red-100 text-red-800',
    ON_HOLD: 'bg-orange-100 text-orange-800', APPROVED: 'bg-emerald-100 text-emerald-800',
  };
  return <span className={`px-2 py-1 rounded-full text-xs font-medium ${colors[status] || 'bg-gray-100 text-gray-800'}`}>{status}</span>;
}

// ============================================================
// Projects Page
// ============================================================
function ProjectsPage({ currentUser }: { currentUser?: any }) {
  const [projects, setProjects] = useState<any[]>([]);
  const [showForm, setShowForm] = useState(() => {
    const win = getOpenWindow('projects_list');
    const draft = loadDraft<any>('new_project');
    return win?.windowId === 'new_project' || !!(draft?.data?.projectNumber || draft?.data?.projectName);
  });
  const [form, setForm] = useState(() => {
    const draft = loadDraft<any>('new_project');
    return draft?.data || { projectNumber: '', projectName: '', customerName: '', supplierName: '', supplierAddress: '', poNumber: '' };
  });

  const [loadError, setLoadError] = useState('');
  const load = () => {
    setLoadError('');
    API.getProjects()
      .then(r => setProjects(r.data))
      .catch((err: any) => setLoadError(err?.response?.data?.error || err?.message || 'Failed to load projects'));
  };
  useEffect(() => { load(); }, []);

  // Auto-save draft and open window on change
  useEffect(() => {
    if (showForm) {
      saveOpenWindow('projects_list', 'new_project', form);
    } else {
      if (getOpenWindow('projects_list')?.windowId === 'new_project') {
        clearOpenWindow('projects_list');
      }
    }
  }, [showForm, form]);

  useEffect(() => {
    if (form.projectNumber || form.projectName || form.customerName || form.supplierName || form.supplierAddress || form.poNumber) {
      saveDraft('new_project', form);
    }
  }, [form]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await API.createProject(form);
      clearDraft('new_project');
      clearOpenWindow('projects_list');
      setShowForm(false);
      setForm({ projectNumber: '', projectName: '', customerName: '', supplierName: '', supplierAddress: '', poNumber: '' });
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || err.message || 'Failed to create project');
    }
  };

  const handleDelete = async (e: React.MouseEvent, projectId: string, projectNumber: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (!confirm(`Are you sure you want to delete project ${projectNumber}? All associated inspections and documents will also be deleted.`)) return;
    try {
      await API.deleteProject(projectId);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete project');
    }
  };

  return (
    <div>
      <div className="flex justify-between items-center mb-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-800">Projects</h1>
          <p className="text-sm text-slate-500 mt-1">
            {currentUser?.role === 'ADMIN' && 'Showing company-wide projects.'}
            {currentUser?.role === 'MANAGER' && 'Showing projects assigned to your team.'}
            {currentUser?.role === 'INSPECTOR' && 'Showing projects assigned to you.'}
          </p>
        </div>
        <button onClick={() => setShowForm(!showForm)} className="bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 font-medium">+ New Project</button>
      </div>
      {loadError && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 flex items-center justify-between gap-2">
          <span>Server error loading projects: {loadError}</span>
          <button onClick={load} className="px-3 py-1 bg-red-600 text-white rounded text-xs font-medium">Retry</button>
        </div>
      )}

      {showForm && (
        <form onSubmit={handleCreate} className="bg-white rounded-xl border border-slate-200 p-6 mb-6 space-y-4">
          {loadDraft('new_project') && (
            <div className="bg-amber-50 border border-amber-200 text-amber-800 text-xs px-3 py-1.5 rounded-lg flex items-center justify-between">
              <span>🛡️ Restored unsaved project draft from your previous session.</span>
              <button
                type="button"
                onClick={() => {
                  clearDraft('new_project');
                  clearOpenWindow('projects_list');
                  setForm({ projectNumber: '', projectName: '', customerName: '', supplierName: '', supplierAddress: '', poNumber: '' });
                  setShowForm(false);
                }}
                className="text-amber-900 underline font-semibold ml-2"
              >
                Discard Draft
              </button>
            </div>
          )}
          <div className="grid grid-cols-2 gap-4">
            <Input label="Project Number" value={form.projectNumber} onChange={v => setForm({ ...form, projectNumber: v })} placeholder="P30339B" required />
            <Input label="Project Name" value={form.projectName} onChange={v => setForm({ ...form, projectName: v })} placeholder="EPC for SE AiP5 Project..." required />
            <AutocompleteInput label="Customer" category="customer" value={form.customerName} onChange={v => setForm({ ...form, customerName: v })} placeholder="ADNOC Onshore" required />
            <AutocompleteInput label="Supplier" category="supplier" value={form.supplierName} onChange={v => setForm({ ...form, supplierName: v })} placeholder="KSB MIL Controls Limited" required />
            <Input label="PO Number" value={form.poNumber} onChange={v => setForm({ ...form, poNumber: v })} placeholder="04108-PM-INST-008" required />
            <AutocompleteInput label="Supplier Location" category="location" value={form.supplierAddress || ''} onChange={v => setForm({ ...form, supplierAddress: v })} placeholder="Meladoor, Kerala" />
          </div>
          <div className="flex gap-2">
            <button type="submit" className="bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 font-medium">Create Project</button>
            <button
              type="button"
              onClick={() => {
                clearDraft('new_project');
                clearOpenWindow('projects_list');
                setForm({ projectNumber: '', projectName: '', customerName: '', supplierName: '', supplierAddress: '', poNumber: '' });
                setShowForm(false);
              }}
              className="text-slate-600 px-4 py-2"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="grid gap-4">
        {projects.map((p: any) => (
          <div key={p.id} className="relative group bg-white rounded-xl border border-slate-200 p-6 hover:border-blue-300 transition-colors">
            <div className="flex justify-between items-start">
              <Link to={`/projects/${p.id}`} className="flex-1 block">
                <h3 className="text-lg font-semibold text-slate-800 hover:text-blue-600">{p.projectNumber} — {p.projectName}</h3>
                <div className="mt-2 text-sm text-slate-500 grid grid-cols-3 gap-2">
                  <span>Customer: {p.customerName}</span>
                  <span>Supplier: {p.supplierName}</span>
                  <span>PO: {p.poNumber}</span>
                </div>
              </Link>
              <button
                onClick={(e) => handleDelete(e, p.id, p.projectNumber)}
                className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition ml-3"
                title="Delete Project"
              >
                🗑️
              </button>
            </div>
          </div>
        ))}
        {projects.length === 0 && <p className="text-slate-500 text-center py-12">No projects yet.</p>}
      </div>
    </div>
  );
}

// ============================================================
// Project Detail Page
// ============================================================
function ProjectDetailPage({ currentUser }: { currentUser?: any }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState<any>(null);
  const [documents, setDocuments] = useState<any[]>([]);
  const [inspections, setInspections] = useState<any[]>([]);
  const [uploading, setUploading] = useState(false);
  const [processing, setProcessing] = useState<string | null>(null);

  // Member assignment state
  const [availableUsers, setAvailableUsers] = useState<any[]>([]);
  const [selectedUserIdToAssign, setSelectedUserIdToAssign] = useState('');
  const [assigningMember, setAssigningMember] = useState(false);

  // Edit Project Details state
  const [showEditProjectModal, setShowEditProjectModal] = useState(() => {
    const win = getOpenWindow(`project_${id}`);
    return win?.windowId === 'edit_project';
  });
  const [editProjectForm, setEditProjectForm] = useState(() => {
    const draft = loadDraft<any>(`edit_project_${id}`);
    return draft?.data || {
      projectName: '',
      customerName: '',
      supplierName: '',
      supplierAddress: '',
      poNumber: '',
    };
  });
  const [savingProject, setSavingProject] = useState(false);

  useEffect(() => {
    if (showEditProjectModal && id) {
      saveDraft(`edit_project_${id}`, editProjectForm);
      saveOpenWindow(`project_${id}`, 'edit_project', editProjectForm);
    }
  }, [editProjectForm, showEditProjectModal, id]);

  const handleCloseEditProjectModal = () => {
    if (id) {
      clearOpenWindow(`project_${id}`);
      clearDraft(`edit_project_${id}`);
    }
    setShowEditProjectModal(false);
  };

  const handleSaveProject = async () => {
    if (!id) return;
    setSavingProject(true);
    try {
      await API.updateProject(id, editProjectForm);
      clearDraft(`edit_project_${id}`);
      clearOpenWindow(`project_${id}`);
      setShowEditProjectModal(false);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update project details');
    } finally {
      setSavingProject(false);
    }
  };

  const load = useCallback(() => {
    if (!id) return;
    API.getProject(id).then(r => setProject(r.data));
    API.getDocuments(id).then(r => setDocuments(r.data)).catch(() => {});
    API.getInspections(id).then(r => setInspections(r.data)).catch(() => {});
  }, [id]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (currentUser?.role === 'ADMIN' || currentUser?.role === 'MANAGER') {
      API.getUsers().then(r => setAvailableUsers(r.data || [])).catch(() => {});
    }
  }, [currentUser]);

  const handleAssignMember = async () => {
    if (!selectedUserIdToAssign || !id) return;
    setAssigningMember(true);
    try {
      await API.addProjectMember(id, selectedUserIdToAssign);
      setSelectedUserIdToAssign('');
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to assign team member');
    } finally {
      setAssigningMember(false);
    }
  };

  const handleRemoveMember = async (userId: string, userName: string) => {
    if (!id) return;
    if (!confirm(`Remove "${userName}" from this project?`)) return;
    try {
      await API.removeProjectMember(id, userId);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to remove member');
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>, documentType?: string) => {
    if (!e.target.files?.[0] || !id) return;
    setUploading(true);
    const fd = new FormData();
    fd.append('file', e.target.files[0]);
    fd.append('projectId', id);
    if (documentType) {
      fd.append('documentType', documentType);
    }
    try {
      await API.uploadDocument(fd);
      load();
    } catch (err: any) { alert(err?.response?.data?.error || err?.message || 'Upload failed'); }
    setUploading(false);
    e.target.value = '';
  };

  const handleProcess = async (docId: string) => {
    setProcessing(docId);
    try {
      const r = await API.processDocument(docId);
      const exErr = r.data?.extraction?.extractedData?.error;
      if (exErr) {
        alert(`Data extraction failed: ${exErr}`);
      } else {
        alert(`Document processed! Type: ${r.data?.document?.documentType || r.data?.extraction?.documentType || 'Extracted'}`);
      }
      load();
    } catch (err: any) {
      alert(err?.response?.data?.error || err?.message || 'Data extraction failed');
      load();
    }
    setProcessing(null);
  };

  const handleDeleteProject = async () => {
    if (!project) return;
    if (!confirm(`Are you sure you want to delete project ${project.projectNumber}? All associated inspections and documents will also be deleted.`)) return;
    try {
      await API.deleteProject(project.id);
      navigate('/projects');
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete project');
    }
  };

  const handleDeleteDocument = async (docId: string, filename: string) => {
    if (!confirm(`Are you sure you want to delete "${filename}"?`)) return;
    try {
      await API.deleteDocument(docId);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete document');
    }
  };

  const handleDeleteInspection = async (inspId: string, reportNo: string) => {
    if (!confirm(`Are you sure you want to delete inspection ${reportNo}? All items, results, photos, and report data will be deleted.`)) return;
    try {
      await API.deleteInspection(inspId);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete inspection');
    }
  };

  if (!project) return <div className="text-center py-12 text-slate-500">Loading...</div>;

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <button onClick={() => navigate('/projects')} className="text-slate-400 hover:text-slate-600">← Back</button>
          <h1 className="text-2xl font-bold text-slate-800">{project.projectNumber}</h1>
        </div>
        <button
          onClick={handleDeleteProject}
          className="px-3.5 py-2 border border-red-200 text-red-600 hover:bg-red-50 rounded-lg text-sm font-semibold transition flex items-center gap-1.5"
        >
          🗑️ Delete Project
        </button>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-6 mb-6">
        <div className="flex justify-between items-center mb-3">
          <h2 className="font-semibold text-slate-800">Project Details</h2>
          <button
            type="button"
            onClick={() => {
              setEditProjectForm({
                projectName: project.projectName || '',
                customerName: project.customerName || '',
                supplierName: project.supplierName || '',
                supplierAddress: project.supplierAddress || '',
                poNumber: project.poNumber || '',
              });
              setShowEditProjectModal(true);
            }}
            className="text-xs px-2.5 py-1 border border-slate-200 text-slate-700 hover:text-blue-600 hover:bg-slate-50 rounded-md font-medium transition flex items-center gap-1 shadow-2xs"
            title="Edit Customer, Supplier, Location, and Project info"
          >
            ✏️ Edit Details
          </button>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
          <div><span className="text-slate-500">Name:</span> <span className="font-medium">{project.projectName}</span></div>
          <div><span className="text-slate-500">Customer:</span> <span className="font-medium">{project.customerName}</span></div>
          <div><span className="text-slate-500">Supplier:</span> <span className="font-medium">{project.supplierName}</span></div>
          <div><span className="text-slate-500">PO:</span> <span className="font-medium">{project.poNumber}</span></div>
          {project.supplierAddress && (
            <div className="col-span-2 md:col-span-4 mt-2 pt-2 border-t border-slate-100">
              <span className="text-slate-500">Supplier Location:</span> <span className="font-medium">{project.supplierAddress}</span>
            </div>
          )}
        </div>
      </div>

      {/* Assigned Team & Field Staff Section */}
      <div className="bg-white rounded-xl border border-slate-200 p-6 mb-6">
        <div className="flex flex-wrap justify-between items-center gap-3 mb-4">
          <div>
            <h2 className="font-semibold text-slate-800 flex items-center gap-2">
              <span>👥</span> Assigned Field Staff &amp; Team Members
            </h2>
            <p className="text-xs text-slate-500">
              Only assigned inspectors and team managers can access and conduct inspections on this project.
            </p>
          </div>

          {(currentUser?.role === 'ADMIN' || currentUser?.role === 'MANAGER') && (
            <div className="flex items-center gap-2">
              <select
                value={selectedUserIdToAssign}
                onChange={e => setSelectedUserIdToAssign(e.target.value)}
                className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs bg-white focus:ring-2 focus:ring-blue-500"
              >
                <option value="">Select staff member to assign...</option>
                {availableUsers
                  .filter((u: any) => !project.assignedMembers?.some((m: any) => m.userId === u.id))
                  .map((u: any) => (
                    <option key={u.id} value={u.id}>
                      {u.fullName} ({u.role === 'ADMIN' ? 'Admin' : u.role === 'MANAGER' ? 'Manager' : 'Field Staff'})
                    </option>
                  ))}
              </select>
              <button
                type="button"
                onClick={handleAssignMember}
                disabled={assigningMember || !selectedUserIdToAssign}
                className="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1.5 rounded-lg text-xs font-semibold transition disabled:opacity-50 whitespace-nowrap shadow-xs"
              >
                {assigningMember ? 'Assigning...' : '+ Assign to Project'}
              </button>
            </div>
          )}
        </div>

        {(!project.assignedMembers || project.assignedMembers.length === 0) ? (
          <p className="text-slate-500 text-xs py-2">No team members explicitly assigned yet.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {project.assignedMembers.map((m: any) => {
              const u = m.user;
              if (!u) return null;
              const isCreator = project.createdById === u.id;
              const badge = u.role === 'ADMIN' ? 'bg-purple-100 text-purple-800' : u.role === 'MANAGER' ? 'bg-blue-100 text-blue-800' : 'bg-emerald-100 text-emerald-800';
              return (
                <div key={m.id} className="flex items-center gap-2 bg-slate-50 border border-slate-200 px-3 py-1.5 rounded-xl shadow-2xs">
                  <div className="text-xs">
                    <span className="font-bold text-slate-800 mr-1.5">{u.fullName}</span>
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${badge}`}>
                      {u.role === 'ADMIN' ? 'Admin' : u.role === 'MANAGER' ? 'Manager' : 'Field Staff'}
                    </span>
                    {isCreator && <span className="ml-1 text-[10px] text-slate-400 font-semibold">(Creator)</span>}
                  </div>
                  {(currentUser?.role === 'ADMIN' || currentUser?.role === 'MANAGER') && !isCreator && (
                    <button
                      onClick={() => handleRemoveMember(u.id, u.fullName)}
                      className="text-slate-400 hover:text-red-600 text-xs font-bold ml-1"
                      title="Remove member from project"
                    >
                      ✕
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Documents Section */}
      <div className="bg-white rounded-xl border border-slate-200 p-6 mb-6">
        <div className="flex flex-wrap justify-between items-center gap-3 mb-4">
          <div>
            <h2 className="font-semibold text-slate-800">Project Documents</h2>
            <p className="text-xs text-slate-500">Upload RFIs for materials/valves, and ITPs for inspection activities</p>
          </div>
          <div className="flex items-center gap-2">
            <label className={`bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 cursor-pointer text-sm font-medium flex items-center gap-1.5 shadow-sm transition ${uploading ? 'opacity-50 pointer-events-none' : ''}`}>
              📄 Upload RFI
              <input type="file" accept=".pdf,.docx,.doc,.xlsx,.xls,.csv" onChange={(e) => handleUpload(e, 'RFI')} className="hidden" />
            </label>
            <label className={`bg-purple-600 text-white px-3 py-1.5 rounded-lg hover:bg-purple-700 cursor-pointer text-sm font-medium flex items-center gap-1.5 shadow-sm transition ${uploading ? 'opacity-50 pointer-events-none' : ''}`}>
              📋 Upload ITP
              <input type="file" accept=".pdf,.docx,.doc,.xlsx,.xls,.csv" onChange={(e) => handleUpload(e, 'ITP')} className="hidden" />
            </label>
            <label className={`bg-slate-100 text-slate-700 border border-slate-300 px-3 py-1.5 rounded-lg hover:bg-slate-200 cursor-pointer text-sm font-medium flex items-center gap-1.5 transition ${uploading ? 'opacity-50 pointer-events-none' : ''}`}>
              📎 Other Doc
              <input type="file" accept=".pdf,.docx,.doc,.xlsx,.xls,.csv" onChange={(e) => handleUpload(e)} className="hidden" />
            </label>
          </div>
        </div>
        {documents.length === 0 ? <p className="text-slate-500 text-sm">No documents uploaded yet.</p> : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50"><tr><th className="text-left p-3 font-medium text-slate-600">File</th><th className="text-left p-3 font-medium text-slate-600">Type</th><th className="text-left p-3 font-medium text-slate-600">Doc No.</th><th className="text-left p-3 font-medium text-slate-600">Status</th><th className="text-right p-3 font-medium text-slate-600">Actions</th></tr></thead>
            <tbody>
              {documents.map((doc: any) => {
                const latestEx = doc.extractions?.[0];
                let exError = '';
                if (latestEx?.extractedData) {
                  try {
                    const parsed = typeof latestEx.extractedData === 'string'
                      ? JSON.parse(latestEx.extractedData)
                      : latestEx.extractedData;
                    if (parsed?.error) exError = String(parsed.error);
                  } catch { /* ignore JSON parse errors */ }
                }
                const hasFailed = Boolean(exError) || (latestEx && latestEx.confidence === 0 && !doc.isVerified);
                return (
                <tr key={doc.id} className="border-t border-slate-100">
                  <td className="p-3 font-medium text-slate-800">{doc.originalFilename}</td>
                  <td className="p-3"><span className="px-2 py-1 rounded-full text-xs font-medium bg-blue-100 text-blue-800">{doc.documentType}</span></td>
                  <td className="p-3 text-slate-600">{doc.documentNumber || '—'}</td>
                  <td className="p-3">
                    {doc.isVerified && !hasFailed ? (
                      <span className="text-green-600">✅ Processed</span>
                    ) : hasFailed ? (
                      <span className="text-red-600 font-medium" title={exError || 'Data extraction failed'}>
                        ❌ Extraction Failed
                      </span>
                    ) : (
                      <span className="text-orange-500">⏳ Pending</span>
                    )}
                  </td>
                  <td className="p-3 text-right">
                    <div className="flex items-center justify-end gap-2">
                      {(!doc.isVerified || hasFailed) && (
                        <button onClick={() => handleProcess(doc.id)} disabled={processing === doc.id}
                          className="text-blue-600 hover:text-blue-800 text-sm font-medium disabled:opacity-50">
                          {processing === doc.id ? 'Processing...' : (hasFailed ? '🔄 Retry Extract' : '🔍 Extract Data')}
                        </button>
                      )}
                      <button
                        onClick={() => handleDeleteDocument(doc.id, doc.originalFilename)}
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition text-sm"
                        title="Delete Document"
                      >
                        🗑️
                      </button>
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Inspections Section */}
      <div className="bg-white rounded-xl border border-slate-200 p-6">
        <div className="flex justify-between items-center mb-4">
          <h2 className="font-semibold text-slate-800">Inspections</h2>
          <button onClick={() => navigate(`/inspections/new?projectId=${id}`)} className="bg-green-600 text-white px-4 py-2 rounded-lg hover:bg-green-700 font-medium">+ New Inspection</button>
        </div>
        {inspections.length === 0 ? <p className="text-slate-500 text-sm">No inspections created.</p> : (
          <div className="space-y-3">
            {inspections.map((insp: any) => (
              <div key={insp.id} className="flex items-center justify-between p-3 border border-slate-200 rounded-lg hover:border-blue-300 transition">
                <Link to={`/inspections/${insp.id}`} className="flex-1 block mr-4">
                  <div className="flex justify-between items-center">
                    <span className="font-semibold text-slate-800 hover:text-blue-600">{insp.reportNumber}</span>
                    <StatusBadge status={insp.status} />
                  </div>
                  <div className="text-sm text-slate-500 mt-1">{insp.inspectionType} — {insp.location} — {new Date(insp.startDate).toLocaleDateString()}</div>
                </Link>
                <button
                  onClick={() => handleDeleteInspection(insp.id, insp.reportNumber)}
                  className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition"
                  title="Delete Inspection"
                >
                  🗑️
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Edit Project Details Modal with Autocomplete */}
      {showEditProjectModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>✏️</span> Edit Project Details
              </h3>
              <button onClick={handleCloseEditProjectModal} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <p className="text-sm text-slate-600">
              Update customer, supplier, or location details. Previously entered records appear automatically in the dropdown.
            </p>
            <div className="space-y-3 py-1">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Project Name</label>
                <input
                  type="text"
                  className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                  value={editProjectForm.projectName}
                  onChange={e => setEditProjectForm({ ...editProjectForm, projectName: e.target.value })}
                  placeholder="Project Name"
                />
              </div>
              <AutocompleteInput
                label="Customer"
                category="customer"
                value={editProjectForm.customerName}
                onChange={v => setEditProjectForm({ ...editProjectForm, customerName: v })}
                placeholder="e.g. ADNOC Onshore"
                required
              />
              <AutocompleteInput
                label="Supplier"
                category="supplier"
                value={editProjectForm.supplierName}
                onChange={v => setEditProjectForm({ ...editProjectForm, supplierName: v })}
                placeholder="e.g. KSB MIL Controls Limited"
                required
              />
              <AutocompleteInput
                label="Supplier Location"
                category="location"
                value={editProjectForm.supplierAddress}
                onChange={v => setEditProjectForm({ ...editProjectForm, supplierAddress: v })}
                placeholder="e.g. Meladoor, Kerala"
              />
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">PO Number</label>
                <input
                  type="text"
                  className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                  value={editProjectForm.poNumber}
                  onChange={e => setEditProjectForm({ ...editProjectForm, poNumber: e.target.value })}
                  placeholder="PO Number"
                />
              </div>
            </div>
            <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
              <button
                type="button"
                onClick={handleCloseEditProjectModal}
                className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveProject}
                disabled={savingProject || !editProjectForm.customerName.trim() || !editProjectForm.supplierName.trim()}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold disabled:opacity-50"
              >
                {savingProject ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// New Inspection Page
// ============================================================
function NewInspectionPage({ currentUser }: { currentUser?: any }) {
  const navigate = useNavigate();
  const searchParams = new URLSearchParams(window.location.search);
  const projectId = searchParams.get('projectId') || '';
  const [projects, setProjects] = useState<any[]>([]);
  const [teamUsers, setTeamUsers] = useState<any[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [showQuickProjectModal, setShowQuickProjectModal] = useState(false);
  const [quickProjectForm, setQuickProjectForm] = useState({
    projectNumber: '',
    projectName: '',
    customerName: '',
    supplierName: '',
    supplierAddress: '',
  });
  const [creatingProject, setCreatingProject] = useState(false);
  const canAssignStaff = currentUser?.role === 'ADMIN' || currentUser?.role === 'MANAGER';

  const [form, setForm] = useState(() => {
    const draft = loadDraft<any>('new_inspection');
    return draft?.data || {
      projectId,
      selectedTemplate: 'master-template.docx',
      reportFormatType: 'IR',
      reportNumber: '',
      inspectionType: 'FAT',
      location: '',
      startDate: new Date().toISOString().slice(0, 10),
      inspectorId: currentUser?.id || '',
    };
  });

  const loadProjects = () => {
    API.getProjects().then(r => {
      setProjects(r.data);
      if (projectId) {
        const matchedProj = (r.data || []).find((p: any) => p.id === projectId);
        if (matchedProj) {
          setForm((prev: any) => ({
            ...prev,
            projectId,
            ...(!prev.location && matchedProj.supplierAddress ? { location: matchedProj.supplierAddress } : {}),
          }));
        }
      }
    }).catch(() => {});
  };

  useEffect(() => {
    loadProjects();
    API.getTemplates().then(r => {
      setTemplates(r.data || []);
      if (r.data?.length > 0 && !form.selectedTemplate) {
        const def = r.data.find((t: any) => t.isDefault) || r.data[0];
        setForm((prev: any) => ({
          ...prev,
          selectedTemplate: prev.selectedTemplate || def.name,
          reportFormatType: prev.reportFormatType || def.type || 'IR',
        }));
      }
    }).catch(() => {});

    if (canAssignStaff) {
      API.getUsers().then(r => setTeamUsers(r.data)).catch(() => {});
    }
  }, [canAssignStaff]);

  useEffect(() => {
    if (currentUser?.id && !form.inspectorId) {
      setForm((prev: any) => ({ ...prev, inspectorId: currentUser.id }));
    }
  }, [currentUser]);

  // Auto-save draft on change
  useEffect(() => {
    if (form.reportNumber || form.location || form.projectId) {
      saveDraft('new_inspection', form);
    }
  }, [form]);

  const handleCreateQuickProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickProjectForm.projectNumber.trim() || !quickProjectForm.projectName.trim()) {
      alert('Please enter project number and name');
      return;
    }
    setCreatingProject(true);
    try {
      const res = await API.createProject(quickProjectForm);
      setQuickProjectForm({
        projectNumber: '',
        projectName: '',
        customerName: '',
        supplierName: '',
        supplierAddress: '',
      });
      setShowQuickProjectModal(false);
      await loadProjects();
      setForm((prev: any) => ({
        ...prev,
        projectId: res.data.id,
        location: prev.location || res.data.supplierAddress || '',
      }));
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to create project');
    } finally {
      setCreatingProject(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.selectedTemplate) {
      alert('Please select a report format / template first.');
      return;
    }
    try {
      const r = await API.createInspection(form);
      clearDraft('new_inspection');
      navigate(`/inspections/${r.data.id}`);
    } catch { alert('Failed to create inspection'); }
  };

  return (
    <div className="max-w-2xl mx-auto">
      <h1 className="text-2xl font-bold text-slate-800 mb-6">New Inspection</h1>
      <form onSubmit={handleSubmit} className="bg-white rounded-xl border border-slate-200 p-6 space-y-5">
        {loadDraft('new_inspection') && (
          <div className="bg-amber-50 border border-amber-200 text-amber-800 text-xs px-3 py-1.5 rounded-lg flex items-center justify-between">
            <span>🛡️ Restored unsaved inspection draft from your previous session.</span>
            <button
              type="button"
              onClick={() => {
                clearDraft('new_inspection');
                setForm({
                  projectId,
                  selectedTemplate: templates[0]?.name || 'master-template.docx',
                  reportFormatType: templates[0]?.type || 'IR',
                  reportNumber: '',
                  inspectionType: 'FAT',
                  location: '',
                  startDate: new Date().toISOString().slice(0, 10),
                  inspectorId: currentUser?.id || '',
                });
              }}
              className="text-amber-900 underline font-semibold ml-2"
            >
              Discard Draft
            </button>
          </div>
        )}

        {/* STEP 1: Select Format / Template FIRST */}
        <div className="bg-gradient-to-r from-blue-50/70 via-indigo-50/40 to-slate-50 border border-blue-200 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <span className="w-6 h-6 rounded-full bg-blue-600 text-white text-xs flex items-center justify-center font-black shadow-xs">1</span>
              <span>Select Report Format / Template First</span>
            </label>
            <span className="text-[11px] font-semibold text-blue-700 bg-blue-100/60 px-2 py-0.5 rounded-full">
              Format is set before generating
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {templates.map((tpl: any) => {
              const isSelected = form.selectedTemplate === tpl.name;
              const isFlash = tpl.type === 'FR';
              return (
                <div
                  key={tpl.name}
                  onClick={() => setForm((prev: any) => ({
                    ...prev,
                    selectedTemplate: tpl.name,
                    reportFormatType: tpl.type || (isFlash ? 'FR' : 'IR'),
                  }))}
                  className={`p-3 rounded-xl border-2 cursor-pointer transition flex items-start gap-3 bg-white ${
                    isSelected
                      ? 'border-blue-600 ring-2 ring-blue-500/20 bg-blue-50/30 shadow-xs'
                      : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <div className="text-2xl mt-0.5">{isFlash ? '⚡' : '📄'}</div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold text-xs text-slate-900 truncate">{tpl.displayName || tpl.name}</span>
                      <span className={`text-[10px] font-extrabold px-1.5 py-0.5 rounded ${
                        isFlash ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-blue-100 text-blue-800 border border-blue-200'
                      }`}>
                        {tpl.type || 'IR'}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 line-clamp-1 mt-0.5">
                      {tpl.description || (isFlash ? 'Concise flash summary report' : 'Full comprehensive inspection report')}
                    </p>
                  </div>
                  {isSelected && (
                    <div className="w-5 h-5 rounded-full bg-blue-600 text-white text-xs flex items-center justify-center font-bold">
                      ✓
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* STEP 2: Project Selection */}
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="block text-sm font-medium text-slate-700">Project</label>
            <button
              type="button"
              onClick={() => setShowQuickProjectModal(true)}
              className="text-xs text-blue-600 hover:text-blue-800 font-bold underline"
            >
              + Quick Create Project
            </button>
          </div>
          <select
            value={form.projectId}
            onChange={e => {
              const pId = e.target.value;
              const proj = projects.find((p: any) => p.id === pId);
              setForm((prev: any) => ({
                ...prev,
                projectId: pId,
                ...(!prev.location && proj?.supplierAddress ? { location: proj.supplierAddress } : {}),
              }));
            }}
            className="w-full px-3 py-2 border rounded-lg"
            required
          >
            <option value="">Select project...</option>
            {projects.map((p: any) => <option key={p.id} value={p.id}>{p.projectNumber} — {p.projectName}</option>)}
          </select>
        </div>

        {form.projectId && (() => {
          const selectedProj = projects.find((p: any) => p.id === form.projectId);
          if (!selectedProj) return null;
          const projItp = (selectedProj.documents || []).find((d: any) => d.documentType === 'ITP');
          return (
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs flex flex-wrap gap-4 text-slate-600">
              <div><span className="font-semibold text-slate-700">Customer:</span> {selectedProj.customerName || '—'}</div>
              <div><span className="font-semibold text-slate-700">Supplier:</span> {selectedProj.supplierName || '—'}</div>
              {selectedProj.supplierAddress && <div><span className="font-semibold text-slate-700">Supplier Location:</span> {selectedProj.supplierAddress}</div>}
              {projItp && (
                <div className="w-full text-emerald-700 font-semibold flex items-center gap-1.5 pt-1 border-t border-slate-200">
                  <span>✅</span>
                  <span>Project ITP Ready ({projItp.originalFilename}) — ITP details will be picked automatically!</span>
                </div>
              )}
            </div>
          );
        })()}

        {canAssignStaff && (
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">
              Assign Field Staff / Inspector
            </label>
            <select
              value={form.inspectorId || currentUser?.id || ''}
              onChange={e => setForm({ ...form, inspectorId: e.target.value })}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white"
            >
              <option value={currentUser?.id}>Me ({currentUser?.fullName})</option>
              {teamUsers
                .filter(u => u.id !== currentUser?.id)
                .map((u: any) => (
                  <option key={u.id} value={u.id}>
                    {u.fullName} ({u.role === 'INSPECTOR' ? 'Field Staff' : u.role === 'REPORT_ONLY' ? 'Report Generator' : u.role}) - {u.email}
                  </option>
                ))}
            </select>
            <p className="text-xs text-slate-500 mt-1">
              {currentUser?.role === 'ADMIN'
                ? 'Admin: You can assign this inspection to any staff member.'
                : 'Manager: You can assign this inspection to yourself or any field staff reporting to you.'}
            </p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-4">
          <Input label="Report Number" value={form.reportNumber} onChange={v => setForm({ ...form, reportNumber: v })} placeholder="001" required />
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Inspection Type</label>
            <select value={form.inspectionType} onChange={e => setForm({ ...form, inspectionType: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
              <option>FAT</option><option>Stage Inspection</option><option>Final Inspection</option><option>Pre-Inspection Meeting</option>
            </select>
          </div>
          <AutocompleteInput label="Location" category="location" value={form.location} onChange={v => setForm({ ...form, location: v })} placeholder="Meladoor, Kerala" required />
          <Input label="Start Date" value={form.startDate} onChange={v => setForm({ ...form, startDate: v })} type="date" required />
        </div>
        <button type="submit" className="bg-blue-600 text-white px-6 py-2.5 rounded-lg hover:bg-blue-700 font-semibold shadow-xs transition w-full sm:w-auto">
          Create Inspection &amp; Proceed
        </button>
      </form>

      {/* Quick Project Creation Modal */}
      {showQuickProjectModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800">Quick Create Project</h3>
              <button onClick={() => setShowQuickProjectModal(false)} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <form onSubmit={handleCreateQuickProject} className="space-y-3">
              <Input
                label="Project Number"
                value={quickProjectForm.projectNumber}
                onChange={v => setQuickProjectForm({ ...quickProjectForm, projectNumber: v })}
                placeholder="e.g. P30339B"
                required
              />
              <Input
                label="Project Name"
                value={quickProjectForm.projectName}
                onChange={v => setQuickProjectForm({ ...quickProjectForm, projectName: v })}
                placeholder="e.g. Ruwais Refinery Expansion"
                required
              />
              <Input
                label="Customer Name"
                value={quickProjectForm.customerName}
                onChange={v => setQuickProjectForm({ ...quickProjectForm, customerName: v })}
                placeholder="e.g. ADNOC Onshore"
              />
              <Input
                label="Supplier Name"
                value={quickProjectForm.supplierName}
                onChange={v => setQuickProjectForm({ ...quickProjectForm, supplierName: v })}
                placeholder="e.g. KSB MIL Controls Limited"
              />
              <Input
                label="Supplier Address / Location"
                value={quickProjectForm.supplierAddress}
                onChange={v => setQuickProjectForm({ ...quickProjectForm, supplierAddress: v })}
                placeholder="e.g. Meladoor, Kerala"
              />
              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowQuickProjectModal(false)}
                  className="px-4 py-2 border rounded-lg text-sm text-slate-600 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingProject}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-bold disabled:opacity-50"
                >
                  {creatingProject ? 'Creating...' : 'Create & Select'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Inspection Workspace Page (THE MAIN PAGE)
// ============================================================
function InspectionWorkspacePage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [inspection, setInspection] = useState<any>(null);
  const [activeTab, setActiveTab] = useState<string>(() => {
    const saved = loadDraft<string>(`workspace_tab_${id}`);
    return saved?.data || 'overview';
  });
  const [validation, setValidation] = useState<any>(null);

  // Temporary Work & Draft State (Zero data loss on refresh)
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(() => {
    const d = loadDraft<any>(`workspace_draft_${id}`);
    return d?.savedAt ? new Date(d.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null;
  });
  const [hasRestoredDraft, setHasRestoredDraft] = useState<boolean>(() => {
    const d = loadDraft<any>(`workspace_draft_${id}`);
    return !!d?.data;
  });
  const [savingTempWork, setSavingTempWork] = useState(false);
  const [saveToast, setSaveToast] = useState<string | null>(null);

  const handleTabChange = async (newTab: string) => {
    if (newTab === 'report' && id && inspection) {
      const pendingChecklist = loadDraft<any>(`checklist_${id}`);
      if (pendingChecklist?.data && Object.keys(pendingChecklist.data).length > 0) {
        try {
          const payload = Object.entries(pendingChecklist.data).map(([actId, entry]: [string, any]) => ({
            activityId: actId,
            isDone: !!entry.isDone,
            testDate: new Date().toISOString().split('T')[0],
            status: entry.isDone ? (entry.status === 'PENDING' ? 'ACCEPTABLE' : (entry.status || 'ACCEPTABLE')) : 'PENDING',
            remarks: entry.remarks || '',
            testMedium: entry.testMedium || '',
            testPressure: entry.testPressure ? parseFloat(entry.testPressure) : null,
            holdingTimeMin: entry.holdingTimeMin ? parseFloat(entry.holdingTimeMin) : null,
          }));
          const res = await API.saveDailyChecklist(id, payload);
          clearDraft(`checklist_${id}`);
          if (res.data?.inspection) {
            setInspection(res.data.inspection);
          } else {
            load();
          }
        } catch {
          // If auto-sync fails, still allow switching to report tab
        }
      }
    }
    setActiveTab(newTab);
    if (id) saveDraft(`workspace_tab_${id}`, newTab);
  };

  // RFI Selection & Import state
  const [showRfiModal, setShowRfiModal] = useState(false);
  const [rfiDocs, setRfiDocs] = useState<any[]>([]);
  const [uploadingRfi, setUploadingRfi] = useState(false);
  const [importingRfi, setImportingRfi] = useState(false);

  // ITP Selection & Import state
  const [showItpModal, setShowItpModal] = useState(false);
  const [itpDocs, setItpDocs] = useState<any[]>([]);
  const [uploadingItp, setUploadingItp] = useState(false);
  const [importingItp, setImportingItp] = useState(false);
  const [recallingRfi, setRecallingRfi] = useState(false);

  // Customer Offer List state
  const [showOfferModal, setShowOfferModal] = useState(false);
  const [offerDocs, setOfferDocs] = useState<any[]>([]);

  // Format selection modal state
  const [showFormatModal, setShowFormatModal] = useState(false);

  // Location edit state
  const [showEditLocationModal, setShowEditLocationModal] = useState(() => {
    const win = getOpenWindow(`workspace_${id}`);
    return win?.windowId === 'edit_location';
  });
  const [editLocationValue, setEditLocationValue] = useState(() => {
    const d = loadDraft<string>(`location_form_${id}`);
    return d?.data || '';
  });
  const [savingLocation, setSavingLocation] = useState(false);

  useEffect(() => {
    if (showEditLocationModal && id) {
      saveDraft(`location_form_${id}`, editLocationValue);
      saveOpenWindow(`workspace_${id}`, 'edit_location', editLocationValue);
    }
  }, [editLocationValue, showEditLocationModal, id]);

  const handleCloseLocationModal = () => {
    setShowEditLocationModal(false);
    if (id) {
      clearOpenWindow(`workspace_${id}`);
    }
  };

  // Full Details & Scope edit state
  const [showEditDetailsModal, setShowEditDetailsModal] = useState(() => {
    const win = getOpenWindow(`workspace_${id}`);
    return win?.windowId === 'edit_details';
  });
  const [detailsForm, setDetailsForm] = useState(() => {
    const existingDraft = loadDraft<any>(`details_form_${id}`);
    return existingDraft?.data || {
      supplierName: '',
      supplierAddress: '',
      customerName: '',
      customerAddress: '',
      poNumber: '',
      projectName: '',
      location: '',
      materialDescription: '',
      itpNumber: '',
      itpRevision: '',
      reportNumber: '',
      disposition: '',
      summaryNarrative: '',
    };
  });
  const [savingDetails, setSavingDetails] = useState(false);

  // Initialize detailsForm with inspection data if restored window had no custom draft
  useEffect(() => {
    if (inspection && showEditDetailsModal) {
      const existingDraft = loadDraft<any>(`details_form_${id}`);
      if (!existingDraft?.data || !Object.values(existingDraft.data).some(Boolean)) {
        setDetailsForm({
          supplierName: inspection.project?.supplierName || '',
          supplierAddress: inspection.project?.supplierAddress || '',
          customerName: inspection.project?.customerName || '',
          customerAddress: inspection.project?.customerAddress || '',
          poNumber: inspection.project?.poNumber || '',
          projectName: inspection.project?.projectName || '',
          location: inspection.location || '',
          materialDescription: inspection.materialDescription || '',
          itpNumber: inspection.itpNumber || '',
          itpRevision: inspection.itpRevision || '',
          reportNumber: inspection.reportNumber || '',
          disposition: inspection.disposition || 'Accept',
          summaryNarrative: inspection.summaryNarrative || '',
        });
      }
    }
  }, [inspection, showEditDetailsModal, id]);

  const openEditDetailsModal = () => {
    if (!inspection) return;
    const existingDraft = loadDraft<any>(`details_form_${id}`);
    if (existingDraft?.data && Object.values(existingDraft.data).some(Boolean)) {
      setDetailsForm(existingDraft.data);
    } else {
      setDetailsForm({
        supplierName: inspection.project?.supplierName || '',
        supplierAddress: inspection.project?.supplierAddress || '',
        customerName: inspection.project?.customerName || '',
        customerAddress: inspection.project?.customerAddress || '',
        poNumber: inspection.project?.poNumber || '',
        projectName: inspection.project?.projectName || '',
        location: inspection.location || '',
        materialDescription: inspection.materialDescription || '',
        itpNumber: inspection.itpNumber || '',
        itpRevision: inspection.itpRevision || '',
        reportNumber: inspection.reportNumber || '',
        disposition: inspection.disposition || 'Accept',
        summaryNarrative: inspection.summaryNarrative || '',
      });
    }
    setShowEditDetailsModal(true);
    if (id) {
      saveOpenWindow(`workspace_${id}`, 'edit_details');
    }
  };

  const handleCloseDetailsModal = () => {
    setShowEditDetailsModal(false);
    if (id) {
      clearOpenWindow(`workspace_${id}`);
    }
  };

  // Auto-save details form when user types in modal
  useEffect(() => {
    if (showEditDetailsModal && id) {
      saveDraft(`details_form_${id}`, detailsForm);
      saveOpenWindow(`workspace_${id}`, 'edit_details', detailsForm);
    }
  }, [detailsForm, showEditDetailsModal, id]);

  const handleSaveDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id || !inspection) return;
    setSavingDetails(true);
    try {
      await API.updateInspection(id, {
        location: detailsForm.location,
        materialDescription: detailsForm.materialDescription,
        itpNumber: detailsForm.itpNumber,
        itpRevision: detailsForm.itpRevision,
        reportNumber: detailsForm.reportNumber,
        disposition: detailsForm.disposition,
        summaryNarrative: detailsForm.summaryNarrative,
      });

      if (inspection.projectId) {
        await API.updateProject(inspection.projectId, {
          supplierName: detailsForm.supplierName,
          supplierAddress: detailsForm.supplierAddress,
          customerName: detailsForm.customerName,
          customerAddress: detailsForm.customerAddress,
          poNumber: detailsForm.poNumber,
          projectName: detailsForm.projectName,
        });
      }

      clearDraft(`details_form_${id}`);
      clearOpenWindow(`workspace_${id}`);
      setShowEditDetailsModal(false);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update details');
    } finally {
      setSavingDetails(false);
    }
  };

  const [autofillingSummary, setAutofillingSummary] = useState(false);
  const [aiSynthesizing, setAiSynthesizing] = useState(false);
  const [aiWarnings, setAiWarnings] = useState<string[]>([]);

  const handleAiSynthesize = async () => {
    if (!id || !inspection) return;
    setAiSynthesizing(true);
    try {
      const res = await API.aiSynthesizeInspection(id, { forceOverwriteSummary: true });
      if (res.data?.inspection) {
        setInspection(res.data.inspection);
        setDetailsForm((prev: any) => ({
          ...prev,
          summaryNarrative: res.data.inspection.summaryNarrative || prev.summaryNarrative,
        }));
      } else {
        await load();
      }
      const warnings: string[] = Array.isArray(res.data?.validationWarnings) ? res.data.validationWarnings : [];
      setAiWarnings(warnings);
      const summaryText = res.data?.summary || 'AI synthesis completed!';
      alert(!res.data?.aiEnhanced && warnings.length > 0 ? `${summaryText}\n\nNote: ${warnings[0]}` : summaryText);
    } catch (err: any) {
      alert(err?.response?.data?.error || err?.message || 'Failed to synthesize inspection with AI');
    } finally {
      setAiSynthesizing(false);
    }
  };

  const handleAutofillSummary = async () => {
    if (!id || !inspection) return;
    setAutofillingSummary(true);
    try {
      const res = await API.autofillSummary(id);
      if (res.data?.summaryNarrative) {
        setDetailsForm((prev: any) => ({ ...prev, summaryNarrative: res.data.summaryNarrative }));
        setInspection((prev: any) => ({ ...prev, summaryNarrative: res.data.summaryNarrative }));
        saveDraft(`details_form_${id}`, { ...detailsForm, summaryNarrative: res.data.summaryNarrative });
      }
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to autofill summary narrative');
    } finally {
      setAutofillingSummary(false);
    }
  };

  const handleSaveTempWork = () => {
    if (!id || !inspection) return;
    setSavingTempWork(true);
    try {
      const checklistDraft = loadDraft<any>(`checklist_${id}`)?.data || null;
      const workspacePayload = {
        activeTab,
        detailsForm,
        editLocationValue: editLocationValue || inspection.location,
        checklistEntries: checklistDraft,
        savedAt: new Date().toISOString(),
      };
      saveDraft(`workspace_draft_${id}`, workspacePayload);
      saveDraft(`workspace_tab_${id}`, activeTab);

      const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      setDraftSavedAt(nowTime);
      setHasRestoredDraft(true);
      setSaveToast(`Temporary work saved at ${nowTime}! Your data will not be lost on refresh.`);
      setTimeout(() => setSaveToast(null), 4000);
    } catch (err) {
      console.error('Failed to save temp work:', err);
    } finally {
      setSavingTempWork(false);
    }
  };

  const handleDiscardTempWork = () => {
    if (!confirm('Are you sure you want to discard your saved temporary draft and reload original server data?')) return;
    if (id) {
      clearDraft(`workspace_draft_${id}`);
      clearDraft(`workspace_tab_${id}`);
      clearDraft(`checklist_${id}`);
      clearDraft(`details_form_${id}`);
      clearDraft(`location_form_${id}`);
      clearOpenWindow(`workspace_${id}`);
    }
    setDraftSavedAt(null);
    setHasRestoredDraft(false);
    setActiveTab('overview');
    load();
    setSaveToast('Draft discarded. Restored clean data from server.');
    setTimeout(() => setSaveToast(null), 3500);
  };

  const load = useCallback(() => {
    if (!id) return;
    API.getInspection(id).then(r => setInspection(r.data)).catch(() => {});
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const handleSaveLocation = async () => {
    if (!id) return;
    setSavingLocation(true);
    try {
      await API.updateInspection(id, { location: editLocationValue });
      clearDraft(`location_form_${id}`);
      clearOpenWindow(`workspace_${id}`);
      setShowEditLocationModal(false);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update location');
    } finally {
      setSavingLocation(false);
    }
  };

  const loadRfiDocuments = async () => {
    if (!inspection?.projectId) return;
    try {
      const res = await API.getDocuments(inspection.projectId);
      const sorted = [...(res.data || [])].sort((a: any, b: any) => {
        const aIsRfi = (a.documentType === 'RFI' || a.originalFilename.toLowerCase().includes('rfi')) ? 1 : 0;
        const bIsRfi = (b.documentType === 'RFI' || b.originalFilename.toLowerCase().includes('rfi')) ? 1 : 0;
        return bIsRfi - aIsRfi;
      });
      setRfiDocs(sorted);
      setShowRfiModal(true);
    } catch {
      alert('Failed to load project documents');
    }
  };

  const loadItpDocuments = async () => {
    if (!inspection?.projectId) return;
    try {
      const res = await API.getDocuments(inspection.projectId);
      const sorted = [...(res.data || [])].sort((a: any, b: any) => {
        const aIsItp = (a.documentType === 'ITP' || a.originalFilename.toLowerCase().includes('itp') || a.originalFilename.toLowerCase().includes('plan')) ? 1 : 0;
        const bIsItp = (b.documentType === 'ITP' || b.originalFilename.toLowerCase().includes('itp') || b.originalFilename.toLowerCase().includes('plan')) ? 1 : 0;
        return bIsItp - aIsItp;
      });
      setItpDocs(sorted);
      setShowItpModal(true);
    } catch {
      alert('Failed to load project documents');
    }
  };

  const loadOfferDocuments = async () => {
    if (!inspection?.projectId) return;
    try {
      const res = await API.getDocuments(inspection.projectId);
      setOfferDocs(res.data || []);
      setShowOfferModal(true);
    } catch {
      alert('Failed to load project documents');
    }
  };

  const handleImportRfi = async (docId: string) => {
    setImportingRfi(true);
    try {
      const res = await API.importRFI(inspection.id, docId);
      alert(res.data.message || 'Successfully imported materials and activities from RFI!');
      setShowRfiModal(false);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to import from RFI');
    }
    setImportingRfi(false);
  };

  const handleUploadAndImportRfi = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.[0]) return;
    const file = e.target.files[0];
    setUploadingRfi(true);
    const fd = new FormData();
    fd.append('file', file);
    fd.append('projectId', inspection.projectId);
    fd.append('documentType', 'RFI');
    try {
      const uploadRes = await API.uploadDocument(fd);
      await handleImportRfi(uploadRes.data.id);
    } catch (err: any) {
      alert(err?.response?.data?.error || err?.message || 'Failed to upload RFI');
    }
    setUploadingRfi(false);
    e.target.value = '';
  };

  const handleImportItp = async (docId: string) => {
    setImportingItp(true);
    try {
      const res = await API.importITP(inspection.id, docId);
      alert(res.data.message || 'Successfully imported activities from ITP!');
      setShowItpModal(false);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to import from ITP');
    }
    setImportingItp(false);
  };

  const handleUploadAndImportItp = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.[0]) return;
    const file = e.target.files[0];
    setUploadingItp(true);
    const fd = new FormData();
    fd.append('file', file);
    fd.append('projectId', inspection.projectId);
    fd.append('documentType', 'ITP');
    try {
      const uploadRes = await API.uploadDocument(fd);
      await handleImportItp(uploadRes.data.id);
    } catch (err: any) {
      alert(err?.response?.data?.error || err?.message || 'Failed to upload ITP');
    }
    setUploadingItp(false);
    e.target.value = '';
  };

  const handleRecallRfi = async () => {
    if (!inspection.rfiDocumentId) {
      alert('No RFI document is currently linked. Please upload or link an RFI first.');
      loadRfiDocuments();
      return;
    }
    if (!confirm(`Recall data from RFI "${inspection.rfiDocument?.originalFilename}"? This will restore and re-sync all materials extracted from the RFI.`)) return;
    setRecallingRfi(true);
    try {
      const res = await API.recallRFI(inspection.id);
      alert(res.data.message || 'Materials successfully recalled from RFI!');
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to recall RFI data');
    } finally {
      setRecallingRfi(false);
    }
  };

  if (!inspection) return <div className="text-center py-12 text-slate-500">Loading inspection...</div>;

  const tabs = [
    { key: 'overview', label: '📊 Overview' },
    { key: 'docs', label: `📁 Supporting Docs (${inspection.documents?.length || 0})` },
    { key: 'items', label: `🔧 Items (${inspection.items?.length || 0})` },
    { key: 'activities', label: `📋 Activities (${inspection.activities?.length || 0})` },
    { key: 'results', label: `📝 Results & Test PDFs (${inspection.results?.length || 0})` },
    { key: 'photos', label: `📸 Photos (${inspection.photos?.length || 0})` },
    { key: 'instruments', label: `🛠️ Machines & Certs (${inspection.instruments?.length || 0})` },
    { key: 'observations', label: `📌 Observations` },
    { key: 'attendees', label: `👥 Attendees (${inspection.attendees?.length || 0})` },
    { key: 'timesheet', label: '⏱️ KTI Timesheet (TS)' },
    { key: 'report', label: '📄 Preview, Report & ZIP' },
  ];

  const workflowSteps = [
    {
      num: 1,
      title: 'ITP / RFI / Offer',
      subtitle: 'Auto-picked ITP, Notification RFI & Offer verify',
      done: Boolean(inspection.itpDocumentId || inspection.rfiDocumentId),
      keys: ['overview', 'docs'],
    },
    {
      num: 2,
      title: 'Items & Checklist',
      subtitle: 'Materials (Offer/RFI) & ITP Scope',
      done: (inspection.items?.length || 0) > 0 && (inspection.activities?.length || 0) > 0,
      keys: ['items', 'activities'],
    },
    {
      num: 3,
      title: 'Company Docs & Results',
      subtitle: 'Validate test reports & record test data',
      done: (inspection.results?.length || 0) > 0,
      keys: ['results', 'docs'],
    },
    {
      num: 4,
      title: 'Photos & Machines',
      subtitle: 'Inspection photos, instruments & certs',
      done: (inspection.photos?.length || 0) > 0 || (inspection.instruments?.length || 0) > 0,
      keys: ['photos', 'instruments'],
    },
    {
      num: 5,
      title: 'Obs, Attendees & TS',
      subtitle: 'Observations, attendees & KTI timesheet',
      done: (inspection.attendees?.length || 0) > 0 || (inspection.observations?.length || 0) > 0,
      keys: ['observations', 'attendees', 'timesheet'],
    },
    {
      num: 6,
      title: 'Preview & Folder Dump',
      subtitle: 'Generate report & organized ZIP folders',
      done: inspection.status === 'COMPLETED' || inspection.status === 'REPORT_GENERATED',
      keys: ['report'],
    },
  ];

  const activeStep = workflowSteps.find(s => s.keys.includes(activeTab)) || workflowSteps[0];
  const activeStepIdx = workflowSteps.findIndex(s => s.num === activeStep.num);

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
          <button onClick={() => navigate(-1)} className="text-slate-400 hover:text-slate-600 font-medium text-sm">← Back</button>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-800 break-all">{inspection.reportNumber}</h1>
          <StatusBadge status={inspection.status} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {draftSavedAt && (
            <span className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 font-medium shadow-2xs" title={`Temporary draft saved at ${draftSavedAt}`}>
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
              Draft Saved ({draftSavedAt})
            </span>
          )}

          <button
            type="button"
            onClick={handleSaveTempWork}
            disabled={savingTempWork}
            className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg text-sm transition flex items-center gap-1.5 shadow-xs disabled:opacity-50"
            title="Save temporary work locally so no data is lost upon browser refresh"
          >
            <span>💾</span> {savingTempWork ? 'Saving...' : 'Save Temp Work'}
          </button>

          {hasRestoredDraft && (
            <button
              type="button"
              onClick={handleDiscardTempWork}
              className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-lg text-xs font-medium transition"
              title="Clear temporary draft and reload clean data from server"
            >
              Discard Draft
            </button>
          )}

          <button
            type="button"
            onClick={handleAiSynthesize}
            disabled={aiSynthesizing}
            className="px-3.5 py-1.5 bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-700 hover:to-indigo-700 text-white rounded-lg text-sm font-semibold transition flex items-center gap-1.5 shadow-xs disabled:opacity-50"
            title="Use AI across all uploaded ITP, RFI, Offer List, Test Reports, Calibration Certs, and Supporting Docs to auto-fill summary, results, gauges, and observations"
          >
            <span>✨</span> {aiSynthesizing ? 'AI Synthesizing...' : 'AI Auto-Fill from Docs'}
          </button>

          <button
            onClick={openEditDetailsModal}
            className="px-3.5 py-1.5 bg-blue-50 border border-blue-200 text-blue-700 hover:bg-blue-100 rounded-lg text-sm font-semibold transition flex items-center gap-1.5 shadow-xs"
            title="Edit supplier, location, customer, scope description, ITP & report metadata"
          >
            ✏️ Edit Scope & Details
          </button>
          <button
            onClick={async () => {
              if (!confirm(`Are you sure you want to delete inspection ${inspection.reportNumber}? All associated items, activities, results, photos, and report data will be deleted.`)) return;
              try {
                await API.deleteInspection(inspection.id);
                navigate(inspection.projectId ? `/projects/${inspection.projectId}` : '/inspections');
              } catch (err: any) {
                alert(err.response?.data?.error || 'Failed to delete inspection');
              }
            }}
            className="px-3 py-1.5 border border-red-200 text-red-600 hover:bg-red-50 rounded-lg text-sm font-semibold transition flex items-center gap-1.5"
          >
            🗑️ Delete Inspection
          </button>
        </div>
      </div>

      {/* Save Notification Toast / Feedback */}
      {saveToast && (
        <div className="mb-4 bg-emerald-50 border border-emerald-300 text-emerald-800 text-sm px-4 py-3 rounded-xl flex items-center justify-between shadow-xs animate-in fade-in duration-200">
          <div className="flex items-center gap-2">
            <span className="text-emerald-600 text-lg">🛡️</span>
            <span>{saveToast}</span>
          </div>
          <button onClick={() => setSaveToast(null)} className="text-emerald-700 hover:text-emerald-900 font-bold ml-3 text-xs">✕</button>
        </div>
      )}

      {/* Draft Active Banner */}
      {hasRestoredDraft && !saveToast && (
        <div className="mb-4 bg-amber-50 border border-amber-200 text-amber-900 text-xs px-4 py-2.5 rounded-xl flex items-center justify-between shadow-2xs">
          <div className="flex items-center gap-2">
            <span>🛡️</span>
            <span>
              <strong>Draft Active:</strong> Temporary work is saved ({draftSavedAt || 'recent session'}) and will persist across browser refreshes.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleSaveTempWork}
              className="px-2.5 py-1 bg-amber-200 hover:bg-amber-300 text-amber-950 font-bold rounded text-xs transition"
            >
              Update Save
            </button>
            <button
              onClick={handleDiscardTempWork}
              className="text-amber-800 hover:text-amber-950 underline font-medium text-xs ml-2"
            >
              Discard Draft
            </button>
          </div>
        </div>
      )}

      {/* Progress / Info bar with Format, Linked RFI, ITP, and Customer Offer List */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 mb-4 shadow-xs">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-9 gap-3 text-sm items-center">
          <div><span className="text-slate-500">Project:</span> <span className="font-medium">{inspection.project?.projectNumber}</span></div>
          <div><span className="text-slate-500">Type:</span> <span className="font-medium">{inspection.inspectionType}</span></div>
          <div><span className="text-slate-500">Date:</span> <span className="font-medium">{new Date(inspection.startDate).toLocaleDateString()}</span></div>
          <div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500 block text-xs">Format:</span>
              <button
                type="button"
                onClick={() => setShowFormatModal(true)}
                className="text-[11px] text-blue-600 hover:text-blue-800 underline font-semibold ml-1"
                title="Change active report template / format"
              >
                Change
              </button>
            </div>
            <span className="font-bold text-slate-800 text-xs truncate block mt-0.5" title={inspection.selectedTemplate}>
              {inspection.reportFormatType === 'FR' ? '⚡ Flash (FR)' : '📄 Report (IR)'}
            </span>
          </div>
          <div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Location:</span>
              <button
                type="button"
                onClick={() => {
                  setEditLocationValue(inspection.location || '');
                  setShowEditLocationModal(true);
                }}
                className="text-xs text-blue-600 hover:text-blue-800 underline font-medium ml-1"
                title="Edit Inspection Location"
              >
                Edit
              </button>
            </div>
            <span className="font-medium truncate block" title={inspection.location}>{inspection.location || '—'}</span>
          </div>
          <div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Supplier:</span>
              <button
                type="button"
                onClick={openEditDetailsModal}
                className="text-xs text-blue-600 hover:text-blue-800 underline font-medium ml-1"
                title="Edit Supplier Details"
              >
                Edit
              </button>
            </div>
            <span className="font-medium truncate block" title={inspection.project?.supplierName}>{inspection.project?.supplierName || '—'}</span>
          </div>
          <div>
            <span className="text-slate-500 block text-xs">Linked RFI:</span>{' '}
            {inspection.rfiDocument ? (
              <div className="inline-flex items-center gap-1.5 mt-0.5">
                <span className="font-medium text-blue-700 bg-blue-50 px-2 py-0.5 rounded text-xs truncate max-w-[100px]" title={inspection.rfiDocument.originalFilename}>
                  📄 {inspection.rfiDocument.originalFilename}
                </span>
                <button onClick={loadRfiDocuments} className="text-blue-600 hover:text-blue-800 text-[11px] underline" title="Change RFI">Change</button>
              </div>
            ) : (
              <button onClick={loadRfiDocuments} className="text-blue-600 hover:text-blue-800 text-xs font-semibold underline mt-0.5 block">
                + Upload/Link RFI
              </button>
            )}
          </div>
          <div>
            <span className="text-slate-500 block text-xs">Linked ITP:</span>{' '}
            {inspection.itpDocument ? (
              <div className="inline-flex items-center gap-1.5 mt-0.5">
                <span className="font-medium text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded text-xs truncate max-w-[100px]" title={inspection.itpDocument.originalFilename}>
                  📋 {inspection.itpDocument.originalFilename}
                </span>
                <button onClick={loadItpDocuments} className="text-emerald-700 hover:text-emerald-900 text-[11px] underline" title="Change ITP">Change</button>
              </div>
            ) : (
              <button onClick={loadItpDocuments} className="text-emerald-600 hover:text-emerald-800 text-xs font-semibold underline mt-0.5 block">
                + Upload/Link ITP
              </button>
            )}
          </div>
          <div>
            <span className="text-slate-500 block text-xs">Offer List:</span>{' '}
            {inspection.offerDocument || inspection.offerReference ? (
              <div className="inline-flex items-center gap-1.5 mt-0.5">
                <span className="font-medium text-purple-700 bg-purple-50 px-2 py-0.5 rounded text-xs truncate max-w-[100px]" title={inspection.offerDocument?.originalFilename || inspection.offerReference}>
                  📜 {inspection.offerDocument?.originalFilename || inspection.offerReference}
                </span>
                <button onClick={loadOfferDocuments} className="text-purple-700 hover:text-purple-900 text-[11px] underline" title="Change Offer List">Change</button>
              </div>
            ) : (
              <button onClick={loadOfferDocuments} className="text-purple-600 hover:text-purple-800 text-xs font-semibold underline mt-0.5 block">
                + Add Offer List
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Guided 6-Step Inspection Workflow */}
      <div className="mb-4 space-y-2.5">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {workflowSteps.map(step => {
            const isCurrent = step.num === activeStep.num;
            return (
              <button
                key={step.num}
                type="button"
                onClick={() => handleTabChange(step.keys[0])}
                className={`p-2.5 rounded-xl border text-left transition flex flex-col justify-between ${
                  isCurrent
                    ? 'bg-blue-600 text-white border-blue-600 shadow-sm ring-2 ring-blue-300/60'
                    : step.done
                    ? 'bg-emerald-50/70 text-emerald-950 border-emerald-200 hover:border-emerald-400'
                    : 'bg-white text-slate-700 border-slate-200 hover:border-blue-300 hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between gap-1 mb-1">
                  <span className={`text-[10px] font-extrabold uppercase tracking-wider px-1.5 py-0.5 rounded ${
                    isCurrent ? 'bg-blue-500 text-white' : step.done ? 'bg-emerald-200 text-emerald-900' : 'bg-slate-100 text-slate-600'
                  }`}>
                    Step {step.num}
                  </span>
                  {step.done && <span className={isCurrent ? 'text-white text-xs' : 'text-emerald-600 text-xs'}>✓</span>}
                </div>
                <div className="font-bold text-xs leading-tight">{step.title}</div>
                <div className={`text-[10px] mt-0.5 line-clamp-1 ${isCurrent ? 'text-blue-100' : 'text-slate-500'}`}>
                  {step.subtitle}
                </div>
              </button>
            );
          })}
        </div>

        {/* Sub-views inside active step + Next/Prev */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl px-3 py-2">
          <div className="flex flex-wrap gap-1.5">
            {activeStep.keys.map(k => {
              const t = tabs.find(tb => tb.key === k);
              if (!t) return null;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => handleTabChange(t.key)}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition whitespace-nowrap ${
                    activeTab === t.key
                      ? 'bg-slate-900 text-white shadow-2xs'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-1.5">
            {activeStepIdx > 0 && (
              <button
                type="button"
                onClick={() => handleTabChange(workflowSteps[activeStepIdx - 1].keys[0])}
                className="px-2.5 py-1 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg transition"
              >
                ← Prev Step
              </button>
            )}
            {activeStepIdx < workflowSteps.length - 1 && (
              <button
                type="button"
                onClick={() => handleTabChange(workflowSteps[activeStepIdx + 1].keys[0])}
                className="px-3 py-1 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition"
              >
                Next: {workflowSteps[activeStepIdx + 1].title} →
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Tab Content */}
      {aiWarnings.length > 0 && (
        <div className="mb-4 bg-violet-50 border border-violet-200 rounded-xl p-4 text-xs text-violet-900 space-y-1">
          <div className="flex items-center justify-between">
            <span className="font-bold flex items-center gap-1.5">✨ AI Cross-Document Validation Notes ({aiWarnings.length})</span>
            <button type="button" onClick={() => setAiWarnings([])} className="text-violet-600 hover:underline font-semibold">Dismiss</button>
          </div>
          <ul className="list-disc pl-5 space-y-0.5 text-violet-800">
            {aiWarnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        </div>
      )}
      <div className="bg-white rounded-xl border border-slate-200 p-6">
        {activeTab === 'overview' && <OverviewTab inspection={inspection} onValidate={async () => {
          const r = await API.validateInspection(id!);
          setValidation(r.data);
        }} validation={validation} onOpenRfiModal={loadRfiDocuments} onOpenItpModal={loadItpDocuments} onOpenOfferModal={loadOfferDocuments} onRecallRfi={handleRecallRfi} recallingRfi={recallingRfi} onOpenEditDetailsModal={openEditDetailsModal} onAutofillSummary={handleAutofillSummary} autofillingSummary={autofillingSummary} onAiSynthesize={handleAiSynthesize} aiSynthesizing={aiSynthesizing} />}
        {activeTab === 'docs' && <InspectionDocumentsTab inspection={inspection} onReload={load} onAiSynthesize={handleAiSynthesize} aiSynthesizing={aiSynthesizing} />}
        {activeTab === 'items' && <ItemsTab inspection={inspection} onReload={load} onOpenRfiModal={loadRfiDocuments} onOpenOfferModal={loadOfferDocuments} onRecallRfi={handleRecallRfi} recallingRfi={recallingRfi} />}
        {activeTab === 'activities' && <ActivitiesTab inspection={inspection} onReload={load} onOpenRfiModal={loadRfiDocuments} onOpenItpModal={loadItpDocuments} onOpenOfferModal={loadOfferDocuments} />}
        {activeTab === 'results' && <ResultsTab inspection={inspection} onReload={load} />}
        {activeTab === 'instruments' && <InstrumentsTab inspection={inspection} onReload={load} />}
        {activeTab === 'attendees' && <AttendeesTab inspection={inspection} onReload={load} />}
        {activeTab === 'photos' && <PhotosTab inspection={inspection} onReload={load} />}
        {activeTab === 'observations' && <ObservationsTab inspection={inspection} onReload={load} />}
        {activeTab === 'report' && <ReportTab inspection={inspection} onReload={load} onOpenTimesheet={() => handleTabChange('timesheet')} />}
        {activeTab === 'timesheet' && <TimesheetTab inspection={inspection} onReload={load} />}
      </div>

      {/* RFI Import Modal (Accessible from all tabs) */}
      {showRfiModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-xl w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-3 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>📄</span> Select or Upload RFI Document
              </h3>
              <button onClick={() => setShowRfiModal(false)} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>

            <p className="text-sm text-slate-600">
              Select or upload a Request For Inspection (RFI) to extract materials, valves, equipment tags, and project metadata. Only materials from the RFI will be considered.
            </p>

            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {rfiDocs.length === 0 ? (
                <div className="p-4 text-center bg-slate-50 rounded-xl border border-dashed border-slate-200 space-y-2">
                  <p className="text-sm text-slate-500">No RFI documents found in this project yet.</p>
                  <p className="text-xs text-slate-400">Upload a new RFI file below.</p>
                </div>
              ) : (
                rfiDocs.map((doc: any) => {
                  const isCurrent = inspection.rfiDocumentId === doc.id;
                  const isRfi = doc.documentType === 'RFI' || doc.originalFilename.toLowerCase().includes('rfi');
                  return (
                    <div key={doc.id} className={`flex items-center justify-between p-3 border rounded-xl transition ${isCurrent ? 'border-blue-500 bg-blue-50/40' : 'border-slate-200 hover:bg-slate-50'}`}>
                      <div className="flex-1 mr-3 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="font-semibold text-sm text-slate-800 truncate" title={doc.originalFilename}>{doc.originalFilename}</p>
                          {isCurrent && <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800">Current</span>}
                          {isRfi && !isCurrent && <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-700">RFI</span>}
                        </div>
                        <p className="text-xs text-slate-500">{doc.documentType} • {(doc.fileSizeBytes / 1024).toFixed(0)} KB {doc.isVerified ? '• ✅ Processed' : ''}</p>
                      </div>
                      <button
                        onClick={() => handleImportRfi(doc.id)}
                        disabled={importingRfi}
                        className="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition disabled:opacity-50 whitespace-nowrap"
                      >
                        {importingRfi ? 'Importing...' : isCurrent ? 'Re-import' : 'Import Materials'}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="pt-3 border-t border-slate-100 flex items-center justify-between">
              <label className={`bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 px-4 py-2 rounded-xl text-sm font-semibold cursor-pointer transition ${uploadingRfi ? 'opacity-50' : ''}`}>
                {uploadingRfi ? 'Uploading...' : '📤 Upload New RFI (.pdf, .docx, .xlsx, .csv)'}
                <input type="file" accept=".pdf,.docx,.doc,.xlsx,.xls,.csv" onChange={handleUploadAndImportRfi} className="hidden" />
              </label>
              <button onClick={() => setShowRfiModal(false)} className="text-slate-500 hover:text-slate-700 text-sm font-medium">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* ITP Import Modal */}
      {showItpModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-xl w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-3 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>📋</span> Select or Upload ITP Document
              </h3>
              <button onClick={() => setShowItpModal(false)} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>

            <p className="text-sm text-slate-600">
              Select or upload an approved Inspection &amp; Test Plan (ITP) to extract clauses, inspection activities, intervention levels, and acceptance criteria into this inspection.
            </p>

            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {itpDocs.length === 0 ? (
                <div className="p-4 text-center bg-slate-50 rounded-xl border border-dashed border-slate-200 space-y-2">
                  <p className="text-sm text-slate-500">No ITP documents found in this project yet.</p>
                  <p className="text-xs text-slate-400">Upload an ITP document below to extract activities.</p>
                </div>
              ) : (
                itpDocs.map((doc: any) => {
                  const isCurrent = inspection.itpDocumentId === doc.id;
                  const isItp = doc.documentType === 'ITP' || doc.originalFilename.toLowerCase().includes('itp');
                  return (
                    <div key={doc.id} className={`flex items-center justify-between p-3 border rounded-xl transition ${isCurrent ? 'border-emerald-500 bg-emerald-50/40' : 'border-slate-200 hover:bg-slate-50'}`}>
                      <div className="flex-1 mr-3 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="font-semibold text-sm text-slate-800 truncate" title={doc.originalFilename}>{doc.originalFilename}</p>
                          {isCurrent && <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">Current</span>}
                          {isItp && !isCurrent && <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-green-100 text-green-700">ITP</span>}
                        </div>
                        <p className="text-xs text-slate-500">{doc.documentType} • {(doc.fileSizeBytes / 1024).toFixed(0)} KB {doc.isVerified ? '• ✅ Processed' : ''}</p>
                      </div>
                      <button
                        onClick={() => handleImportItp(doc.id)}
                        disabled={importingItp}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition disabled:opacity-50 whitespace-nowrap"
                      >
                        {importingItp ? 'Importing...' : isCurrent ? 'Re-import' : 'Import Activities'}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="pt-3 border-t border-slate-100 flex items-center justify-between">
              <label className={`bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 px-4 py-2 rounded-xl text-sm font-semibold cursor-pointer transition ${uploadingItp ? 'opacity-50' : ''}`}>
                {uploadingItp ? 'Uploading...' : '📤 Upload New ITP (.pdf, .docx, .doc)'}
                <input type="file" accept=".pdf,.docx,.doc,.xlsx,.xls,.csv" onChange={handleUploadAndImportItp} className="hidden" />
              </label>
              <button onClick={() => setShowItpModal(false)} className="text-slate-500 hover:text-slate-700 text-sm font-medium">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Location Modal */}
      {showEditLocationModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>📍</span> Edit Inspection Location
              </h3>
              <button onClick={handleCloseLocationModal} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <p className="text-sm text-slate-600">
              Select a previously entered location from the auto dropdown or type a new one. Newly entered locations will automatically be saved for future searches.
            </p>
            <div className="py-2">
              <AutocompleteInput
                label="Location"
                category="location"
                value={editLocationValue}
                onChange={setEditLocationValue}
                placeholder="e.g. Meladoor, Kerala or Jebel Ali, Dubai"
                required
              />
            </div>
            <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
              <button
                type="button"
                onClick={handleCloseLocationModal}
                className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveLocation}
                disabled={savingLocation || !editLocationValue.trim()}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold disabled:opacity-50"
              >
                {savingLocation ? 'Saving...' : 'Save Location'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Scope, Supplier & Inspection Details Modal */}
      {showEditDetailsModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-2xl w-full p-6 shadow-2xl border border-slate-200 space-y-4 my-8 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>✏️</span> Edit Inspection, Supplier &amp; Scope Details
              </h3>
              <button onClick={handleCloseDetailsModal} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs px-3.5 py-2 rounded-xl flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                <strong>Zero-Data-Loss Active:</strong> Changes are backed up locally. This window automatically reopens across updates &amp; reloads.
              </span>
            </div>
            <form onSubmit={handleSaveDetails} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <AutocompleteInput
                  label="Supplier Name"
                  category="supplier"
                  value={detailsForm.supplierName}
                  onChange={v => setDetailsForm({ ...detailsForm, supplierName: v })}
                  placeholder="e.g. KSB MIL Controls Limited"
                  required
                />
                <Input
                  label="Supplier Address"
                  value={detailsForm.supplierAddress}
                  onChange={v => setDetailsForm({ ...detailsForm, supplierAddress: v })}
                  placeholder="e.g. Meladoor, Annamanada - 680741, Kerala"
                />
                <AutocompleteInput
                  label="Inspection Location"
                  category="location"
                  value={detailsForm.location}
                  onChange={v => setDetailsForm({ ...detailsForm, location: v })}
                  placeholder="e.g. Meladoor, Kerala"
                  required
                />
                <AutocompleteInput
                  label="Customer Name"
                  category="customer"
                  value={detailsForm.customerName}
                  onChange={v => setDetailsForm({ ...detailsForm, customerName: v })}
                  placeholder="e.g. ADNOC Onshore"
                  required
                />
                <Input
                  label="Customer Address"
                  value={detailsForm.customerAddress}
                  onChange={v => setDetailsForm({ ...detailsForm, customerAddress: v })}
                  placeholder="e.g. P.O. Box 270, Abu Dhabi, UAE"
                />
                <Input
                  label="Contractor PO Number"
                  value={detailsForm.poNumber}
                  onChange={v => setDetailsForm({ ...detailsForm, poNumber: v })}
                  placeholder="e.g. 04108-PM-INST-008"
                />
                <div className="md:col-span-2">
                  <Input
                    label="Project Name"
                    value={detailsForm.projectName}
                    onChange={v => setDetailsForm({ ...detailsForm, projectName: v })}
                    placeholder="e.g. EPC for SE AiP5 Project (On plot) - ASAB/SAHIL (Package 1)"
                  />
                </div>
                <div className="md:col-span-2">
                  <Input
                    label="Materials / Scope Description (Section 2.0)"
                    value={detailsForm.materialDescription}
                    onChange={v => setDetailsForm({ ...detailsForm, materialDescription: v })}
                    placeholder="e.g. CONTROL VALVES AND ITS COMPONENTS"
                    required
                  />
                </div>
                <Input
                  label="ITP Number Reference"
                  value={detailsForm.itpNumber}
                  onChange={v => setDetailsForm({ ...detailsForm, itpNumber: v })}
                  placeholder="e.g. P30339B-30-99-52-4607"
                />
                <Input
                  label="ITP Revision"
                  value={detailsForm.itpRevision}
                  onChange={v => setDetailsForm({ ...detailsForm, itpRevision: v })}
                  placeholder="e.g. Rev C"
                />
                <Input
                  label="Report Number"
                  value={detailsForm.reportNumber}
                  onChange={v => setDetailsForm({ ...detailsForm, reportNumber: v })}
                  placeholder="e.g. 001"
                />
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Inspection Disposition</label>
                  <select
                    value={detailsForm.disposition}
                    onChange={e => setDetailsForm({ ...detailsForm, disposition: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-sm"
                  >
                    <option value="Acceptable">Acceptable</option>
                    <option value="Nonconformance(s) Identified">Nonconformance(s) Identified</option>
                    <option value="Placed on Hold">Placed on Hold</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-sm font-medium text-slate-700">Inspection Summary Narrative (Page 1 &amp; Flash Report)</label>
                    <button
                      type="button"
                      onClick={handleAutofillSummary}
                      disabled={autofillingSummary}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md transition shadow-xs disabled:opacity-50"
                      title="Synthesize engineering narrative from approved ITP, materials, vendor, and location"
                    >
                      <span>⚡</span> {autofillingSummary ? 'Synthesizing...' : 'Autofill from ITP & Items'}
                    </button>
                  </div>
                  <textarea
                    value={detailsForm.summaryNarrative}
                    onChange={e => setDetailsForm({ ...detailsForm, summaryNarrative: e.target.value })}
                    rows={4}
                    placeholder="Leave blank to auto-synthesize from attended ITP clauses and offered items, or click Autofill."
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm"
                  />
                </div>
              </div>
              <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={handleCloseDetailsModal}
                  className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingDetails}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold shadow-sm transition disabled:opacity-50"
                >
                  {savingDetails ? 'Saving Changes...' : 'Save All Details'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Customer Offer List Modal */}
      <OfferListModal
        inspection={inspection}
        offerDocs={offerDocs}
        isOpen={showOfferModal}
        onClose={() => setShowOfferModal(false)}
        onReload={load}
      />

      {/* Change Report Format Modal */}
      <ChangeFormatModal
        inspection={inspection}
        isOpen={showFormatModal}
        onClose={() => setShowFormatModal(false)}
        onReload={load}
      />
    </div>
  );
}

// Modal: Customer Offer List & Auto-Selection
function OfferListModal({ inspection, offerDocs, isOpen, onClose, onReload }: { inspection: any; offerDocs: any[]; isOpen: boolean; onClose: () => void; onReload: () => void }) {
  if (!isOpen) return null;

  const [inputMode, setInputMode] = useState<'upload' | 'paste' | 'existing'>('upload');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState('');
  const [selectedDocId, setSelectedDocId] = useState('');
  const [offerReference, setOfferReference] = useState(inspection.offerReference || '');
  
  const [analyzing, setAnalyzing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [parseResult, setParseResult] = useState<any | null>(null);

  // Selection states
  const [selectedItemIds, setSelectedItemIds] = useState<Set<string>>(new Set());
  const [selectedActivityIds, setSelectedActivityIds] = useState<Set<string>>(new Set());
  const [selectedNewItemIndexes, setSelectedNewItemIndexes] = useState<Set<number>>(new Set());
  const [addNewItems, setAddNewItems] = useState(true);
  const [addNewActivities, setAddNewActivities] = useState(true);
  const [activeTab, setActiveTab] = useState<'items' | 'activities'>('items');
  const [itemSearch, setItemSearch] = useState('');
  const [actSearch, setActSearch] = useState('');

  const allItems = inspection.items || [];
  const allActivities = inspection.activities || [];

  const handleAnalyze = async () => {
    if (inputMode === 'upload' && !selectedFile) {
      alert('Please select a file to upload and analyze.');
      return;
    }
    if (inputMode === 'paste' && !pastedText.trim()) {
      alert('Please paste customer offer letter text.');
      return;
    }
    if (inputMode === 'existing' && !selectedDocId) {
      alert('Please select an existing document from the project.');
      return;
    }

    setAnalyzing(true);
    setParseResult(null);

    try {
      let res;
      if (inputMode === 'upload' && selectedFile) {
        const fd = new FormData();
        fd.append('file', selectedFile);
        if (inspection.projectId) fd.append('projectId', inspection.projectId);
        if (offerReference) fd.append('offerReference', offerReference);
        res = await API.parseOfferList(inspection.id, fd);
      } else if (inputMode === 'paste') {
        res = await API.parseOfferList(inspection.id, {
          offerText: pastedText,
          offerReference,
        });
      } else {
        res = await API.parseOfferList(inspection.id, {
          documentId: selectedDocId,
          offerReference,
        });
      }

      const data = res.data;
      setParseResult(data);
      if (data.matchedItemIds) {
        setSelectedItemIds(new Set(data.matchedItemIds));
      }
      if (data.matchedActivityIds) {
        setSelectedActivityIds(new Set(data.matchedActivityIds));
      }
      if (data.newItems && Array.isArray(data.newItems)) {
        setSelectedNewItemIndexes(new Set(data.newItems.map((_: any, idx: number) => idx)));
      }
      if (!offerReference && data.offerReference) {
        setOfferReference(data.offerReference);
      }
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to analyze offer list');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleApply = async () => {
    setApplying(true);
    try {
      const isPrimary = parseResult?.allOfferItemsAsPrimary || (allItems.length === 0 && parseResult?.newItems?.length > 0);
      const payload: any = {
        documentId: parseResult?.documentId || (inputMode === 'existing' ? selectedDocId : undefined),
        offerReference: offerReference || (selectedFile?.name) || 'Customer Offer List',
        selectedItemIds: Array.from(selectedItemIds),
        selectedActivityIds: Array.from(selectedActivityIds),
        allOfferItemsAsPrimary: isPrimary,
        customerName: parseResult?.customerName,
        customerPoNumber: parseResult?.poNumber,
        supplierName: parseResult?.supplierName,
      };

      if (isPrimary) {
        payload.newItems = (parseResult?.newItems || []).filter((_: any, idx: number) => selectedNewItemIndexes.has(idx));
      } else if (addNewItems && parseResult?.newItems?.length > 0) {
        payload.newItems = (parseResult?.newItems || []).filter((_: any, idx: number) => selectedNewItemIndexes.has(idx));
      }
      if (addNewActivities && parseResult?.newActivities?.length > 0) {
        payload.newActivities = parseResult.newActivities;
      }

      const res = await API.applyOfferList(inspection.id, payload);
      alert(res.data.message || 'Successfully applied offer list selections!');
      onReload();
      onClose();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to apply offer list');
    } finally {
      setApplying(false);
    }
  };

  const toggleItem = (id: string) => {
    setSelectedItemIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleNewItem = (idx: number) => {
    setSelectedNewItemIndexes(prev => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const selectAllNewItems = () => {
    if (parseResult?.newItems) {
      setSelectedNewItemIndexes(new Set(parseResult.newItems.map((_: any, idx: number) => idx)));
    }
  };

  const deselectAllNewItems = () => {
    setSelectedNewItemIndexes(new Set());
  };

  const toggleActivity = (id: string) => {
    setSelectedActivityIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllMatchedItems = () => {
    if (parseResult?.matchedItemIds) {
      setSelectedItemIds(new Set(parseResult.matchedItemIds));
    }
  };

  const selectAllItems = () => {
    setSelectedItemIds(new Set(allItems.map((i: any) => i.id)));
  };

  const deselectAllItems = () => {
    setSelectedItemIds(new Set());
  };

  const selectAllMatchedActivities = () => {
    if (parseResult?.matchedActivityIds) {
      setSelectedActivityIds(new Set(parseResult.matchedActivityIds));
    }
  };

  const selectAllActivities = () => {
    setSelectedActivityIds(new Set(allActivities.map((a: any) => a.id)));
  };

  const deselectAllActivities = () => {
    setSelectedActivityIds(new Set());
  };

  // Filtered lists
  const filteredItems = allItems.filter((i: any) => {
    if (!itemSearch) return true;
    const q = itemSearch.toLowerCase();
    return (
      (i.tagNumber || '').toLowerCase().includes(q) ||
      (i.serialNumber || '').toLowerCase().includes(q) ||
      (i.poItemNo || '').toLowerCase().includes(q) ||
      (i.itemName || '').toLowerCase().includes(q)
    );
  });

  const filteredActivities = allActivities.filter((a: any) => {
    if (!actSearch) return true;
    const q = actSearch.toLowerCase();
    return (
      (a.clauseNumber || '').toLowerCase().includes(q) ||
      (a.activityName || '').toLowerCase().includes(q)
    );
  });

  const offeredCount = selectedItemIds.size;
  const omittedCount = allItems.length - offeredCount;
  const matchedActCount = selectedActivityIds.size;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50">
      <div className="bg-white rounded-2xl max-w-4xl w-full max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden">
        {/* Header */}
        <div className="flex justify-between items-center px-6 py-4 border-b border-slate-100 bg-gradient-to-r from-purple-50 via-white to-indigo-50">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-600 text-white flex items-center justify-center text-lg font-bold shadow-sm">
              📜
            </div>
            <div>
              <h3 className="font-bold text-lg text-slate-800">Customer Offer List &amp; Auto-Selection</h3>
              <p className="text-xs text-slate-500">Auto-detect and select offered valves and scope activities from customer offer letter</p>
            </div>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 font-bold p-1 rounded-lg hover:bg-slate-100 transition">✕</button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Step 1: Input method tabs */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold uppercase tracking-wider text-slate-500">
                1. Provide Offer Letter / Scope
              </label>
              <div className="flex rounded-lg border border-slate-200 p-0.5 bg-slate-50">
                <button
                  type="button"
                  onClick={() => setInputMode('upload')}
                  className={`px-3 py-1 text-xs font-semibold rounded-md transition ${inputMode === 'upload' ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  📤 Upload File
                </button>
                <button
                  type="button"
                  onClick={() => setInputMode('paste')}
                  className={`px-3 py-1 text-xs font-semibold rounded-md transition ${inputMode === 'paste' ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  📝 Paste Text
                </button>
                <button
                  type="button"
                  onClick={() => setInputMode('existing')}
                  className={`px-3 py-1 text-xs font-semibold rounded-md transition ${inputMode === 'existing' ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  📁 Existing Doc
                </button>
              </div>
            </div>

            {inputMode === 'upload' && (
              <div className="border-2 border-dashed border-purple-200 rounded-xl p-5 text-center bg-purple-50/20 hover:bg-purple-50/40 transition">
                <input
                  type="file"
                  id="offer-file-input"
                  accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.txt"
                  onChange={e => setSelectedFile(e.target.files?.[0] || null)}
                  className="hidden"
                />
                <label htmlFor="offer-file-input" className="cursor-pointer block space-y-2">
                  <div className="text-3xl">📄</div>
                  {selectedFile ? (
                    <div>
                      <p className="text-sm font-bold text-purple-700">{selectedFile.name}</p>
                      <p className="text-xs text-slate-500">{(selectedFile.size / 1024).toFixed(1)} KB — Click to change file</p>
                    </div>
                  ) : (
                    <div>
                      <p className="text-sm font-semibold text-purple-800">Click to select customer offer letter</p>
                      <p className="text-xs text-slate-400 mt-1">Supports PDF, DOCX, XLSX, XLS, CSV, or TXT</p>
                    </div>
                  )}
                </label>
              </div>
            )}

            {inputMode === 'paste' && (
              <div className="space-y-1">
                <textarea
                  value={pastedText}
                  onChange={e => setPastedText(e.target.value)}
                  rows={6}
                  placeholder={`Paste customer offer email, letter text, or schedule here...\n\nExample:\nWe offer following control valves for inspection on 26/09/2026:\nItem 1: 14-01-FCV-1601-01A (SL # 25009567)\nItem 2: 14-01-FCV-1601-01B (SL # 25009568)\nScope of testing:\nClause 4.1(a) Hydrostatic test\nClause 4.2(b) Seat leakage test`}
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm font-mono focus:ring-2 focus:ring-purple-500 focus:border-purple-500 bg-white"
                />
                <p className="text-xs text-slate-400">The intelligent parser will extract valve tags, serial numbers, PO items, and ITP clause numbers directly from this text.</p>
              </div>
            )}

            {inputMode === 'existing' && (
              <div className="space-y-2 max-h-48 overflow-y-auto border border-slate-200 rounded-xl p-2 bg-slate-50">
                {offerDocs.length === 0 ? (
                  <p className="text-center text-xs text-slate-500 py-4">No documents found in project. Switch to Upload or Paste.</p>
                ) : (
                  offerDocs.map((doc: any) => {
                    const isSelected = selectedDocId === doc.id;
                    const isOffer = (doc.documentType === 'OFFER_LIST' || doc.originalFilename.toLowerCase().includes('offer'));
                    return (
                      <div
                        key={doc.id}
                        onClick={() => setSelectedDocId(doc.id)}
                        className={`p-3 rounded-lg border cursor-pointer transition flex items-center justify-between ${isSelected ? 'border-purple-600 bg-purple-50' : 'border-slate-200 bg-white hover:bg-slate-50'}`}
                      >
                        <div className="min-w-0 mr-2">
                          <p className="font-semibold text-xs text-slate-800 truncate" title={doc.originalFilename}>
                            {doc.originalFilename}
                          </p>
                          <p className="text-[11px] text-slate-500">{doc.documentType} • {(doc.fileSizeBytes / 1024).toFixed(0)} KB</p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {isOffer && <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-700">Offer</span>}
                          <input type="radio" checked={isSelected} onChange={() => setSelectedDocId(doc.id)} className="text-purple-600" />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* Offer Reference and Analyze Button */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-3 pt-2">
              <div className="flex-1">
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Offer Reference / Subject (Optional)
                </label>
                <input
                  type="text"
                  value={offerReference}
                  onChange={e => setOfferReference(e.target.value)}
                  placeholder="e.g. Email dated 25-09-2026 / Offer Ref # OL-4441"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:ring-2 focus:ring-purple-500"
                />
              </div>
              <button
                type="button"
                onClick={handleAnalyze}
                disabled={analyzing}
                className="bg-purple-600 hover:bg-purple-700 text-white px-5 py-2 rounded-lg text-sm font-bold shadow-sm transition disabled:opacity-50 flex items-center justify-center gap-2 whitespace-nowrap"
              >
                {analyzing ? (
                  <>
                    <span className="animate-spin">⏳</span>
                    <span>Analyzing Offer Scope...</span>
                  </>
                ) : (
                  <>
                    <span>🔍</span>
                    <span>Analyze Offer List</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Step 2: Analysis Results & Fine-Tuning */}
          {parseResult && (() => {
            const isFallbackPrimary = parseResult.allOfferItemsAsPrimary || (allItems.length === 0 && parseResult.newItems?.length > 0);
            const newItemsTotalQty = (parseResult.newItems || []).reduce((acc: number, it: any) => acc + (it.presentedQty || 0), 0);
            const newItemsSelectedQty = (parseResult.newItems || []).filter((_: any, idx: number) => selectedNewItemIndexes.has(idx)).reduce((acc: number, it: any) => acc + (it.presentedQty || 0), 0);

            return (
              <div className="space-y-4 pt-4 border-t border-slate-200">
                {parseResult.isScannedWithoutAi && (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900">
                    <strong>Scanned Document Detected:</strong> {parseResult.summary}
                  </div>
                )}
                {/* Fallback Banner if RFI had no details */}
                {isFallbackPrimary && (
                  <div className="p-3.5 bg-gradient-to-r from-purple-50 via-indigo-50 to-blue-50 border border-purple-200 rounded-xl text-xs text-purple-950 flex items-start gap-3 shadow-xs">
                    <span className="text-2xl leading-none">⚡</span>
                    <div>
                      <p className="font-bold text-sm text-purple-900">Material Fallback Active: Offer List Specifications Loaded</p>
                      <p className="text-purple-800 mt-1">
                        The RFI did not provide detailed material breakdown. Found <strong>{parseResult.newItems?.length || 0} material items</strong> with extracted references, specifications, materials, and quantities (Total: <strong>{newItemsTotalQty}</strong>) from the Customer Offer List.
                      </p>
                    </div>
                  </div>
                )}

                {/* Highlight summary cards */}
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="p-3 bg-purple-50 border border-purple-200 rounded-xl">
                    <span className="text-xs text-purple-600 font-bold block">Offered Items</span>
                    <span className="text-xl font-bold text-purple-900">
                      {isFallbackPrimary ? `${selectedNewItemIndexes.size} of ${parseResult.newItems?.length || 0}` : `${offeredCount} of ${allItems.length}`}
                    </span>
                    <span className="text-[11px] text-purple-700 block mt-0.5">
                      {isFallbackPrimary ? `(Total Qty: ${newItemsSelectedQty})` : `(${omittedCount} will be omitted)`}
                    </span>
                  </div>
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl">
                    <span className="text-xs text-emerald-600 font-bold block">Checklist Activities</span>
                    <span className="text-xl font-bold text-emerald-900">{matchedActCount} of {allActivities.length}</span>
                    <span className="text-[11px] text-emerald-700 block mt-0.5">Offered in scope</span>
                  </div>
                  <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl">
                    <span className="text-xs text-blue-600 font-bold block">Items / Tags in Offer</span>
                    <span className="text-xl font-bold text-blue-900">{isFallbackPrimary ? (parseResult.newItems?.length || 0) : (parseResult.offeredTags?.length || 0)}</span>
                    <span className="text-[11px] text-blue-700 block mt-0.5">Identified from document</span>
                  </div>
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl">
                    <span className="text-xs text-amber-600 font-bold block">Clauses in Offer</span>
                    <span className="text-xl font-bold text-amber-900">{parseResult.offeredClauses?.length || 0}</span>
                    <span className="text-[11px] text-amber-700 block mt-0.5">ITP clauses detected</span>
                  </div>
                </div>

                {/* Notice if new items detected (when NOT fallback) */}
                {!isFallbackPrimary && parseResult.newItems?.length > 0 && (
                  <div className="p-3 bg-indigo-50 border border-indigo-200 rounded-xl text-xs text-indigo-900 flex items-center justify-between gap-3">
                    <div>
                      <span className="font-bold">✨ {parseResult.newItems.length} New Valve(s) Detected in Offer:</span>{' '}
                      <span>{parseResult.newItems.map((n: any) => n.tagNumber).join(', ')}</span>
                    </div>
                    <label className="flex items-center gap-1.5 cursor-pointer font-bold whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={addNewItems}
                        onChange={e => setAddNewItems(e.target.checked)}
                        className="rounded text-indigo-600"
                      />
                      <span>Add to inspection</span>
                    </label>
                  </div>
                )}

                {/* Notice if new activities detected */}
                {parseResult.newActivities?.length > 0 && (
                  <div className="p-3 bg-purple-50 border border-purple-200 rounded-xl text-xs text-purple-900 flex items-center justify-between gap-3">
                    <div>
                      <span className="font-bold">✨ {parseResult.newActivities.length} New Activity / Clause(s) Detected in Offer:</span>{' '}
                      <span>{parseResult.newActivities.map((n: any) => `Clause ${n.clauseNumber}`).join(', ')}</span>
                    </div>
                    <label className="flex items-center gap-1.5 cursor-pointer font-bold whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={addNewActivities}
                        onChange={e => setAddNewActivities(e.target.checked)}
                        className="rounded text-purple-600"
                      />
                      <span>Add to inspection</span>
                    </label>
                  </div>
                )}

                {/* Selection Tabs */}
                <div className="space-y-3">
                  <div className="flex border-b border-slate-200 gap-4">
                    <button
                      type="button"
                      onClick={() => setActiveTab('items')}
                      className={`pb-2 text-sm font-bold border-b-2 transition ${activeTab === 'items' ? 'border-purple-600 text-purple-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
                    >
                      🔧 Offered Valves / Materials ({isFallbackPrimary ? `${selectedNewItemIndexes.size}/${parseResult.newItems?.length || 0}` : `${offeredCount}/${allItems.length}`})
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('activities')}
                      className={`pb-2 text-sm font-bold border-b-2 transition ${activeTab === 'activities' ? 'border-purple-600 text-purple-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
                    >
                      📋 Scope Activities ({matchedActCount}/{allActivities.length})
                    </button>
                  </div>

                  {/* Tab: Items */}
                  {activeTab === 'items' && (
                    <div className="space-y-3">
                      {isFallbackPrimary ? (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <input
                              type="text"
                              placeholder="Search offer items by drawing, desc, size, material..."
                              value={itemSearch}
                              onChange={e => setItemSearch(e.target.value)}
                              className="px-3 py-1.5 border border-slate-200 rounded-lg text-xs w-72"
                            />
                            <div className="flex items-center gap-1.5 text-xs">
                              <button
                                type="button"
                                onClick={selectAllNewItems}
                                className="px-2.5 py-1 bg-purple-50 text-purple-700 hover:bg-purple-100 rounded-md font-semibold border border-purple-200 transition"
                              >
                                Select All ({parseResult.newItems?.length || 0})
                              </button>
                              <button
                                type="button"
                                onClick={deselectAllNewItems}
                                className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-semibold transition"
                              >
                                Clear
                              </button>
                            </div>
                          </div>

                          <div className="border border-slate-200 rounded-xl overflow-hidden max-h-72 overflow-y-auto divide-y divide-slate-100 shadow-xs">
                            <table className="w-full text-left text-xs border-collapse">
                              <thead className="bg-slate-50 sticky top-0 text-[11px] font-bold text-slate-600 uppercase tracking-wider border-b border-slate-200">
                                <tr>
                                  <th className="py-2 px-3 w-10">Select</th>
                                  <th className="py-2 px-3 w-16">Item #</th>
                                  <th className="py-2 px-3">Drawing / Tag Ref</th>
                                  <th className="py-2 px-3">Description</th>
                                  <th className="py-2 px-3">Size &amp; Rating</th>
                                  <th className="py-2 px-3">Material</th>
                                  <th className="py-2 px-3 text-right">Offer Qty</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {((parseResult.newItems || []) as any[])
                                  .map((item: any, idx: number) => ({ ...item, _idx: idx }))
                                  .filter((item: any) => {
                                    if (!itemSearch) return true;
                                    const q = itemSearch.toLowerCase();
                                    return (
                                      (item.tagNumber || '').toLowerCase().includes(q) ||
                                      (item.poItemNo || '').toLowerCase().includes(q) ||
                                      (item.itemName || '').toLowerCase().includes(q) ||
                                      (item.bodyMaterial || '').toLowerCase().includes(q) ||
                                      (item.sizeInch || '').toLowerCase().includes(q) ||
                                      (item.rating || '').toLowerCase().includes(q)
                                    );
                                  })
                                  .map((item: any) => {
                                    const isSelected = selectedNewItemIndexes.has(item._idx);
                                    return (
                                      <tr
                                        key={item._idx}
                                        onClick={() => toggleNewItem(item._idx)}
                                        className={`cursor-pointer transition ${isSelected ? 'bg-purple-50/50 hover:bg-purple-50/80 font-medium' : 'bg-white hover:bg-slate-50 opacity-60'}`}
                                      >
                                        <td className="py-2 px-3" onClick={e => e.stopPropagation()}>
                                          <input
                                            type="checkbox"
                                            checked={isSelected}
                                            onChange={() => toggleNewItem(item._idx)}
                                            className="rounded text-purple-600 focus:ring-purple-500"
                                          />
                                        </td>
                                        <td className="py-2 px-3 font-mono text-slate-600">{item.poItemNo}</td>
                                        <td className="py-2 px-3 font-bold text-slate-800">{item.tagNumber}</td>
                                        <td className="py-2 px-3 text-slate-700">
                                          <div>{item.itemName}</div>
                                          {item.areaLocation && (
                                            <span className="inline-block mt-0.5 text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-medium">{item.areaLocation}</span>
                                          )}
                                        </td>
                                        <td className="py-2 px-3 text-slate-600 font-mono">{item.sizeInch} {item.rating}</td>
                                        <td className="py-2 px-3 text-slate-600">{item.bodyMaterial}</td>
                                        <td className="py-2 px-3 text-right font-bold text-purple-800">{item.presentedQty}</td>
                                      </tr>
                                    );
                                  })}
                              </tbody>
                            </table>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <input
                              type="text"
                              placeholder="Search items by tag, serial, PO..."
                              value={itemSearch}
                              onChange={e => setItemSearch(e.target.value)}
                              className="px-3 py-1.5 border border-slate-200 rounded-lg text-xs w-64"
                            />
                            <div className="flex items-center gap-1.5 text-xs">
                              <button
                                type="button"
                                onClick={selectAllMatchedItems}
                                className="px-2.5 py-1 bg-purple-50 text-purple-700 hover:bg-purple-100 rounded-md font-semibold border border-purple-200 transition"
                              >
                                Select Matched Only ({parseResult.matchedItemIds?.length || 0})
                              </button>
                              <button
                                type="button"
                                onClick={selectAllItems}
                                className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-semibold transition"
                              >
                                Select All
                              </button>
                              <button
                                type="button"
                                onClick={deselectAllItems}
                                className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-semibold transition"
                              >
                                Clear
                              </button>
                            </div>
                          </div>

                          <div className="border border-slate-200 rounded-xl overflow-hidden max-h-60 overflow-y-auto divide-y divide-slate-100">
                            {filteredItems.length === 0 ? (
                              <p className="p-4 text-center text-xs text-slate-500">No matching items found.</p>
                            ) : (
                              filteredItems.map((item: any) => {
                                const isOffered = selectedItemIds.has(item.id);
                                return (
                                  <div
                                    key={item.id}
                                    onClick={() => toggleItem(item.id)}
                                    className={`p-2.5 flex items-center justify-between text-xs cursor-pointer transition ${isOffered ? 'bg-purple-50/40 hover:bg-purple-50/70' : 'bg-white hover:bg-slate-50 opacity-60'}`}
                                  >
                                    <div className="flex items-center gap-3">
                                      <input
                                        type="checkbox"
                                        checked={isOffered}
                                        onChange={() => toggleItem(item.id)}
                                        className="rounded text-purple-600 focus:ring-purple-500"
                                      />
                                      <div>
                                        <span className="font-bold text-slate-800 text-xs">{item.tagNumber}</span>
                                        <span className="text-slate-500 ml-2 font-mono">PO: {item.poItemNo}</span>
                                        {item.serialNumber && <span className="text-slate-500 ml-2">SN: {item.serialNumber}</span>}
                                      </div>
                                    </div>
                                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${isOffered ? 'bg-green-100 text-green-800' : 'bg-slate-100 text-slate-600'}`}>
                                      {isOffered ? 'Offered this Visit' : 'Omitted (Qty: 0)'}
                                    </span>
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  )}

                {/* Tab: Activities */}
                {activeTab === 'activities' && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <input
                        type="text"
                        placeholder="Search activities by clause, name..."
                        value={actSearch}
                        onChange={e => setActSearch(e.target.value)}
                        className="px-3 py-1.5 border border-slate-200 rounded-lg text-xs w-64"
                      />
                      <div className="flex items-center gap-1.5 text-xs">
                        <button
                          type="button"
                          onClick={selectAllMatchedActivities}
                          className="px-2.5 py-1 bg-purple-50 text-purple-700 hover:bg-purple-100 rounded-md font-semibold border border-purple-200 transition"
                        >
                          Select Matched Only ({parseResult.matchedActivityIds?.length || 0})
                        </button>
                        <button
                          type="button"
                          onClick={selectAllActivities}
                          className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-semibold transition"
                        >
                          Select All
                        </button>
                        <button
                          type="button"
                          onClick={deselectAllActivities}
                          className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-semibold transition"
                        >
                          Clear
                        </button>
                      </div>
                    </div>

                    <div className="border border-slate-200 rounded-xl overflow-hidden max-h-60 overflow-y-auto divide-y divide-slate-100">
                      {filteredActivities.length === 0 ? (
                        <p className="p-4 text-center text-xs text-slate-500">No matching activities found.</p>
                      ) : (
                        filteredActivities.map((act: any) => {
                          const isSelected = selectedActivityIds.has(act.id);
                          return (
                            <div
                              key={act.id}
                              onClick={() => toggleActivity(act.id)}
                              className={`p-2.5 flex items-center justify-between text-xs cursor-pointer transition ${isSelected ? 'bg-purple-50/40 hover:bg-purple-50/70' : 'bg-white hover:bg-slate-50 opacity-60'}`}
                            >
                              <div className="flex items-center gap-3 min-w-0 mr-2">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => toggleActivity(act.id)}
                                  className="rounded text-purple-600 focus:ring-purple-500"
                                />
                                <div className="truncate">
                                  <span className="font-mono font-bold text-slate-800 bg-slate-100 px-1.5 py-0.5 rounded text-[11px] mr-2">
                                    {act.clauseNumber}
                                  </span>
                                  <span className="font-medium text-slate-800">{act.activityName}</span>
                                </div>
                              </div>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap ${isSelected ? 'bg-purple-100 text-purple-800' : 'bg-slate-100 text-slate-600'}`}>
                                {isSelected ? 'In Scope' : 'Omitted'}
                              </span>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })()}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
          <button
            type="button"
            onClick={onClose}
            className="text-slate-600 hover:text-slate-800 font-semibold text-sm px-4 py-2"
          >
            Cancel
          </button>

          {parseResult && (
            <button
              type="button"
              onClick={handleApply}
              disabled={applying}
              className="bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white px-6 py-2.5 rounded-xl font-bold text-sm shadow-md transition disabled:opacity-50 flex items-center gap-2"
            >
              {applying ? (
                <>
                  <span className="animate-spin">⏳</span>
                  <span>Applying Selections...</span>
                </>
              ) : (
                <>
                  <span>✅</span>
                  <span>Apply Offer List ({offeredCount} items, {matchedActCount} activities)</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// Modal: Change Report Format / Template
function ChangeFormatModal({ inspection, isOpen, onClose, onReload }: { inspection: any; isOpen: boolean; onClose: () => void; onReload: () => void }) {
  if (!isOpen) return null;
  const [templates, setTemplates] = useState<any[]>([]);
  const [selectedTemplate, setSelectedTemplate] = useState(inspection.selectedTemplate || 'master-template.docx');
  const [formatType, setFormatType] = useState(inspection.reportFormatType || 'IR');
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    API.getTemplates().then(r => setTemplates(r.data || [])).catch(() => {});
  }, []);

  const handleModalUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.[0]) return;
    const file = e.target.files[0];
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.docx') && !lower.endsWith('.doc')) {
      alert('Please upload a valid .docx or .doc format template');
      return;
    }
    setUploading(true);
    const fd = new FormData();
    fd.append('file', file);
    fd.append('formatType', formatType);
    try {
      const uploadRes = await API.uploadTemplate(fd);
      const chosenName = uploadRes.data?.name || file.name;
      const res = await API.getTemplates();
      setTemplates(res.data || []);
      setSelectedTemplate(chosenName);
      alert(`Format "${chosenName}" uploaded and selected! Click "Set Active Format" to apply.`);
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to upload format');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await API.updateInspection(inspection.id, {
        selectedTemplate,
        reportFormatType: formatType,
      });
      onReload();
      onClose();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update template format');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
      <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4">
        <div className="flex justify-between items-center pb-2 border-b border-slate-100">
          <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
            <span>📄</span> Select Report Format &amp; Template
          </h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
        </div>
        <p className="text-xs text-slate-500">
          Select which template and layout format should be used when rendering and exporting the Word (.docx) inspection report.
        </p>

        {/* Upload new format in modal */}
        <label className="flex items-center justify-center gap-2 p-3 bg-blue-50/60 border border-dashed border-blue-300 hover:border-blue-500 hover:bg-blue-50 rounded-xl cursor-pointer text-xs font-bold text-blue-700 transition">
          <span>{uploading ? '⏳' : '📤'}</span>
          <span>{uploading ? 'Uploading Format Template...' : '+ Upload New Format Template (.docx / .doc)'}</span>
          <input type="file" accept=".docx,.doc" onChange={handleModalUpload} className="hidden" disabled={uploading} />
        </label>

        <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
          {templates.map((tpl: any) => {
            const isSelected = selectedTemplate === tpl.name;
            const isFlash = tpl.type === 'FR';
            return (
              <div
                key={tpl.name}
                onClick={() => {
                  setSelectedTemplate(tpl.name);
                  setFormatType(tpl.type || (isFlash ? 'FR' : 'IR'));
                }}
                className={`p-3.5 rounded-xl border-2 cursor-pointer transition flex items-start gap-3 ${
                  isSelected
                    ? 'border-blue-600 bg-blue-50/30 ring-2 ring-blue-500/20'
                    : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                }`}
              >
                <div className="text-2xl mt-0.5">{isFlash ? '⚡' : '📄'}</div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-sm text-slate-800 truncate">{tpl.displayName || tpl.name}</span>
                    <span className={`text-[10px] font-extrabold px-1.5 py-0.5 rounded ${
                      isFlash ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-blue-100 text-blue-800 border border-blue-200'
                    }`}>
                      {tpl.type || 'IR'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">{tpl.description || (isFlash ? 'Flash summary report' : 'Full inspection report')}</p>
                </div>
                {isSelected && (
                  <span className="text-blue-600 font-bold text-lg">✓</span>
                )}
              </div>
            );
          })}
        </div>

        <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 border rounded-lg text-sm text-slate-600 hover:bg-slate-50 font-medium"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-bold shadow-xs transition disabled:opacity-50"
          >
            {saving ? 'Updating...' : 'Set Active Format'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Tab: Dedicated Inspection Documents & Multi-RFI repository
function InspectionDocumentsTab({ inspection, onReload, onAiSynthesize, aiSynthesizing }: { inspection: any; onReload: () => void; onAiSynthesize?: () => void; aiSynthesizing?: boolean }) {
  const [uploadingType, setUploadingType] = useState<string | null>(null);
  const [syncingDocId, setSyncingDocId] = useState<string | null>(null);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);
  const [settingFormatDocId, setSettingFormatDocId] = useState<string | null>(null);

  const docs = inspection.documents || [];
  const rfiDocs = docs.filter((d: any) => d.documentType === 'RFI' || d.originalFilename.toLowerCase().includes('rfi'));
  const itpDocs = docs.filter((d: any) => d.documentType === 'ITP' || d.originalFilename.toLowerCase().includes('itp') || d.originalFilename.toLowerCase().includes('plan'));
  const formatDocs = docs.filter((d: any) => d.documentType === 'INSPECTION_REPORT' || d.originalFilename.toLowerCase().includes('format') || d.originalFilename.toLowerCase().includes('report'));
  const otherDocs = docs.filter((d: any) => !rfiDocs.includes(d) && !itpDocs.includes(d) && !formatDocs.includes(d));

  const handleSetFormat = async (docId: string, filename: string) => {
    setSettingFormatDocId(docId);
    try {
      const res = await API.useDocumentAsTemplate(inspection.id, docId);
      alert(res.data?.message || `Format "${filename}" activated for this inspection!`);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to set document as template');
    } finally {
      setSettingFormatDocId(null);
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>, docType: string) => {
    const fileList = e.target.files ? Array.from(e.target.files) : [];
    if (fileList.length === 0) return;
    setUploadingType(docType);
    const syncNotes: string[] = [];
    const syncErrors: string[] = [];
    try {
      const CONCURRENCY = 3;
      for (let start = 0; start < fileList.length; start += CONCURRENCY) {
        const chunk = fileList.slice(start, start + CONCURRENCY);
        const results = await Promise.all(
          chunk.map(async (file) => {
            try {
              const fd = new FormData();
              fd.append('file', file);
              fd.append('documentType', docType);
              fd.append('inspectionId', inspection.id);
              if (inspection.projectId) fd.append('projectId', inspection.projectId);
              const res = await API.uploadInspectionDocument(inspection.id, fd);
              return { file, res, err: null as any };
            } catch (err: any) {
              return { file, res: null, err };
            }
          })
        );
        for (const item of results) {
          if (item.err) {
            syncErrors.push(`${item.file.name}: ${item.err?.response?.data?.error || item.err?.message || 'Upload failed'}`);
            continue;
          }
          const s = item.res?.data?.syncSummary;
          if (s?.error) {
            syncErrors.push(`${item.file.name}: ${s.error}`);
          } else if (s && (s.activitiesAdded || s.itemsAdded || s.enrichedCount)) {
            const parts: string[] = [];
            if (s.activitiesAdded) parts.push(`${s.activitiesAdded} activities`);
            if (s.enrichedCount) parts.push(`${s.enrichedCount} enriched`);
            if (s.itemsAdded) parts.push(`${s.itemsAdded} materials`);
            syncNotes.push(`${item.file.name}: ${parts.join(', ')}`);
          }
        }
      }
      onReload();
      if (syncErrors.length > 0) {
        alert(`Upload succeeded with extraction error(s):\n${syncErrors.join('\n')}`);
      } else if (syncNotes.length > 0) {
        alert(`Uploaded & synced:\n${syncNotes.join('\n')}`);
      }
    } catch (err: any) {
      alert(err.response?.data?.error || `Failed to upload ${docType}`);
    } finally {
      setUploadingType(null);
      e.target.value = '';
    }
  };

  const handleSyncRfi = async (docId: string) => {
    setSyncingDocId(docId);
    try {
      const res = await API.importRFI(inspection.id, docId);
      alert(res.data.message || 'RFI materials and activities successfully synced!');
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to sync RFI');
    } finally {
      setSyncingDocId(null);
    }
  };

  const handleSyncItp = async (docId: string) => {
    setSyncingDocId(docId);
    try {
      const res = await API.importITP(inspection.id, docId);
      alert(res.data.message || 'ITP activities successfully synced!');
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to sync ITP');
    } finally {
      setSyncingDocId(null);
    }
  };

  const handleDeleteDoc = async (docId: string, filename: string) => {
    if (!confirm(`Delete document "${filename}"?`)) return;
    setDeletingDocId(docId);
    try {
      await API.deleteDocument(docId);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete document');
    } finally {
      setDeletingDocId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Retention / Info Notice */}
      {inspection.retentionExpiryDate ? (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs text-amber-900 flex items-center justify-between gap-3 shadow-2xs">
          <div className="flex items-center gap-2">
            <span className="text-xl">⏳</span>
            <div>
              <p className="font-bold">5-Day Ephemeral Retention Active</p>
              <p className="text-amber-700">
                This inspection has been exported. To optimize storage, all uploaded files and report records will be purged on{' '}
                <span className="font-bold underline">{new Date(inspection.retentionExpiryDate).toLocaleString()}</span>.
              </p>
            </div>
          </div>
        </div>
      ) : (
        <div className="bg-blue-50/70 border border-blue-200 rounded-xl p-4 text-xs text-blue-900 flex flex-wrap items-center justify-between gap-3 shadow-2xs">
          <div className="flex items-center gap-3">
            <span className="text-2xl">💡</span>
            <div>
              <p className="font-bold text-sm text-blue-950">Per-Inspection Document Uploads &amp; Multi-RFI Support</p>
              <p className="text-blue-800 mt-0.5">
                Upload all company supporting docs (Test Reports, MTCs, Calibration Certs, Datasheets, GADs, RFI/ITP, Report Formats) below, then run AI Auto-Fill to populate every report section cleanly.
              </p>
            </div>
          </div>
          {onAiSynthesize && (
            <button
              type="button"
              onClick={onAiSynthesize}
              disabled={aiSynthesizing}
              className="px-3.5 py-2 bg-violet-600 hover:bg-violet-700 text-white rounded-lg text-xs font-bold shadow-xs transition disabled:opacity-50 shrink-0"
            >
              {aiSynthesizing ? '✨ AI Analyzing Docs...' : '✨ AI Auto-Fill Report from Docs'}
            </button>
          )}
        </div>
      )}

      {/* Quick Upload Boxes */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Upload RFI */}
        <label className={`p-4 rounded-xl border-2 border-dashed border-blue-300 hover:border-blue-500 bg-blue-50/30 hover:bg-blue-50 cursor-pointer transition flex flex-col items-center justify-center text-center group ${uploadingType === 'RFI' ? 'opacity-50 pointer-events-none' : ''}`}>
          <span className="text-2xl mb-1 group-hover:scale-110 transition">📄</span>
          <span className="font-bold text-sm text-blue-900">+ Upload RFI(s)</span>
          <span className="text-[11px] text-blue-600 mt-0.5">Multiple RFIs (.pdf, .docx, .xlsx)</span>
          <input type="file" multiple accept=".pdf,.docx,.doc,.xlsx,.xls,.csv" onChange={e => handleUpload(e, 'RFI')} className="hidden" />
          {uploadingType === 'RFI' && <span className="text-xs text-blue-600 font-bold mt-1">Uploading &amp; Parsing...</span>}
        </label>

        {/* Upload ITP */}
        <label className={`p-4 rounded-xl border-2 border-dashed border-emerald-300 hover:border-emerald-500 bg-emerald-50/30 hover:bg-emerald-50 cursor-pointer transition flex flex-col items-center justify-center text-center group ${uploadingType === 'ITP' ? 'opacity-50 pointer-events-none' : ''}`}>
          <span className="text-2xl mb-1 group-hover:scale-110 transition">📋</span>
          <span className="font-bold text-sm text-emerald-900">+ Upload ITP Plan</span>
          <span className="text-[11px] text-emerald-700 mt-0.5">Test Plan (.pdf, .docx, .xlsx)</span>
          <input type="file" accept=".pdf,.docx,.doc,.xlsx,.xls,.csv" onChange={e => handleUpload(e, 'ITP')} className="hidden" />
          {uploadingType === 'ITP' && <span className="text-xs text-emerald-600 font-bold mt-1">Uploading &amp; Extracting...</span>}
        </label>

        {/* Upload Report Format */}
        <label className={`p-4 rounded-xl border-2 border-dashed border-purple-300 hover:border-purple-500 bg-purple-50/30 hover:bg-purple-50 cursor-pointer transition flex flex-col items-center justify-center text-center group ${uploadingType === 'INSPECTION_REPORT' ? 'opacity-50 pointer-events-none' : ''}`}>
          <span className="text-2xl mb-1 group-hover:scale-110 transition">📝</span>
          <span className="font-bold text-sm text-purple-900">+ Upload Format</span>
          <span className="text-[11px] text-purple-700 mt-0.5">Report Template (.docx / .doc)</span>
          <input type="file" accept=".docx,.doc" onChange={e => handleUpload(e, 'INSPECTION_REPORT')} className="hidden" />
          {uploadingType === 'INSPECTION_REPORT' && <span className="text-xs text-purple-600 font-bold mt-1">Uploading &amp; Activating...</span>}
        </label>

        {/* Upload Other Docs */}
        <label className={`p-4 rounded-xl border-2 border-dashed border-slate-300 hover:border-slate-500 bg-slate-50 hover:bg-slate-100/70 cursor-pointer transition flex flex-col items-center justify-center text-center group ${uploadingType === 'OTHER' ? 'opacity-50 pointer-events-none' : ''}`}>
          <span className="text-2xl mb-1 group-hover:scale-110 transition">📎</span>
          <span className="font-bold text-sm text-slate-800">+ Other Docs</span>
          <span className="text-[11px] text-slate-500 mt-0.5">Drawings, Specs, Offer Lists</span>
          <input type="file" multiple accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.png,.jpg,.jpeg" onChange={e => handleUpload(e, 'OTHER')} className="hidden" />
          {uploadingType === 'OTHER' && <span className="text-xs text-slate-600 font-bold mt-1">Uploading...</span>}
        </label>
      </div>

      {/* Uploaded Documents List */}
      <div className="space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h4 className="font-bold text-sm text-slate-800 flex items-center gap-2">
            <span>📁</span> Inspection Documents ({docs.length})
          </h4>
          <div className="flex items-center gap-2 text-xs">
            <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-700 font-semibold border border-blue-200">
              {rfiDocs.length} RFI{rfiDocs.length === 1 ? '' : 's'}
            </span>
            <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200">
              {itpDocs.length} ITP{itpDocs.length === 1 ? '' : 's'}
            </span>
            <span className="px-2 py-0.5 rounded bg-purple-50 text-purple-700 font-semibold border border-purple-200">
              {formatDocs.length} Format{formatDocs.length === 1 ? '' : 's'}
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600 font-semibold border border-slate-200">
              {otherDocs.length} Other
            </span>
          </div>
        </div>

        {docs.length === 0 ? (
          <div className="text-center py-10 bg-slate-50 border border-slate-200 rounded-xl text-slate-500 text-sm">
            No documents uploaded directly to this inspection yet. Use the upload boxes above to add RFIs, ITPs, or technical specifications.
          </div>
        ) : (
          <div className="border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100 bg-white shadow-xs">
            {docs.map((doc: any) => {
              const isRfi = doc.documentType === 'RFI' || doc.originalFilename.toLowerCase().includes('rfi');
              const isItp = doc.documentType === 'ITP' || doc.originalFilename.toLowerCase().includes('itp');
              const isFormatDoc = doc.documentType === 'INSPECTION_REPORT' || doc.originalFilename.toLowerCase().endsWith('.docx') || doc.originalFilename.toLowerCase().endsWith('.doc');
              const isCurrentTemplate = inspection.selectedTemplate === doc.originalFilename || inspection.selectedTemplate === doc.originalFilename.replace(/\.doc$/i, '.docx');
              const extraction = doc.extractions?.[0];
              let parsedEx: any = null;
              if (extraction?.extractedData) {
                try {
                  parsedEx = typeof extraction.extractedData === 'string'
                    ? JSON.parse(extraction.extractedData)
                    : extraction.extractedData;
                } catch { parsedEx = null; }
              }
              const actList = parsedEx ? (parsedEx.activities || parsedEx.clauses || []) : [];
              const itemList = parsedEx ? (parsedEx.items || []) : [];

              return (
                <div key={doc.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/80 transition">
                  <div className="flex items-start gap-3 flex-1 min-w-0">
                    <span className="text-2xl mt-0.5">
                      {isRfi ? '📄' : isItp ? '📋' : isFormatDoc ? '📝' : '📎'}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <a
                          href={`/api/documents/${doc.id}/download`}
                          target="_blank"
                          rel="noreferrer"
                          className="font-bold text-sm text-blue-700 hover:text-blue-900 hover:underline truncate"
                          title={doc.originalFilename}
                        >
                          {doc.originalFilename}
                        </a>
                        <span className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full ${
                          isRfi
                            ? 'bg-blue-100 text-blue-800 border border-blue-200'
                            : isItp
                            ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                            : isFormatDoc
                            ? 'bg-purple-100 text-purple-800 border border-purple-200'
                            : 'bg-slate-100 text-slate-700 border border-slate-200'
                        }`}>
                          {doc.documentType}
                        </span>
                        {isCurrentTemplate && (
                          <span className="text-[10px] font-bold text-purple-800 bg-purple-100 px-2 py-0.5 rounded-full border border-purple-300">
                            ⭐ Active Report Format
                          </span>
                        )}
                        {doc.isVerified && (
                          <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200">
                            ✅ Extracted
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-3 text-xs text-slate-500 mt-1 flex-wrap">
                        <span>{(doc.fileSizeBytes / 1024).toFixed(0)} KB</span>
                        <span>•</span>
                        <span>Uploaded: {new Date(doc.uploadedAt).toLocaleString()}</span>
                        {parsedEx && !parsedEx.error && (
                          <>
                            <span>•</span>
                            <span className="text-slate-600 font-medium">
                              {Array.isArray(itemList) ? `${itemList.length} materials` : '0 materials'}
                              {Array.isArray(actList) ? ` • ${actList.length} activities` : ''}
                            </span>
                          </>
                        )}
                        {parsedEx?.error && (
                          <>
                            <span>•</span>
                            <span className="text-red-600 font-medium" title={parsedEx.error}>
                              ❌ Extraction error
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center flex-wrap">
                    {isFormatDoc && !isCurrentTemplate && (
                      <button
                        onClick={() => handleSetFormat(doc.id, doc.originalFilename)}
                        disabled={settingFormatDocId === doc.id}
                        className="px-3 py-1.5 bg-purple-50 hover:bg-purple-100 text-purple-800 border border-purple-200 rounded-lg text-xs font-bold transition disabled:opacity-50"
                        title="Use this document as the active Word report layout format"
                      >
                        {settingFormatDocId === doc.id ? 'Activating...' : '📝 Use as Format'}
                      </button>
                    )}
                    {isRfi && (
                      <button
                        onClick={() => handleSyncRfi(doc.id)}
                        disabled={syncingDocId === doc.id}
                        className="px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold transition disabled:opacity-50"
                        title="Re-extract and accumulate materials & activities from this RFI"
                      >
                        {syncingDocId === doc.id ? 'Syncing...' : '🔄 Sync Scope'}
                      </button>
                    )}
                    {isItp && (
                      <button
                        onClick={() => handleSyncItp(doc.id)}
                        disabled={syncingDocId === doc.id}
                        className="px-3 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-lg text-xs font-bold transition disabled:opacity-50"
                        title="Re-extract and accumulate ITP activities"
                      >
                        {syncingDocId === doc.id ? 'Syncing...' : '🔄 Sync ITP'}
                      </button>
                    )}
                    <a
                      href={`/api/documents/${doc.id}/download`}
                      target="_blank"
                      rel="noreferrer"
                      className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition"
                      title="Download original file"
                    >
                      ⬇️ Download
                    </a>
                    <button
                      onClick={() => handleDeleteDoc(doc.id, doc.originalFilename)}
                      disabled={deletingDocId === doc.id}
                      className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition"
                      title="Delete document"
                    >
                      🗑️
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// Tab: Overview
function OverviewTab({ inspection, onValidate, validation, onOpenRfiModal, onOpenItpModal, onOpenOfferModal, onRecallRfi, recallingRfi, onOpenEditDetailsModal, onAutofillSummary, autofillingSummary, onAiSynthesize, aiSynthesizing }: any) {
  const totalAct = inspection.activities?.length || 0;
  const doneAct = inspection.activities?.filter((a: any) => a.status === 'ACCEPTABLE' || a.status === 'NOT_ACCEPTABLE').length || 0;
  const pct = totalAct > 0 ? Math.round((doneAct / totalAct) * 100) : 0;

  return (
    <div className="space-y-6">
      {/* Referenced Project Documents & Scope */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-bold text-slate-800 text-sm flex items-center gap-2">
            <span>📄</span> Referenced Project Documents &amp; Scope
          </h4>
          <div className="flex items-center gap-2">
            {onOpenEditDetailsModal && (
              <button
                onClick={onOpenEditDetailsModal}
                className="text-xs font-semibold text-blue-700 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 border border-blue-200 px-3 py-1.5 rounded-lg shadow-xs transition flex items-center gap-1"
                title="Edit supplier, location, customer, scope description, and ITP references"
              >
                <span>✏️</span> Edit Scope &amp; Details
              </button>
            )}
            {inspection.rfiDocument && (
              <button
                onClick={onRecallRfi}
                disabled={recallingRfi}
                className="text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 px-3 py-1.5 rounded-lg shadow-xs transition flex items-center gap-1 disabled:opacity-50"
                title="Recall and re-sync materials from RFI"
              >
                <span>🔄</span> {recallingRfi ? 'Recalling...' : 'Recall RFI Data'}
              </button>
            )}
            <button
              onClick={onOpenRfiModal}
              className="text-xs font-semibold text-blue-600 hover:text-blue-800 bg-white border border-slate-200 px-3 py-1.5 rounded-lg shadow-xs hover:bg-slate-50 transition"
            >
              {inspection.rfiDocument ? '📄 Change RFI' : '📤 Upload / Link RFI'}
            </button>
            <button
              onClick={onOpenItpModal}
              className="text-xs font-semibold text-emerald-700 hover:text-emerald-900 bg-white border border-slate-200 px-3 py-1.5 rounded-lg shadow-xs hover:bg-slate-50 transition"
            >
              {inspection.itpDocument ? '📋 Change ITP' : '📤 Upload / Link ITP'}
            </button>
            <button
              onClick={onOpenOfferModal}
              className="text-xs font-semibold text-purple-700 hover:text-purple-900 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-3 py-1.5 rounded-lg shadow-xs transition flex items-center gap-1"
            >
              <span>📜</span> {inspection.offerDocument || inspection.offerReference ? 'Change Offer List' : '📜 Customer Offer List'}
            </button>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-5 gap-3 text-xs">
          <div className="bg-white p-3 rounded-lg border border-slate-200">
            <span className="text-slate-500 font-medium block mb-1">Linked RFI Document</span>
            {inspection.rfiDocument ? (
              <span className="font-bold text-blue-700 break-all">{inspection.rfiDocument.originalFilename}</span>
            ) : (
              <span className="text-slate-400 italic">None linked</span>
            )}
          </div>
          <div className="bg-white p-3 rounded-lg border border-slate-200">
            <div className="flex items-center justify-between mb-1">
              <span className="text-slate-500 font-medium block">Approved ITP</span>
              {onOpenEditDetailsModal && (
                <button type="button" onClick={onOpenEditDetailsModal} className="text-blue-600 hover:underline text-[11px] font-semibold">Edit</button>
              )}
            </div>
            <span className="font-semibold text-slate-800 block truncate" title={inspection.itpNumber || 'CV-L2-4441 QAP R3/SO'}>
              {inspection.itpNumber || 'CV-L2-4441 QAP R3/SO'} {inspection.itpRevision ? `(Rev ${inspection.itpRevision})` : ''}
            </span>
          </div>
          <div className="bg-white p-3 rounded-lg border border-slate-200">
            <div className="flex items-center justify-between mb-1">
              <span className="text-slate-500 font-medium block">Materials / Scope</span>
              {onOpenEditDetailsModal && (
                <button type="button" onClick={onOpenEditDetailsModal} className="text-blue-600 hover:underline text-[11px] font-semibold">Edit</button>
              )}
            </div>
            <span className="font-semibold text-slate-800 block truncate" title={inspection.materialDescription || ''}>
              {inspection.materialDescription || '—'}
            </span>
          </div>
          <div className="bg-white p-3 rounded-lg border border-slate-200">
            <div className="flex items-center justify-between mb-1">
              <span className="text-slate-500 font-medium block">Supplier &amp; Location</span>
              {onOpenEditDetailsModal && (
                <button type="button" onClick={onOpenEditDetailsModal} className="text-blue-600 hover:underline text-[11px] font-semibold">Edit</button>
              )}
            </div>
            <span className="font-semibold text-slate-800 block truncate" title={inspection.project?.supplierName}>{inspection.project?.supplierName || '—'}</span>
            <span className="text-slate-500 text-[11px] block truncate" title={inspection.location}>{inspection.location || '—'}</span>
          </div>
          <div className="bg-white p-3 rounded-lg border border-slate-200">
            <span className="text-slate-500 font-medium block mb-1">Customer Offer List</span>
            {inspection.offerDocument || inspection.offerReference ? (
              <span className="font-bold text-purple-700 break-all">{inspection.offerDocument?.originalFilename || inspection.offerReference}</span>
            ) : (
              <span className="text-slate-400 italic">None linked</span>
            )}
          </div>
        </div>
      </div>

      {/* Inspection Summary Narrative Card */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="font-bold text-slate-800 text-sm flex items-center gap-2">
              <span>📝</span> Inspection Summary Narrative (Report Page 1 &amp; Flash Report)
            </h4>
            <p className="text-xs text-slate-500">Auto-synthesized engineering narrative from approved ITP, accepted items, supplier and location.</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {onAiSynthesize && (
              <button
                type="button"
                onClick={onAiSynthesize}
                disabled={aiSynthesizing}
                className="text-xs font-semibold text-white bg-violet-600 hover:bg-violet-700 px-3 py-1.5 rounded-lg shadow-xs transition flex items-center gap-1.5 disabled:opacity-50"
              >
                <span>✨</span> {aiSynthesizing ? 'Synthesizing...' : 'AI Synthesize All Docs'}
              </button>
            )}
            {onAutofillSummary && (
              <button
                type="button"
                onClick={onAutofillSummary}
                disabled={autofillingSummary}
                className="text-xs font-semibold text-blue-700 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 border border-blue-200 px-3 py-1.5 rounded-lg shadow-xs transition flex items-center gap-1.5 disabled:opacity-50"
              >
                <span>⚡</span> {autofillingSummary ? 'Autofilling...' : 'Autofill Summary from ITP & Items'}
              </button>
            )}
            {onOpenEditDetailsModal && (
              <button
                type="button"
                onClick={onOpenEditDetailsModal}
                className="text-xs font-semibold text-slate-700 hover:text-slate-900 bg-white border border-slate-200 px-3 py-1.5 rounded-lg shadow-xs hover:bg-slate-50 transition flex items-center gap-1"
              >
                <span>✏️</span> Edit Narrative
              </button>
            )}
          </div>
        </div>
        <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-xs leading-relaxed text-slate-700 whitespace-pre-wrap font-sans">
          {inspection.summaryNarrative || (
            <span className="text-slate-400 italic">
              No custom narrative set yet. It will automatically synthesize during report generation, or click &quot;⚡ Autofill Summary from ITP &amp; Items&quot; above to preview and edit now.
            </span>
          )}
        </div>
      </div>

      <div>
        <h3 className="font-semibold text-slate-800 mb-3">Progress</h3>
        <div className="w-full bg-slate-200 rounded-full h-4">
          <div className="bg-blue-600 h-4 rounded-full transition-all" style={{ width: `${pct}%` }}></div>
        </div>
        <p className="text-sm text-slate-500 mt-1">{doneAct}/{totalAct} activities completed ({pct}%)</p>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <MiniStat label="Items" value={inspection.items?.length || 0} />
        <MiniStat label="Activities" value={totalAct} />
        <MiniStat label="Results" value={inspection.results?.length || 0} />
        <MiniStat label="Photos" value={inspection.photos?.length || 0} />
      </div>
      <div>
        <button onClick={onValidate} className="bg-orange-500 text-white px-4 py-2 rounded-lg hover:bg-orange-600 font-medium">🔍 Run Validation</button>
        {validation && (
          <div className="mt-4 space-y-2">
            {validation.errors?.map((e: string, i: number) => <div key={i} className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">❌ {e}</div>)}
            {validation.warnings?.map((w: string, i: number) => <div key={i} className="p-3 bg-yellow-50 border border-yellow-200 rounded-lg text-sm text-yellow-700">⚠️ {w}</div>)}
            {validation.errors?.length === 0 && validation.warnings?.length === 0 && <div className="p-3 bg-green-50 border border-green-200 rounded-lg text-sm text-green-700">✅ All validations passed!</div>}
          </div>
        )}
      </div>
    </div>
  );
}

function MiniStat({ label, value }: { label: string; value: number }) {
  return <div className="p-4 bg-slate-50 rounded-lg text-center"><p className="text-2xl font-bold text-slate-800">{value}</p><p className="text-sm text-slate-500">{label}</p></div>;
}

// Tab: Items / Offered Materials
function ItemsTab({ inspection, onReload, onOpenRfiModal, onOpenOfferModal, onRecallRfi, recallingRfi }: any) {
  const [showForm, setShowForm] = useState(() => {
    const win = getOpenWindow(`items_${inspection.id}`);
    const d = loadDraft<any>(`item_form_${inspection.id}`);
    return win?.windowId === 'add_item' || !!(d?.data?.tagNumber || d?.data?.serialNumber);
  });
  const [form, setForm] = useState(() => {
    const d = loadDraft<any>(`item_form_${inspection.id}`);
    return d?.data || { inspectionId: inspection.id, poItemNo: '', tagNumber: '', serialNumber: '', jobNo: '', itemName: '', sizeInch: '', rating: '', bodyMaterial: '' };
  });

  useEffect(() => {
    if (showForm) {
      saveDraft(`item_form_${inspection.id}`, form);
      saveOpenWindow(`items_${inspection.id}`, 'add_item', form);
    } else {
      if (getOpenWindow(`items_${inspection.id}`)?.windowId === 'add_item') {
        clearOpenWindow(`items_${inspection.id}`);
      }
    }
  }, [form, showForm, inspection.id]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingItem, setEditingItem] = useState<any>(() => {
    const win = getOpenWindow(`items_${inspection.id}`);
    if (win?.windowId === 'edit_item') {
      const d = loadDraft<any>(`edit_item_${inspection.id}`);
      return d?.data || win.data || null;
    }
    return null;
  });
  const [savingItem, setSavingItem] = useState(false);

  useEffect(() => {
    if (editingItem) {
      saveDraft(`edit_item_${inspection.id}`, editingItem);
      saveOpenWindow(`items_${inspection.id}`, 'edit_item', editingItem);
    }
  }, [editingItem, inspection.id]);

  const handleCloseEditItem = () => {
    clearDraft(`edit_item_${inspection.id}`);
    clearOpenWindow(`items_${inspection.id}`);
    setEditingItem(null);
  };

  const items = inspection.items || [];

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedTag = (form.tagNumber || '').trim();
    if (!trimmedTag) {
      alert('Tag Number is required.');
      return;
    }
    try {
      await API.addItem({
        ...form,
        inspectionId: inspection.id,
        poItemNo: (form.poItemNo || '').trim() || "'1",
        tagNumber: trimmedTag,
        serialNumber: (form.serialNumber || '').trim(),
        presentedQty: 1,
        orderedQty: 1,
      });
      clearDraft(`item_form_${inspection.id}`);
      clearOpenWindow(`items_${inspection.id}`);
      setForm({ inspectionId: inspection.id, poItemNo: '', tagNumber: '', serialNumber: '', jobNo: '', itemName: '', sizeInch: '', rating: '', bodyMaterial: '' });
      setShowForm(false);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to add material');
    }
  };

  const toggleOffered = async (item: any) => {
    const isCurrentlyOffered = item.presentedQty > 0 || item.presentedQty === undefined;
    await API.updateItem(item.id, { presentedQty: isCurrentlyOffered ? 0 : 1 });
    onReload();
  };

  const toggleSelect = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === items.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(items.map((i: any) => i.id)));
    }
  };

  const handleDeleteItem = async (itemId: string, tag: string) => {
    if (!confirm(`Are you sure you want to delete valve/equipment "${tag}"?`)) return;
    try {
      await API.deleteItem(itemId);
      setSelectedIds(prev => {
        const next = new Set(prev);
        next.delete(itemId);
        return next;
      });
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete item');
    }
  };

  const handleDeleteSelected = async () => {
    if (selectedIds.size === 0) return;
    if (!confirm(`Are you sure you want to delete ${selectedIds.size} selected material(s)? All associated results will also be deleted.`)) return;
    try {
      const res = await API.deleteItemsBatch(Array.from(selectedIds));
      alert(res.data.message || `Deleted ${selectedIds.size} materials successfully.`);
      setSelectedIds(new Set());
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete selected materials');
    }
  };

  return (
    <div className="space-y-4">
      {/* Sourced from RFI Notice Banner */}
      {inspection.rfiDocument && (
        <div className="bg-blue-50/80 border border-blue-200 text-blue-900 text-xs px-4 py-2.5 rounded-xl flex flex-wrap items-center justify-between gap-2 shadow-xs">
          <div className="flex items-center gap-2">
            <span className="text-base">📄</span>
            <span>
              <strong>Materials Strictly Sourced from RFI:</strong> Materials are imported from <strong>{inspection.rfiDocument.originalFilename}</strong>. Only offered materials are populated into the official inspection report.
            </span>
          </div>
          <button
            onClick={onRecallRfi}
            disabled={recallingRfi}
            className="text-blue-800 hover:text-blue-950 font-bold underline whitespace-nowrap ml-auto disabled:opacity-50"
            title="Re-read and restore all valves from the RFI"
          >
            {recallingRfi ? '🔄 Recalling...' : '🔄 Recall / Re-sync RFI'}
          </button>
        </div>
      )}

      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h3 className="font-bold text-slate-800 text-lg">Offered Equipment &amp; Materials List</h3>
          <p className="text-xs text-slate-500">
            Select which materials/valves are offered for this specific inspection visit. Only offered materials are populated into the inspection report.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selectedIds.size > 0 && (
            <button
              onClick={handleDeleteSelected}
              className="bg-red-600 hover:bg-red-700 text-white px-3.5 py-1.5 rounded-lg text-sm font-bold shadow-sm transition flex items-center gap-1.5"
            >
              <span>🗑️</span> Delete Selected ({selectedIds.size})
            </button>
          )}
          <button
            onClick={onOpenOfferModal}
            className="bg-purple-600 hover:bg-purple-700 text-white px-3.5 py-1.5 rounded-lg text-sm font-semibold shadow-sm transition flex items-center gap-1.5"
            title="Upload or paste customer offer list to auto-select offered valves and omit un-offered ones"
          >
            <span>📜</span> Auto-Select from Offer List
          </button>
          <button
            onClick={onRecallRfi}
            disabled={recallingRfi}
            className="bg-amber-600 hover:bg-amber-700 text-white px-3.5 py-1.5 rounded-lg text-sm font-semibold shadow-sm transition flex items-center gap-1.5 disabled:opacity-50"
            title="Re-read and restore all materials directly from the linked RFI"
          >
            <span>🔄</span> {recallingRfi ? 'Recalling...' : 'Recall Data from RFI'}
          </button>
          <button
            onClick={onOpenRfiModal}
            className="bg-indigo-600 hover:bg-indigo-700 text-white px-3.5 py-1.5 rounded-lg text-sm font-semibold shadow-sm transition flex items-center gap-1.5"
          >
            <span>📄</span> Upload / Link RFI
          </button>
          <button onClick={() => setShowForm(!showForm)} className="bg-blue-600 hover:bg-blue-700 text-white px-3.5 py-1.5 rounded-lg text-sm font-semibold shadow-sm transition">
            + Add Material Manually
          </button>
        </div>
      </div>

      {showForm && (
        <form onSubmit={handleAdd} className="bg-slate-50 p-4 rounded-xl border border-slate-200 mb-4 space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Input label="PO Item No" value={form.poItemNo} onChange={v => setForm({ ...form, poItemNo: v })} placeholder="'79" required />
            <Input label="Tag Number" value={form.tagNumber} onChange={v => setForm({ ...form, tagNumber: v })} placeholder="14-01-FCV-1601-01A" required />
            <Input label="Serial Number" value={form.serialNumber} onChange={v => setForm({ ...form, serialNumber: v })} placeholder="25009567" required />
            <Input label="Job No" value={form.jobNo} onChange={v => setForm({ ...form, jobNo: v })} placeholder="CD13E085" />
            <Input label="Item Name" value={form.itemName} onChange={v => setForm({ ...form, itemName: v })} />
            <Input label="Size" value={form.sizeInch} onChange={v => setForm({ ...form, sizeInch: v })} placeholder="24''" />
            <Input label="Rating" value={form.rating} onChange={v => setForm({ ...form, rating: v })} placeholder="ASME #600 RF" />
            <Input label="Body Material" value={form.bodyMaterial} onChange={v => setForm({ ...form, bodyMaterial: v })} placeholder="Gr WCC" />
          </div>
          <div className="flex gap-2">
            <button type="submit" className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium">Add Material</button>
            <button type="button" onClick={() => setShowForm(false)} className="text-sm text-slate-500">Cancel</button>
          </div>
        </form>
      )}

      {(!items || items.length === 0) ? (
        <div className="py-8 text-center bg-slate-50 rounded-xl border border-dashed border-slate-200 space-y-3">
          <p className="text-slate-500 text-sm">
            No materials loaded yet. Import or recall an RFI from the project to automatically extract and list all valves.
          </p>
          <div className="flex items-center justify-center gap-2">
            {inspection.rfiDocumentId && (
              <button
                onClick={onRecallRfi}
                className="bg-amber-600 hover:bg-amber-700 text-white px-4 py-2 rounded-lg font-medium text-sm inline-flex items-center gap-2 shadow-sm transition"
              >
                <span>🔄</span> Recall Materials from Linked RFI
              </button>
            )}
            <button
              onClick={onOpenRfiModal}
              className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-lg font-medium text-sm inline-flex items-center gap-2 shadow-sm transition"
            >
              <span>📥</span> Upload / Link RFI Document
            </button>
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto border border-slate-200 rounded-xl shadow-xs">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="p-3 w-10 text-center">
                  <input
                    type="checkbox"
                    checked={items.length > 0 && selectedIds.size === items.length}
                    onChange={toggleSelectAll}
                    className="w-4 h-4 rounded text-blue-600 cursor-pointer"
                    title="Select / Deselect All for Delete"
                  />
                </th>
                <th className="p-3 text-left font-bold text-slate-700">Offered this Visit</th>
                <th className="p-3 text-left font-bold text-slate-700">PO Item</th>
                <th className="p-3 text-left font-bold text-slate-700">Tag Number</th>
                <th className="p-3 text-left font-bold text-slate-700">Serial No.</th>
                <th className="p-3 text-left font-bold text-slate-700">Job No.</th>
                <th className="p-3 text-left font-bold text-slate-700">Item Name</th>
                <th className="p-3 text-left font-bold text-slate-700">Size / Rating / Material</th>
                <th className="p-3 text-right font-bold text-slate-700">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((item: any) => {
                const isOffered = item.presentedQty > 0 || item.presentedQty === undefined;
                const isSelected = selectedIds.has(item.id);
                return (
                  <tr key={item.id} className={`${isSelected ? 'bg-amber-50/60' : isOffered ? 'bg-blue-50/20' : 'bg-slate-50/50 opacity-60'} hover:bg-slate-100/50 transition`}>
                    <td className="p-3 text-center">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleSelect(item.id)}
                        className="w-4 h-4 rounded text-blue-600 cursor-pointer"
                        title="Select for batch delete"
                      />
                    </td>
                    <td className="p-3">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={isOffered}
                          onChange={() => toggleOffered(item)}
                          className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 cursor-pointer"
                        />
                        <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${isOffered ? 'bg-green-100 text-green-800' : 'bg-slate-200 text-slate-600'}`}>
                          {isOffered ? 'Offered' : 'Omitted'}
                        </span>
                      </label>
                    </td>
                    <td className="p-3 font-mono font-medium text-slate-700">{item.poItemNo}</td>
                    <td className="p-3 font-bold text-slate-800">{item.tagNumber}</td>
                    <td className="p-3 font-mono text-slate-600">{item.serialNumber}</td>
                    <td className="p-3 font-mono text-slate-600">{item.jobNo}</td>
                    <td className="p-3 text-slate-700">{item.itemName}</td>
                    <td className="p-3 text-xs text-slate-600">
                      {item.sizeInch} {item.rating} • {item.bodyMaterial}
                    </td>
                    <td className="p-3 text-right whitespace-nowrap">
                      <button
                        onClick={() => setEditingItem({ ...item })}
                        className="p-1.5 text-blue-600 hover:text-blue-800 hover:bg-blue-50 rounded transition text-sm mr-1"
                        title="Edit Material"
                      >
                        ✏️
                      </button>
                      <button
                        onClick={() => handleDeleteItem(item.id, item.tagNumber)}
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition text-sm"
                        title="Delete Item"
                      >
                        🗑️
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Edit Material Item Modal */}
      {editingItem && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-xl w-full p-6 shadow-2xl border border-slate-200 space-y-4 my-8">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>✏️</span> Edit Valve / Material
              </h3>
              <button onClick={handleCloseEditItem} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <form onSubmit={async (e) => {
              e.preventDefault();
              setSavingItem(true);
              try {
                await API.updateItem(editingItem.id, editingItem);
                handleCloseEditItem();
                onReload();
              } catch (err: any) {
                alert(err.response?.data?.error || 'Failed to update item');
              } finally {
                setSavingItem(false);
              }
            }} className="space-y-4">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <Input label="PO Item No" value={editingItem.poItemNo} onChange={v => setEditingItem({ ...editingItem, poItemNo: v })} placeholder="'79" required />
                <Input label="Tag Number" value={editingItem.tagNumber} onChange={v => setEditingItem({ ...editingItem, tagNumber: v })} placeholder="14-01-FCV-1601-01A" required />
                <Input label="Serial Number" value={editingItem.serialNumber} onChange={v => setEditingItem({ ...editingItem, serialNumber: v })} placeholder="25009567" />
                <Input label="Job No" value={editingItem.jobNo} onChange={v => setEditingItem({ ...editingItem, jobNo: v })} placeholder="CD13E085" />
                <Input label="Item Name" value={editingItem.itemName} onChange={v => setEditingItem({ ...editingItem, itemName: v })} />
                <Input label="Size" value={editingItem.sizeInch} onChange={v => setEditingItem({ ...editingItem, sizeInch: v })} placeholder="24''" />
                <Input label="Rating" value={editingItem.rating} onChange={v => setEditingItem({ ...editingItem, rating: v })} placeholder="ASME #600 RF" />
                <Input label="Body Material" value={editingItem.bodyMaterial} onChange={v => setEditingItem({ ...editingItem, bodyMaterial: v })} placeholder="Gr WCC" />
                <Input label="Valve Series" value={editingItem.valveSeries || ''} onChange={v => setEditingItem({ ...editingItem, valveSeries: v })} placeholder="41611" />
                <Input label="Presented Qty" type="number" value={String(editingItem.presentedQty ?? 1)} onChange={v => setEditingItem({ ...editingItem, presentedQty: parseInt(v) || 0 })} />
                <Input label="Accepted This Visit" type="number" value={String(editingItem.acceptedThisVisit ?? 1)} onChange={v => setEditingItem({ ...editingItem, acceptedThisVisit: parseInt(v) || 0 })} />
                <Input label="Accepted To Date" type="number" value={String(editingItem.acceptedToDate ?? 1)} onChange={v => setEditingItem({ ...editingItem, acceptedToDate: parseInt(v) || 0 })} />
              </div>
              <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
                <button type="button" onClick={handleCloseEditItem} className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium">Cancel</button>
                <button type="submit" disabled={savingItem} className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold shadow-sm transition disabled:opacity-50">
                  {savingItem ? 'Saving...' : 'Save Material'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// Tab: Activities & Daily Checklist
function ActivitiesTab({ inspection, onReload, onOpenRfiModal, onOpenItpModal, onOpenOfferModal }: any) {
  const [showManualForm, setShowManualForm] = useState(() => {
    const win = getOpenWindow(`activities_${inspection.id}`);
    return win?.windowId === 'add_activity';
  });
  const [manualForm, setManualForm] = useState(() => {
    const d = loadDraft<any>(`activity_form_${inspection.id}`);
    return d?.data || { inspectionId: inspection.id, clauseNumber: '', activityName: '', acceptanceCriteria: '', interventionTPIA: 'W' };
  });

  useEffect(() => {
    if (showManualForm) {
      saveDraft(`activity_form_${inspection.id}`, manualForm);
      saveOpenWindow(`activities_${inspection.id}`, 'add_activity', manualForm);
    } else {
      if (getOpenWindow(`activities_${inspection.id}`)?.windowId === 'add_activity') {
        clearOpenWindow(`activities_${inspection.id}`);
      }
    }
  }, [manualForm, showManualForm, inspection.id]);

  const [selectedDate, setSelectedDate] = useState(inspection.startDate ? new Date(inspection.startDate).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
  const [savingDaily, setSavingDaily] = useState(false);
  const [editingActivity, setEditingActivity] = useState<any>(() => {
    const win = getOpenWindow(`activities_${inspection.id}`);
    if (win?.windowId === 'edit_activity') {
      const d = loadDraft<any>(`edit_activity_${inspection.id}`);
      return d?.data || win.data || null;
    }
    return null;
  });
  const [savingActivity, setSavingActivity] = useState(false);

  useEffect(() => {
    if (editingActivity) {
      saveDraft(`edit_activity_${inspection.id}`, editingActivity);
      saveOpenWindow(`activities_${inspection.id}`, 'edit_activity', editingActivity);
    }
  }, [editingActivity, inspection.id]);

  const handleCloseEditActivity = () => {
    clearDraft(`edit_activity_${inspection.id}`);
    clearOpenWindow(`activities_${inspection.id}`);
    setEditingActivity(null);
  };
  
  // Local state for daily checklist entries
  const [entries, setEntries] = useState<Record<string, { isDone: boolean; status: string; remarks: string; testMedium: string; testPressure: string; holdingTimeMin: string }>>({});
  const [uploadingActivityId, setUploadingActivityId] = useState<string | null>(null);

  const handleUploadPhotoForActivity = async (actId: string, clause: string, name: string, e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.length) return;
    const files = Array.from(e.target.files);
    setUploadingActivityId(actId);
    const fd = new FormData();
    fd.append('inspectionId', inspection.id);
    fd.append('activityId', actId);
    fd.append('category', name || 'Inspection');
    fd.append('caption', `Clause ${clause} - ${name}`);
    if (inspection.items?.[0]?.id) fd.append('itemId', inspection.items[0].id);
    for (const file of files) {
      fd.append('files', file);
    }
    try {
      await API.uploadPhoto(fd);
      onReload();
    } catch {
      alert(`Failed to upload ${files.length > 1 ? `${files.length} photos` : 'photo'} for activity`);
    } finally {
      setUploadingActivityId(null);
      e.target.value = '';
    }
  };

  const handleDeleteActivity = async (actId: string, clause: string, name: string) => {
    if (!confirm(`Are you sure you want to delete activity Clause ${clause} (${name})? All recorded results for this activity will also be removed.`)) return;
    try {
      await API.deleteActivity(actId);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete activity');
    }
  };

  const handleDeletePhoto = async (photoId: string) => {
    if (!confirm('Delete this photo?')) return;
    try {
      await API.deletePhoto(photoId);
      onReload();
    } catch {
      alert('Failed to delete photo');
    }
  };

  const [hasDraftRestored, setHasDraftRestored] = useState(false);
  const [draftToast, setDraftToast] = useState(false);
  const hasUserModifiedRef = useRef(false);

  // Sync entries from inspection activities and results or restored draft
  useEffect(() => {
    const map: Record<string, any> = {};
    if (inspection.activities) {
      for (const act of inspection.activities) {
        const result = inspection.results?.find((r: any) => r.activityId === act.id);
        const effectiveStatus = result?.status || act.status || 'PENDING';
        map[act.id] = {
          isDone: effectiveStatus !== 'PENDING',
          status: effectiveStatus,
          remarks: result?.remarks || '',
          testMedium: result?.testMedium || '',
          testPressure: result?.testPressure != null ? String(result.testPressure) : '',
          holdingTimeMin: result?.holdingTimeMin != null ? String(result.holdingTimeMin) : '',
        };
      }
    }
    const draft = loadDraft<any>(`checklist_${inspection.id}`);
    if (draft?.data && Object.keys(draft.data).length > 0) {
      for (const actId of Object.keys(map)) {
        if (draft.data[actId]) {
          map[actId] = { ...map[actId], ...draft.data[actId] };
        }
      }
      setEntries(map);
      setHasDraftRestored(true);
      return;
    }
    setEntries(map);
  }, [inspection]);

  const handleSaveDailyChecklist = async () => {
    setSavingDaily(true);
    try {
      const payload = Object.entries(entries).map(([actId, entry]) => ({
        activityId: actId,
        isDone: entry.isDone,
        testDate: selectedDate,
        status: entry.status || 'ACCEPTABLE',
        remarks: entry.remarks,
        testMedium: entry.testMedium,
        testPressure: entry.testPressure ? parseFloat(entry.testPressure) : null,
        holdingTimeMin: entry.holdingTimeMin ? parseFloat(entry.holdingTimeMin) : null,
      }));
      await API.saveDailyChecklist(inspection.id, payload);
      clearDraft(`checklist_${inspection.id}`);
      hasUserModifiedRef.current = false;
      setHasDraftRestored(false);
      alert('Daily inspection activities and notes saved successfully!');
      onReload();
    } catch {
      alert('Failed to save daily checklist');
    }
    setSavingDaily(false);
  };

  const handleSaveChecklistDraft = () => {
    if (Object.keys(entries).length > 0) {
      saveDraft(`checklist_${inspection.id}`, entries);
      setHasDraftRestored(true);
      setDraftToast(true);
      setTimeout(() => setDraftToast(false), 3000);
    }
  };

  const toggleAll = (done: boolean) => {
    hasUserModifiedRef.current = true;
    const updated = { ...entries };
    for (const key of Object.keys(updated)) {
      updated[key] = {
        ...updated[key],
        isDone: done,
        status: done ? 'ACCEPTABLE' : 'PENDING',
      };
    }
    setEntries(updated);
  };

  // Auto-save draft on any checklist change initiated by user
  useEffect(() => {
    if (hasUserModifiedRef.current && Object.keys(entries).length > 0) {
      saveDraft(`checklist_${inspection.id}`, entries);
    }
  }, [entries, inspection.id]);

  const activities = inspection.activities || [];
  const completedCount = Object.values(entries).filter(e => e.isDone).length;

  return (
    <div className="space-y-6">
      {hasDraftRestored && (
        <div className="bg-amber-50 border border-amber-200 text-amber-800 text-xs px-4 py-2.5 rounded-xl flex items-center justify-between">
          <span>🛡️ <strong>Unsaved Checklist Restored:</strong> Recovered your in-progress inspection activities from your previous session.</span>
          <button
            onClick={() => {
              clearDraft(`checklist_${inspection.id}`);
              hasUserModifiedRef.current = false;
              setHasDraftRestored(false);
              onReload();
            }}
            className="text-amber-950 font-bold underline ml-3"
          >
            Discard Draft & Reload Clean
          </button>
        </div>
      )}
      {/* Top Banner & Quick Actions */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h3 className="font-bold text-slate-800 text-lg flex items-center gap-2">
              <span>📋</span> Daily Inspection Checklist
            </h3>
            <p className="text-sm text-slate-500 mt-0.5">
              Select the activities performed today, record test parameters or notes, and save.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={onOpenItpModal}
              className="bg-emerald-600 hover:bg-emerald-700 text-white px-3.5 py-2 rounded-lg font-medium text-sm flex items-center gap-1.5 shadow-sm transition"
            >
              <span>📋</span> Upload / Link ITP
            </button>
            <button
              onClick={onOpenRfiModal}
              className="bg-indigo-600 hover:bg-indigo-700 text-white px-3.5 py-2 rounded-lg font-medium text-sm flex items-center gap-1.5 shadow-sm transition"
            >
              <span>📄</span> Import from RFI
            </button>
            <button
              onClick={onOpenOfferModal}
              className="bg-purple-600 hover:bg-purple-700 text-white px-3.5 py-2 rounded-lg font-medium text-sm flex items-center gap-1.5 shadow-sm transition"
              title="Auto-select offered activities from customer offer letter"
            >
              <span>📜</span> Auto-Select from Offer List
            </button>
            <button
              onClick={() => setShowManualForm(!showManualForm)}
              className="bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 px-3 py-2 rounded-lg font-medium text-sm transition"
            >
              + Manual Activity
            </button>
          </div>
        </div>

        {/* Date & Progress Controls */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-5 pt-4 border-t border-slate-200">
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500 mb-1">
              Inspection Activity Date
            </label>
            <input
              type="date"
              value={selectedDate}
              onChange={e => setSelectedDate(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm font-medium focus:ring-2 focus:ring-blue-500"
            />
          </div>

          <div className="flex flex-col justify-center">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">Progress</span>
            <span className="text-sm font-bold text-slate-800 mt-1">
              {completedCount} of {activities.length} Activities Completed
            </span>
            <div className="w-full bg-slate-200 rounded-full h-2 mt-1.5 overflow-hidden">
              <div
                className="bg-blue-600 h-2 rounded-full transition-all"
                style={{ width: `${activities.length ? (completedCount / activities.length) * 100 : 0}%` }}
              ></div>
            </div>
          </div>

          <div className="flex items-end justify-end gap-2">
            <button
              onClick={() => toggleAll(true)}
              className="px-3 py-2 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition"
            >
              Check All Done
            </button>
            <button
              onClick={() => toggleAll(false)}
              className="px-3 py-2 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg transition"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={handleSaveChecklistDraft}
              className="bg-emerald-50 border border-emerald-200 text-emerald-700 hover:bg-emerald-100 px-3 py-2 rounded-lg font-semibold text-xs flex items-center gap-1 transition shadow-2xs"
              title="Save in-progress activities to local draft so they are not lost on refresh"
            >
              <span>💾</span> {draftToast ? 'Draft Saved!' : 'Save Temp Draft'}
            </button>
            <button
              onClick={handleSaveDailyChecklist}
              disabled={savingDaily}
              className="bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg font-bold text-sm shadow-sm transition disabled:opacity-50 flex items-center gap-1.5"
            >
              <span>📤</span> {savingDaily ? 'Saving...' : 'Save Daily Progress'}
            </button>
          </div>
        </div>
      </div>

      {/* Manual Activity Form Modal */}
      {showManualForm && (
        <form onSubmit={async (e) => {
          e.preventDefault();
          await API.addActivity(manualForm);
          clearDraft(`activity_form_${inspection.id}`);
          clearOpenWindow(`activities_${inspection.id}`);
          setShowManualForm(false);
          setManualForm({ inspectionId: inspection.id, clauseNumber: '', activityName: '', acceptanceCriteria: '', interventionTPIA: 'W' });
          onReload();
        }} className="bg-slate-50 p-4 rounded-xl border border-slate-300 space-y-3">
          <h4 className="font-semibold text-slate-800 text-sm">Add New Activity Manually</h4>
          <div className="grid grid-cols-2 gap-3">
            <Input label="ITP Clause" value={manualForm.clauseNumber} onChange={v => setManualForm({ ...manualForm, clauseNumber: v })} placeholder="7.1" required />
            <Input label="Activity Name" value={manualForm.activityName} onChange={v => setManualForm({ ...manualForm, activityName: v })} placeholder="Body mount Leakage test" required />
            <Input label="Acceptance Criteria" value={manualForm.acceptanceCriteria} onChange={v => setManualForm({ ...manualForm, acceptanceCriteria: v })} placeholder="No leakage at 110% rated pressure" required />
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">TPI Level</label>
              <select value={manualForm.interventionTPIA} onChange={e => setManualForm({ ...manualForm, interventionTPIA: e.target.value })} className="w-full px-3 py-2 border rounded-lg bg-white">
                <option value="H">H - Hold</option><option value="W">W - Witness</option><option value="R">R - Review</option><option value="A">A - Approval</option>
              </select>
            </div>
          </div>
          <div className="flex gap-2">
            <button type="submit" className="bg-blue-600 text-white px-4 py-1.5 rounded-lg text-sm font-medium">Add Activity</button>
            <button
              type="button"
              onClick={() => {
                clearDraft(`activity_form_${inspection.id}`);
                clearOpenWindow(`activities_${inspection.id}`);
                setShowManualForm(false);
              }}
              className="text-sm text-slate-500 hover:text-slate-700"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Interactive Activities Checklist Table */}
      {activities.length === 0 ? (
        <div className="text-center py-12 bg-white rounded-xl border border-dashed border-slate-300 p-8">
          <p className="text-slate-500 font-medium mb-3">No inspection activities loaded yet.</p>
          <button
            onClick={onOpenRfiModal}
            className="bg-indigo-600 hover:bg-indigo-700 text-white px-5 py-2.5 rounded-lg font-bold text-sm shadow transition inline-flex items-center gap-2"
          >
            <span>📥</span> Import Activities Directly From RFI Document
          </button>
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden shadow-sm">
          <div className="divide-y divide-slate-200">
            {activities.map((act: any) => {
              const entry = entries[act.id] || { isDone: false, status: 'ACCEPTABLE', remarks: '', testMedium: '', testPressure: '', holdingTimeMin: '' };
              return (
                <div
                  key={act.id}
                  className={`p-4 transition-colors ${entry.isDone ? 'bg-blue-50/30' : 'hover:bg-slate-50'}`}
                >
                  <div className="flex flex-col md:flex-row md:items-start justify-between gap-3">
                    {/* Activity Title & Checkbox */}
                    <div className="flex items-start gap-3 flex-1">
                      <input
                        type="checkbox"
                        checked={entry.isDone}
                        onChange={e => {
                          hasUserModifiedRef.current = true;
                          const done = e.target.checked;
                          setEntries({
                            ...entries,
                            [act.id]: {
                              ...entry,
                              isDone: done,
                              status: done ? (entry.status === 'PENDING' ? 'ACCEPTABLE' : entry.status) : 'PENDING',
                            },
                          });
                        }}
                        className="w-5 h-5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 mt-1 cursor-pointer"
                      />
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold text-sm text-blue-700 bg-blue-100 px-2 py-0.5 rounded">
                            Clause {act.clauseNumber}
                          </span>
                          <span className="font-bold text-slate-800 text-sm">{act.activityName}</span>
                          <span className="text-xs font-semibold px-2 py-0.5 bg-slate-100 text-slate-600 rounded">
                            TPI: {act.interventionTPIA || 'W'}
                          </span>
                        </div>
                        <p className="text-xs text-slate-500 mt-1">{act.acceptanceCriteria}</p>
                      </div>
                    </div>

                    {/* Result Status Toggle */}
                    <div className="flex items-center gap-2">
                      <select
                        value={entry.status}
                        onChange={e => {
                          hasUserModifiedRef.current = true;
                          setEntries({
                            ...entries,
                            [act.id]: {
                              ...entry,
                              status: e.target.value,
                              isDone: e.target.value !== 'PENDING',
                            },
                          });
                        }}
                        className={`text-xs font-bold px-2.5 py-1.5 rounded-lg border cursor-pointer ${
                          entry.status === 'ACCEPTABLE'
                            ? 'bg-green-100 text-green-800 border-green-300'
                            : entry.status === 'NOT_ACCEPTABLE'
                            ? 'bg-red-100 text-red-800 border-red-300'
                            : entry.status === 'ON_HOLD'
                            ? 'bg-yellow-100 text-yellow-800 border-yellow-300'
                            : 'bg-slate-100 text-slate-700 border-slate-300'
                        }`}
                      >
                        <option value="ACCEPTABLE">✅ Acceptable</option>
                        <option value="NOT_ACCEPTABLE">❌ Not Acceptable</option>
                        <option value="ON_HOLD">⏸ On Hold</option>
                        <option value="PENDING">⏳ Pending</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => setEditingActivity({ ...act })}
                        className="p-1.5 text-blue-600 hover:text-blue-800 hover:bg-blue-50 rounded-lg transition text-sm"
                        title="Edit Activity"
                      >
                        ✏️
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteActivity(act.id, act.clauseNumber, act.activityName)}
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition"
                        title="Delete Activity"
                      >
                        🗑️
                      </button>
                    </div>
                  </div>

                  {/* Inline Notes, Test Measurements & Observations */}
                  <div className="mt-3 pl-8 grid grid-cols-1 md:grid-cols-4 gap-2">
                    <div className="md:col-span-2">
                      <input
                        type="text"
                        value={entry.remarks}
                        onChange={e => {
                          hasUserModifiedRef.current = true;
                          setEntries({
                            ...entries,
                            [act.id]: { ...entry, remarks: e.target.value, isDone: true, status: entry.status === 'PENDING' ? 'ACCEPTABLE' : entry.status },
                          });
                        }}
                        placeholder="Notes / Test Observations (e.g. No leakage observed during test)"
                        className="w-full text-xs px-3 py-1.5 bg-white border border-slate-200 rounded-lg focus:ring-1 focus:ring-blue-500"
                      />
                    </div>
                    <div>
                      <input
                        type="text"
                        value={entry.testMedium}
                        onChange={e => {
                          hasUserModifiedRef.current = true;
                          setEntries({
                            ...entries,
                            [act.id]: { ...entry, testMedium: e.target.value, isDone: true, status: entry.status === 'PENDING' ? 'ACCEPTABLE' : entry.status },
                          });
                        }}
                        placeholder="Medium (e.g. Water / Air)"
                        className="w-full text-xs px-3 py-1.5 bg-white border border-slate-200 rounded-lg focus:ring-1 focus:ring-blue-500"
                      />
                    </div>
                    <div>
                      <input
                        type="text"
                        value={entry.testPressure}
                        onChange={e => {
                          hasUserModifiedRef.current = true;
                          setEntries({
                            ...entries,
                            [act.id]: { ...entry, testPressure: e.target.value, isDone: true, status: entry.status === 'PENDING' ? 'ACCEPTABLE' : entry.status },
                          });
                        }}
                        placeholder="Pressure (e.g. 59 kg/cm²)"
                        className="w-full text-xs px-3 py-1.5 bg-white border border-slate-200 rounded-lg focus:ring-1 focus:ring-blue-500"
                      />
                    </div>
                  </div>

                  {/* Photo attachment for this specific activity */}
                  <div className="mt-2.5 pl-8 flex flex-wrap items-center gap-2">
                    <label className={`text-xs bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold px-2.5 py-1 rounded-md border border-indigo-200 cursor-pointer flex items-center gap-1 transition ${uploadingActivityId === act.id ? 'opacity-50 pointer-events-none' : ''}`}>
                      <span>📷</span> {uploadingActivityId === act.id ? 'Uploading...' : 'Attach Photos'}
                      <input
                        type="file"
                        accept="image/*"
                        multiple
                        onChange={e => handleUploadPhotoForActivity(act.id, act.clauseNumber, act.activityName, e)}
                        className="hidden"
                      />
                    </label>

                    {(inspection.photos || []).filter((p: any) => p.activityId === act.id).map((p: any) => (
                      <div key={p.id} className="relative group flex items-center gap-1.5 bg-slate-100 border border-slate-200 rounded-lg p-1 pr-2 text-xs">
                        <img src={`/api/photos/file/${p.id}`} alt={p.caption} className="w-6 h-6 object-cover rounded" />
                        <span className="max-w-[130px] truncate text-slate-700 font-medium">{p.caption}</span>
                        <button
                          type="button"
                          onClick={() => handleDeletePhoto(p.id)}
                          className="text-red-500 hover:text-red-700 font-bold ml-1 text-xs"
                          title="Delete photo"
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Edit Activity Modal */}
      {editingActivity && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-xl w-full p-6 shadow-2xl border border-slate-200 space-y-4 my-8">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>✏️</span> Edit Inspection Activity
              </h3>
              <button onClick={handleCloseEditActivity} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <form onSubmit={async (e) => {
              e.preventDefault();
              setSavingActivity(true);
              try {
                await API.updateActivity(editingActivity.id, editingActivity);
                handleCloseEditActivity();
                onReload();
              } catch (err: any) {
                alert(err.response?.data?.error || 'Failed to update activity');
              } finally {
                setSavingActivity(false);
              }
            }} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Input
                  label="ITP Clause Number"
                  value={editingActivity.clauseNumber}
                  onChange={v => setEditingActivity({ ...editingActivity, clauseNumber: v })}
                  placeholder="7.1"
                  required
                />
                <Input
                  label="Activity Name"
                  value={editingActivity.activityName}
                  onChange={v => setEditingActivity({ ...editingActivity, activityName: v })}
                  placeholder="Body mount Leakage test"
                  required
                />
                <div className="md:col-span-2">
                  <Input
                    label="Acceptance Criteria"
                    value={editingActivity.acceptanceCriteria}
                    onChange={v => setEditingActivity({ ...editingActivity, acceptanceCriteria: v })}
                    placeholder="Conform to approved ITP & project specifications"
                    required
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">TPI Level</label>
                  <select
                    value={editingActivity.interventionTPIA || 'W'}
                    onChange={e => setEditingActivity({ ...editingActivity, interventionTPIA: e.target.value })}
                    className="w-full px-3 py-2 border rounded-lg bg-white text-sm"
                  >
                    <option value="H">H - Hold</option>
                    <option value="W">W - Witness</option>
                    <option value="R">R - Review</option>
                    <option value="A">A - Approval</option>
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Status</label>
                  <select
                    value={editingActivity.status || 'ACCEPTABLE'}
                    onChange={e => setEditingActivity({ ...editingActivity, status: e.target.value })}
                    className="w-full px-3 py-2 border rounded-lg bg-white text-sm"
                  >
                    <option value="ACCEPTABLE">Acceptable</option>
                    <option value="NOT_ACCEPTABLE">Not Acceptable</option>
                    <option value="ON_HOLD">On Hold</option>
                    <option value="PENDING">Pending</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <Input
                    label="Extent of Examination"
                    value={editingActivity.extentOfExam || '100%'}
                    onChange={v => setEditingActivity({ ...editingActivity, extentOfExam: v })}
                    placeholder="100%"
                  />
                </div>
              </div>
              <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
                <button type="button" onClick={handleCloseEditActivity} className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium">Cancel</button>
                <button type="submit" disabled={savingActivity} className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold shadow-sm transition disabled:opacity-50">
                  {savingActivity ? 'Saving...' : 'Save Activity'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// Tab: Results
function ResultsTab({ inspection, onReload }: any) {
  const [showForm, setShowForm] = useState(() => {
    const win = getOpenWindow(`results_${inspection.id}`);
    const d = loadDraft<any>(`result_form_${inspection.id}`);
    return win?.windowId === 'add_result' || !!(d?.data?.itemId || d?.data?.activityId);
  });
  const [showEvidenceImporter, setShowEvidenceImporter] = useState(false);
  const [evidenceFile, setEvidenceFile] = useState<File | null>(null);
  const [extractingEvidence, setExtractingEvidence] = useState(false);
  const [savingEvidence, setSavingEvidence] = useState(false);
  const [evidencePreview, setEvidencePreview] = useState<any | null>(null);
  const [form, setForm] = useState(() => {
    const d = loadDraft<any>(`result_form_${inspection.id}`);
    return d?.data || {
      inspectionId: inspection.id, itemId: '', activityId: '', status: 'ACCEPTABLE',
      testMedium: '', testPressure: '', pressureUnit: 'kg/cm²', holdingTimeMin: '', leakageObserved: 'None', remarks: '',
    };
  });

  useEffect(() => {
    if (showForm) {
      saveDraft(`result_form_${inspection.id}`, form);
      saveOpenWindow(`results_${inspection.id}`, 'add_result', form);
    } else {
      if (getOpenWindow(`results_${inspection.id}`)?.windowId === 'add_result') {
        clearOpenWindow(`results_${inspection.id}`);
      }
    }
  }, [form, showForm, inspection.id]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    await API.addResult({ ...form, testPressure: form.testPressure ? parseFloat(form.testPressure) : null, holdingTimeMin: form.holdingTimeMin ? parseFloat(form.holdingTimeMin) : null, confirmedByUser: true });
    clearDraft(`result_form_${inspection.id}`);
    clearOpenWindow(`results_${inspection.id}`);
    setShowForm(false);
    onReload();
  };

  const handleDeleteResult = async (resultId: string) => {
    if (!confirm('Are you sure you want to delete this result?')) return;
    try {
      await API.deleteResult(resultId);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete result');
    }
  };

  const handleExtractEvidence = async () => {
    if (!evidenceFile) {
      alert('Please select a Test Report PDF or image (Hydraulic, LPI, RT, or Calibration).');
      return;
    }
    setExtractingEvidence(true);
    setEvidencePreview(null);
    try {
      const fd = new FormData();
      fd.append('file', evidenceFile);
      const res = await API.extractEvidence(inspection.id, fd);
      setEvidencePreview(res.data?.evidence || null);
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to analyze test report');
    } finally {
      setExtractingEvidence(false);
    }
  };

  const handleApplyEvidence = async () => {
    if (!evidencePreview) return;
    setSavingEvidence(true);
    try {
      const res = await API.applyEvidence(inspection.id, evidencePreview);
      alert(res.data?.message || 'Test evidence imported cleanly.');
      setEvidencePreview(null);
      setEvidenceFile(null);
      setShowEvidenceImporter(false);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to apply test evidence');
    } finally {
      setSavingEvidence(false);
    }
  };

  const updateEvidenceRow = (idx: number, key: string, value: any) => {
    setEvidencePreview((prev: any) => {
      if (!prev) return prev;
      const rows = [...(prev.testReports || [])];
      rows[idx] = { ...rows[idx], [key]: value };
      return { ...prev, testReports: rows };
    });
  };

  return (
    <div>
      <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
        <h3 className="font-semibold text-slate-800">Inspection Results</h3>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowEvidenceImporter(!showEvidenceImporter)}
            className="bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded-lg text-sm font-medium transition"
          >
            📄 Import Test Report PDF
          </button>
          <button onClick={() => setShowForm(!showForm)} className="bg-green-600 text-white px-3 py-1.5 rounded-lg text-sm">+ Enter Result</button>
        </div>
      </div>

      {showEvidenceImporter && (
        <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-4 mb-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="font-bold text-indigo-950 text-sm">Extract Test Evidence from Scanned / Text Test Reports</h4>
              <p className="text-xs text-indigo-700">Automatically pulls Hydraulic/NDE pressures, holding times, report numbers, standards, and pressure gauge calibration due dates.</p>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,.webp"
                onChange={e => setEvidenceFile(e.target.files?.[0] || null)}
                className="text-xs bg-white border border-indigo-200 rounded-lg px-2 py-1"
              />
              <button
                type="button"
                disabled={extractingEvidence || !evidenceFile}
                onClick={handleExtractEvidence}
                className="bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold"
              >
                {extractingEvidence ? 'Analyzing...' : 'Analyze Report'}
              </button>
            </div>
          </div>

          {evidencePreview && (
            <div className="bg-white border border-indigo-200 rounded-lg p-3 space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-4 gap-2 text-xs">
                <Input label="ITP Clause" value={evidencePreview.itpClause || ''} onChange={v => setEvidencePreview({ ...evidencePreview, itpClause: v })} placeholder="3.9.5" />
                <Input label="Drawing No." value={evidencePreview.drawingNumber || ''} onChange={v => setEvidencePreview({ ...evidencePreview, drawingNumber: v })} />
                <Input label="Turbine / Eq. Tag" value={evidencePreview.turbineTag || ''} onChange={v => setEvidencePreview({ ...evidencePreview, turbineTag: v })} />
                <Input label="Testing Standard" value={evidencePreview.testingStandard || ''} onChange={v => setEvidencePreview({ ...evidencePreview, testingStandard: v })} />
              </div>

              {(evidencePreview.testReports || []).length > 0 && (
                <div className="overflow-x-auto border border-slate-200 rounded-lg">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 text-slate-600">
                      <tr>
                        <th className="p-2 text-left">Report #</th>
                        <th className="p-2 text-left">Item / Spool Description</th>
                        <th className="p-2 text-left">Pressure</th>
                        <th className="p-2 text-left">Unit</th>
                        <th className="p-2 text-left">Hold (min)</th>
                        <th className="p-2 text-left">Gauge S/N</th>
                        <th className="p-2 text-left">Cal Due</th>
                        <th className="p-2 text-left">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(evidencePreview.testReports || []).map((tr: any, idx: number) => (
                        <tr key={idx}>
                          <td className="p-1.5"><input className="w-20 border rounded px-1.5 py-1" value={tr.reportNumber || ''} onChange={e => updateEvidenceRow(idx, 'reportNumber', e.target.value)} /></td>
                          <td className="p-1.5"><input className="w-48 border rounded px-1.5 py-1" value={tr.itemDescription || ''} onChange={e => updateEvidenceRow(idx, 'itemDescription', e.target.value)} /></td>
                          <td className="p-1.5"><input className="w-16 border rounded px-1.5 py-1" type="number" step="any" value={tr.testPressure ?? ''} onChange={e => updateEvidenceRow(idx, 'testPressure', e.target.value)} /></td>
                          <td className="p-1.5"><input className="w-20 border rounded px-1.5 py-1" value={tr.pressureUnit || ''} onChange={e => updateEvidenceRow(idx, 'pressureUnit', e.target.value)} /></td>
                          <td className="p-1.5"><input className="w-16 border rounded px-1.5 py-1" type="number" value={tr.holdingTimeMin ?? ''} onChange={e => updateEvidenceRow(idx, 'holdingTimeMin', e.target.value)} /></td>
                          <td className="p-1.5"><input className="w-28 border rounded px-1.5 py-1" value={tr.gaugeSerialNumber || ''} onChange={e => updateEvidenceRow(idx, 'gaugeSerialNumber', e.target.value)} /></td>
                          <td className="p-1.5"><input className="w-24 border rounded px-1.5 py-1" value={tr.gaugeCalDueDate || ''} onChange={e => updateEvidenceRow(idx, 'gaugeCalDueDate', e.target.value)} /></td>
                          <td className="p-1.5">
                            <select className="border rounded px-1 py-1" value={tr.status || 'ACCEPTABLE'} onChange={e => updateEvidenceRow(idx, 'status', e.target.value)}>
                              <option value="ACCEPTABLE">ACCEPTABLE</option>
                              <option value="NOT_ACCEPTABLE">NOT ACCEPTABLE</option>
                            </select>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setEvidencePreview(null)} className="px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-lg">Discard</button>
                <button
                  type="button"
                  disabled={savingEvidence}
                  onClick={handleApplyEvidence}
                  className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white px-4 py-1.5 rounded-lg text-xs font-semibold"
                >
                  {savingEvidence ? 'Saving...' : 'Save Results & Instruments'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {showForm && (
        <form onSubmit={handleAdd} className="bg-green-50 p-4 rounded-lg mb-4 space-y-3 border border-green-200">
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <div><label className="block text-sm font-medium text-slate-700 mb-1">Item / Valve</label>
              <select value={form.itemId} onChange={e => setForm({ ...form, itemId: e.target.value })} className="w-full px-3 py-2 border rounded-lg" required>
                <option value="">Select item...</option>
                {inspection.items?.map((i: any) => <option key={i.id} value={i.id}>{i.tagNumber}</option>)}
              </select>
            </div>
            <div><label className="block text-sm font-medium text-slate-700 mb-1">Activity</label>
              <select value={form.activityId} onChange={e => setForm({ ...form, activityId: e.target.value })} className="w-full px-3 py-2 border rounded-lg" required>
                <option value="">Select activity...</option>
                {inspection.activities?.map((a: any) => <option key={a.id} value={a.id}>{a.clauseNumber} - {a.activityName}</option>)}
              </select>
            </div>
            <div><label className="block text-sm font-medium text-slate-700 mb-1">Result</label>
              <select value={form.status} onChange={e => setForm({ ...form, status: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                <option value="ACCEPTABLE">✅ Acceptable</option><option value="NOT_ACCEPTABLE">❌ Not Acceptable</option><option value="ON_HOLD">⏸ On Hold</option><option value="NOT_APPLICABLE">N/A</option>
              </select>
            </div>
            <Input label="Test Medium" value={form.testMedium} onChange={v => setForm({ ...form, testMedium: v })} placeholder="Water / Air / Nitrogen" />
            <Input label="Test Pressure" value={form.testPressure} onChange={v => setForm({ ...form, testPressure: v })} placeholder="59" type="number" />
            <div><label className="block text-sm font-medium text-slate-700 mb-1">Pressure Unit</label>
              <select value={form.pressureUnit} onChange={e => setForm({ ...form, pressureUnit: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                <option>kg/cm²</option><option>bar</option><option>psi</option>
              </select>
            </div>
            <Input label="Holding Time (min)" value={form.holdingTimeMin} onChange={v => setForm({ ...form, holdingTimeMin: v })} placeholder="8" type="number" />
            <Input label="Leakage" value={form.leakageObserved} onChange={v => setForm({ ...form, leakageObserved: v })} placeholder="None" />
            <Input label="Remarks" value={form.remarks} onChange={v => setForm({ ...form, remarks: v })} placeholder="Additional notes" />
          </div>
          <div className="flex gap-2">
            <button type="submit" className="bg-green-600 text-white px-4 py-2 rounded-lg text-sm font-medium">Confirm & Save Result</button>
            <button
              type="button"
              onClick={() => {
                clearDraft(`result_form_${inspection.id}`);
                clearOpenWindow(`results_${inspection.id}`);
                setShowForm(false);
              }}
              className="text-sm text-slate-500 hover:text-slate-700"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <table className="w-full text-sm">
        <thead className="bg-slate-50"><tr><th className="text-left p-2">Tag</th><th className="text-left p-2">Clause</th><th className="text-left p-2">Activity</th><th className="text-left p-2">Result</th><th className="text-left p-2">Pressure</th><th className="text-left p-2">Medium</th><th className="text-left p-2">Hold</th><th className="text-left p-2">Leakage</th><th className="text-right p-2">Action</th></tr></thead>
        <tbody>{inspection.results?.map((r: any) => (
          <tr key={r.id} className="border-t border-slate-100">
            <td className="p-2 font-medium">{r.item?.tagNumber}</td><td className="p-2">{r.activity?.clauseNumber}</td><td className="p-2">{r.activity?.activityName}</td>
            <td className="p-2"><StatusBadge status={r.status} /></td><td className="p-2">{r.testPressure ? `${r.testPressure} ${r.pressureUnit || ''}` : '—'}</td>
            <td className="p-2">{r.testMedium || '—'}</td><td className="p-2">{r.holdingTimeMin ? `${r.holdingTimeMin} min` : '—'}</td><td className="p-2">{r.leakageObserved || '—'}</td>
            <td className="p-2 text-right">
              <button
                onClick={() => handleDeleteResult(r.id)}
                className="p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition text-xs"
                title="Delete Result"
              >
                🗑️
              </button>
            </td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

// Tab: 5.0 Equipment and Instrumentation Used
function InstrumentsTab({ inspection, onReload }: any) {
  const [showForm, setShowForm] = useState(() => {
    const win = getOpenWindow(`instruments_${inspection.id}`);
    const d = loadDraft<any>(`instrument_form_${inspection.id}`);
    return win?.windowId === 'add_instrument' || !!(d?.data?.instrumentName || d?.data?.serialNumber);
  });
  const [editingInstrument, setEditingInstrument] = useState<any>(() => {
    const win = getOpenWindow(`instruments_${inspection.id}`);
    if (win?.windowId === 'edit_instrument') {
      const d = loadDraft<any>(`edit_instrument_${inspection.id}`);
      return d?.data || win.data || null;
    }
    return null;
  });
  const [form, setForm] = useState(() => {
    const d = loadDraft<any>(`instrument_form_${inspection.id}`);
    return d?.data || {
      inspectionId: inspection.id,
      projectId: inspection.projectId,
      instrumentName: '',
      serialNumber: '',
      certificateNo: '',
      expiryDate: '',
    };
  });

  useEffect(() => {
    if (showForm) {
      saveDraft(`instrument_form_${inspection.id}`, form);
      saveOpenWindow(`instruments_${inspection.id}`, 'add_instrument', form);
    } else {
      if (getOpenWindow(`instruments_${inspection.id}`)?.windowId === 'add_instrument') {
        clearOpenWindow(`instruments_${inspection.id}`);
      }
    }
  }, [form, showForm, inspection.id]);

  useEffect(() => {
    if (editingInstrument) {
      saveDraft(`edit_instrument_${inspection.id}`, editingInstrument);
      saveOpenWindow(`instruments_${inspection.id}`, 'edit_instrument', editingInstrument);
    }
  }, [editingInstrument, inspection.id]);

  const handleCloseEditInstrument = () => {
    clearDraft(`edit_instrument_${inspection.id}`);
    clearOpenWindow(`instruments_${inspection.id}`);
    setEditingInstrument(null);
  };

  const [loadingAuto, setLoadingAuto] = useState(false);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await API.addInstrument(form);
      clearDraft(`instrument_form_${inspection.id}`);
      clearOpenWindow(`instruments_${inspection.id}`);
      setShowForm(false);
      setForm({
        inspectionId: inspection.id,
        projectId: inspection.projectId,
        instrumentName: '',
        serialNumber: '',
        certificateNo: '',
        expiryDate: '',
      });
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to add instrument');
    }
  };

  const handleAutoPopulate = async () => {
    setLoadingAuto(true);
    try {
      await API.autoPopulateInstruments(inspection.id);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to auto-populate equipment');
    } finally {
      setLoadingAuto(false);
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (!confirm(`Are you sure you want to delete instrument "${name}"?`)) return;
    try {
      await API.deleteInstrument(id);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete instrument');
    }
  };

  const instruments = inspection.instruments || [];

  return (
    <div className="space-y-4">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h3 className="font-bold text-slate-800 text-lg">5.0 Equipment and Instrumentation Used</h3>
          <p className="text-xs text-slate-500">
            Supplied by Supplier / Vendor. Enter calibrated test gauges, instruments, serial numbers, calibration certs, and expiry dates.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleAutoPopulate}
            disabled={loadingAuto}
            className="bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 px-3.5 py-1.5 rounded-lg text-sm font-semibold shadow-sm transition flex items-center gap-1.5"
          >
            <span>⚡</span> {loadingAuto ? 'Loading...' : 'Auto-Load Standard Supplier Equipment'}
          </button>
          <button
            onClick={() => setShowForm(!showForm)}
            className="bg-blue-600 hover:bg-blue-700 text-white px-3.5 py-1.5 rounded-lg text-sm font-semibold shadow-sm transition"
          >
            + Add Instrument Manually
          </button>
        </div>
      </div>

      {showForm && (
        <form onSubmit={handleAdd} className="bg-slate-50 p-4 rounded-xl border border-slate-200 mb-4 space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="md:col-span-1">
              <Input
                label="Equipment / Instrument Description"
                value={form.instrumentName}
                onChange={v => setForm({ ...form, instrumentName: v })}
                placeholder="e.g. Pressure Gauge / Stop Watch"
                required
              />
            </div>
            <div>
              <Input
                label="Serial No."
                value={form.serialNumber}
                onChange={v => setForm({ ...form, serialNumber: v })}
                placeholder="e.g. PG7701 / MQC599"
                required
              />
            </div>
            <div>
              <Input
                label="Calibration Cert. No."
                value={form.certificateNo}
                onChange={v => setForm({ ...form, certificateNo: v })}
                placeholder="e.g. SLT/26/02/415/012"
              />
            </div>
            <div>
              <Input
                label="Expiry Date"
                value={form.expiryDate}
                onChange={v => setForm({ ...form, expiryDate: v })}
                type="date"
              />
            </div>
          </div>
          <div className="flex gap-2">
            <button type="submit" className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium">
              Save Instrument
            </button>
            <button
              type="button"
              onClick={() => {
                clearDraft(`instrument_form_${inspection.id}`);
                clearOpenWindow(`instruments_${inspection.id}`);
                setShowForm(false);
              }}
              className="text-sm text-slate-500 hover:text-slate-700"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {instruments.length === 0 ? (
        <div className="text-center py-10 bg-slate-50 rounded-xl border border-dashed border-slate-200">
          <p className="text-slate-600 font-medium">No equipment/instruments registered yet.</p>
          <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
            Click <strong>"Auto-Load Standard Supplier Equipment"</strong> to automatically import the standard vendor calibrated test gauges (Pressure Gauge, FE Testing machine, Vernier Caliper, Stop Watch, Measuring Tape), or add equipment manually.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto border border-slate-200 rounded-xl">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="p-3 text-left font-bold text-slate-700">Equipment / Instrument Description</th>
                <th className="p-3 text-left font-bold text-slate-700">Serial No.</th>
                <th className="p-3 text-left font-bold text-slate-700">Calibration Cert. No.</th>
                <th className="p-3 text-left font-bold text-slate-700">Expiry Date</th>
                <th className="p-3 text-center font-bold text-slate-700">Status</th>
                <th className="p-3 text-right font-bold text-slate-700">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {instruments.map((inst: any) => {
                let expiryStr = '—';
                let isExpired = false;
                if (inst.expiryDate) {
                  try {
                    const d = new Date(inst.expiryDate);
                    if (!isNaN(d.getTime())) {
                      expiryStr = d.toLocaleDateString('en-GB');
                      isExpired = d.getTime() < Date.now();
                    } else {
                      expiryStr = String(inst.expiryDate);
                    }
                  } catch {
                    expiryStr = String(inst.expiryDate);
                  }
                }
                return (
                  <tr key={inst.id} className="hover:bg-slate-50">
                    <td className="p-3 font-semibold text-slate-800">{inst.instrumentName}</td>
                    <td className="p-3 font-mono text-xs text-slate-600">{inst.serialNumber || '—'}</td>
                    <td className="p-3 font-mono text-xs text-slate-600">{inst.certificateNo || '—'}</td>
                    <td className="p-3 text-slate-700">{expiryStr}</td>
                    <td className="p-3 text-center">
                      {isExpired ? (
                        <span className="px-2 py-0.5 rounded text-xs font-semibold bg-red-100 text-red-700">Expired</span>
                      ) : (
                        <span className="px-2 py-0.5 rounded text-xs font-semibold bg-emerald-100 text-emerald-700">Valid</span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          onClick={() => setEditingInstrument({
                            ...inst,
                            expiryDate: inst.expiryDate ? new Date(inst.expiryDate).toISOString().split('T')[0] : ''
                          })}
                          className="p-1.5 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition"
                          title="Edit Instrument"
                        >
                          ✏️
                        </button>
                        <button
                          onClick={() => handleDelete(inst.id, inst.instrumentName)}
                          className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition"
                          title="Delete Instrument"
                        >
                          🗑️
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Edit Instrument Modal */}
      {editingInstrument && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-3 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>✏️</span> Edit Equipment / Instrument
              </h3>
              <button onClick={handleCloseEditInstrument} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await API.updateInstrument(editingInstrument.id, {
                    instrumentName: editingInstrument.instrumentName,
                    serialNumber: editingInstrument.serialNumber,
                    certificateNo: editingInstrument.certificateNo,
                    expiryDate: editingInstrument.expiryDate || null,
                  });
                  handleCloseEditInstrument();
                  onReload();
                } catch (err: any) {
                  alert(err.response?.data?.error || 'Failed to update instrument');
                }
              }}
              className="space-y-3"
            >
              <Input
                label="Equipment / Instrument Description"
                value={editingInstrument.instrumentName || ''}
                onChange={v => setEditingInstrument({ ...editingInstrument, instrumentName: v })}
                required
              />
              <Input
                label="Serial No."
                value={editingInstrument.serialNumber || ''}
                onChange={v => setEditingInstrument({ ...editingInstrument, serialNumber: v })}
                required
              />
              <Input
                label="Calibration Cert. No."
                value={editingInstrument.certificateNo || ''}
                onChange={v => setEditingInstrument({ ...editingInstrument, certificateNo: v })}
              />
              <Input
                label="Expiry Date"
                value={editingInstrument.expiryDate || ''}
                onChange={v => setEditingInstrument({ ...editingInstrument, expiryDate: v })}
                type="date"
              />
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handleCloseEditInstrument}
                  className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold shadow-sm"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// Tab: Attendees
function AttendeesTab({ inspection, onReload }: any) {
  const [showForm, setShowForm] = useState(() => {
    const win = getOpenWindow(`attendees_${inspection.id}`);
    const d = loadDraft<any>(`attendee_form_${inspection.id}`);
    return win?.windowId === 'add_attendee' || !!(d?.data?.name || d?.data?.company);
  });
  const [editingAttendee, setEditingAttendee] = useState<any>(() => {
    const win = getOpenWindow(`attendees_${inspection.id}`);
    if (win?.windowId === 'edit_attendee') {
      const d = loadDraft<any>(`edit_attendee_${inspection.id}`);
      return d?.data || win.data || null;
    }
    return null;
  });
  const [form, setForm] = useState(() => {
    const d = loadDraft<any>(`attendee_form_${inspection.id}`);
    return d?.data || { inspectionId: inspection.id, name: '', company: '', representedOrg: '', title: '' };
  });

  useEffect(() => {
    if (showForm) {
      saveDraft(`attendee_form_${inspection.id}`, form);
      saveOpenWindow(`attendees_${inspection.id}`, 'add_attendee', form);
    } else {
      if (getOpenWindow(`attendees_${inspection.id}`)?.windowId === 'add_attendee') {
        clearOpenWindow(`attendees_${inspection.id}`);
      }
    }
  }, [form, showForm, inspection.id]);

  useEffect(() => {
    if (editingAttendee) {
      saveDraft(`edit_attendee_${inspection.id}`, editingAttendee);
      saveOpenWindow(`attendees_${inspection.id}`, 'edit_attendee', editingAttendee);
    }
  }, [editingAttendee, inspection.id]);

  const handleCloseEditAttendee = () => {
    clearDraft(`edit_attendee_${inspection.id}`);
    clearOpenWindow(`attendees_${inspection.id}`);
    setEditingAttendee(null);
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    await API.addAttendee(form);
    clearDraft(`attendee_form_${inspection.id}`);
    clearOpenWindow(`attendees_${inspection.id}`);
    setShowForm(false);
    onReload();
  };

  const handleDeleteAttendee = async (attendeeId: string, name: string) => {
    if (!confirm(`Are you sure you want to remove attendee "${name}"?`)) return;
    try {
      await API.deleteAttendee(attendeeId);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete attendee');
    }
  };

  return (
    <div>
      <div className="flex justify-between items-center mb-4">
        <h3 className="font-semibold text-slate-800">Attendees</h3>
        <button onClick={() => setShowForm(!showForm)} className="bg-blue-600 text-white px-3 py-1.5 rounded-lg text-sm">+ Add Attendee</button>
      </div>
      {showForm && (
        <form onSubmit={handleAdd} className="bg-slate-50 p-4 rounded-lg mb-4 grid grid-cols-2 gap-3">
          <Input label="Name" value={form.name} onChange={v => setForm({ ...form, name: v })} placeholder="Adarsh MS" required />
          <Input label="Company" value={form.company} onChange={v => setForm({ ...form, company: v })} placeholder="Intertek" required />
          <Input label="Represented Org" value={form.representedOrg} onChange={v => setForm({ ...form, representedOrg: v })} placeholder="ADNOC Onshore" required />
          <Input label="Title" value={form.title} onChange={v => setForm({ ...form, title: v })} placeholder="Inspection Engineer" required />
          <div className="col-span-2 flex gap-2">
            <button type="submit" className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm">Add</button>
            <button
              type="button"
              onClick={() => {
                clearDraft(`attendee_form_${inspection.id}`);
                clearOpenWindow(`attendees_${inspection.id}`);
                setShowForm(false);
              }}
              className="text-sm text-slate-500 hover:text-slate-700"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <table className="w-full text-sm">
        <thead className="bg-slate-50"><tr><th className="text-left p-2">Name</th><th className="text-left p-2">Company</th><th className="text-left p-2">Represented</th><th className="text-left p-2">Title</th><th className="text-right p-2">Action</th></tr></thead>
        <tbody>{inspection.attendees?.map((a: any) => (
          <tr key={a.id} className="border-t border-slate-100">
            <td className="p-2 font-medium">{a.name}</td>
            <td className="p-2">{a.company}</td>
            <td className="p-2">{a.representedOrg}</td>
            <td className="p-2">{a.title}</td>
            <td className="p-2 text-right">
              <div className="flex items-center justify-end gap-1">
                <button
                  onClick={() => setEditingAttendee({ ...a })}
                  className="p-1 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded transition text-xs"
                  title="Edit Attendee"
                >
                  ✏️
                </button>
                <button
                  onClick={() => handleDeleteAttendee(a.id, a.name)}
                  className="p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition text-xs"
                  title="Delete Attendee"
                >
                  🗑️
                </button>
              </div>
            </td>
          </tr>
        ))}</tbody>
      </table>

      {/* Edit Attendee Modal */}
      {editingAttendee && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-3 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>✏️</span> Edit Attendee
              </h3>
              <button onClick={handleCloseEditAttendee} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await API.updateAttendee(editingAttendee.id, {
                    name: editingAttendee.name,
                    company: editingAttendee.company,
                    representedOrg: editingAttendee.representedOrg,
                    title: editingAttendee.title,
                  });
                  handleCloseEditAttendee();
                  onReload();
                } catch (err: any) {
                  alert(err.response?.data?.error || 'Failed to update attendee');
                }
              }}
              className="space-y-3"
            >
              <div className="grid grid-cols-2 gap-3">
                <Input
                  label="Name"
                  value={editingAttendee.name || ''}
                  onChange={v => setEditingAttendee({ ...editingAttendee, name: v })}
                  placeholder="e.g. Adarsh MS"
                  required
                />
                <Input
                  label="Company"
                  value={editingAttendee.company || ''}
                  onChange={v => setEditingAttendee({ ...editingAttendee, company: v })}
                  placeholder="e.g. Intertek"
                  required
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Input
                  label="Represented Org"
                  value={editingAttendee.representedOrg || ''}
                  onChange={v => setEditingAttendee({ ...editingAttendee, representedOrg: v })}
                  placeholder="e.g. ADNOC Onshore"
                  required
                />
                <Input
                  label="Title"
                  value={editingAttendee.title || ''}
                  onChange={v => setEditingAttendee({ ...editingAttendee, title: v })}
                  placeholder="e.g. Inspection Engineer"
                  required
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handleCloseEditAttendee}
                  className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold shadow-sm"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// Tab: Photos
function PhotosTab({ inspection, onReload }: any) {
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const categories = ['Name Plate', 'Tag Verification', 'Body', 'Bonnet', 'Actuator', 'Calibration', 'Leak Test', 'FE Test', 'Stroke Test', 'Dimension', 'Painting', 'Other'];
  const [category, setCategory] = useState('Other');
  const [caption, setCaption] = useState('');
  const [itemId, setItemId] = useState('');

  // Multi-select & Batch management state
  const [selectedPhotoIds, setSelectedPhotoIds] = useState<string[]>([]);
  const [batchCategory, setBatchCategory] = useState('');
  const [batchItemId, setBatchItemId] = useState('');
  const [batchProcessing, setBatchProcessing] = useState(false);
  const [autoCaptioning, setAutoCaptioning] = useState(false);
  const [editingPhotoId, setEditingPhotoId] = useState<string | null>(null);
  const [editCaptionText, setEditCaptionText] = useState('');

  const photos = inspection.photos || [];
  const allSelected = photos.length > 0 && selectedPhotoIds.length === photos.length;

  const toggleSelectPhoto = (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setSelectedPhotoIds(prev =>
      prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
    );
  };

  const handleSelectAll = () => {
    if (allSelected) {
      setSelectedPhotoIds([]);
    } else {
      setSelectedPhotoIds(photos.map((p: any) => p.id));
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.length) return;
    const files = Array.from(e.target.files);
    setUploading(true);
    try {
      const BATCH_SIZE = 5;
      for (let start = 0; start < files.length; start += BATCH_SIZE) {
        const batch = files.slice(start, start + BATCH_SIZE);
        setUploadProgress(`Uploading photos ${start + 1}-${start + batch.length} of ${files.length}...`);
        const fd = new FormData();
        fd.append('inspectionId', inspection.id);
        fd.append('category', category);
        if (caption) fd.append('caption', caption);
        if (itemId) fd.append('itemId', itemId);
        for (const file of batch) {
          fd.append('files', file);
        }
        await API.uploadPhoto(fd);
      }
      onReload();
    } catch {
      alert(`Failed to upload ${files.length > 1 ? `${files.length} photos` : 'photo'}`);
    } finally {
      setUploading(false);
      setUploadProgress(null);
      e.target.value = '';
    }
  };

  const handleDeletePhoto = async (photoId: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (!confirm('Are you sure you want to delete this photo?')) return;
    try {
      await API.deletePhoto(photoId);
      setSelectedPhotoIds(prev => prev.filter(id => id !== photoId));
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete photo');
    }
  };

  const handleBatchDelete = async () => {
    if (selectedPhotoIds.length === 0) return;
    if (!confirm(`Are you sure you want to delete ${selectedPhotoIds.length} selected photo(s)? This action cannot be undone.`)) return;
    setBatchProcessing(true);
    try {
      await API.deletePhotosBatch(selectedPhotoIds);
      setSelectedPhotoIds([]);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete selected photos');
    } finally {
      setBatchProcessing(false);
    }
  };

  const handleBatchApplyCategory = async () => {
    if (selectedPhotoIds.length === 0 || !batchCategory) return;
    setBatchProcessing(true);
    try {
      await API.updatePhotosBatch({ photoIds: selectedPhotoIds, category: batchCategory });
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update category for selected photos');
    } finally {
      setBatchProcessing(false);
    }
  };

  const handleBatchApplyItem = async () => {
    if (selectedPhotoIds.length === 0) return;
    setBatchProcessing(true);
    try {
      await API.updatePhotosBatch({ photoIds: selectedPhotoIds, itemId: batchItemId });
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to assign item for selected photos');
    } finally {
      setBatchProcessing(false);
    }
  };

  const handleAutoCaptionAll = async () => {
    setAutoCaptioning(true);
    try {
      const hasGeneric = photos.some((p: any) => !p.caption || /whatsapp|img[-_]\d+|pxl_|dsc/i.test(p.caption));
      const res = await API.autoCaptionPhotos(inspection.id, !hasGeneric);
      alert(res.data?.message || 'Photo captions updated!');
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to auto-rename photos');
    } finally {
      setAutoCaptioning(false);
    }
  };

  const handleSaveCaption = async (photoId: string) => {
    const trimmed = editCaptionText.trim();
    if (!trimmed) return;
    try {
      await API.updatePhoto(photoId, { caption: trimmed });
      setEditingPhotoId(null);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update caption');
    }
  };

  return (
    <div>
      <div className="flex flex-wrap justify-between items-center gap-3 mb-4">
        <div>
          <h3 className="font-semibold text-slate-800 text-lg flex items-center gap-2">
            <span>Inspection Photos</span>
            <span className="text-xs font-semibold bg-slate-100 text-slate-700 px-2.5 py-0.5 rounded-full border border-slate-200">
              {photos.length} total
            </span>
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">Select multiple photos to batch delete, re-categorize, or link to items</p>
        </div>
        {photos.length > 0 && (
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={handleAutoCaptionAll}
              disabled={autoCaptioning}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white transition flex items-center gap-1.5 shadow-sm disabled:opacity-50"
              title="Replace WhatsApp/IMG filenames with clean AI engineering captions"
            >
              <span>✨</span>
              <span>{autoCaptioning ? 'Renaming...' : 'Clean / AI Rename Photos'}</span>
            </button>
            <button
              onClick={handleSelectAll}
              className="text-xs font-medium px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-100 text-slate-700 transition flex items-center gap-1.5 shadow-sm"
            >
              <span>{allSelected ? '☒ Deselect All' : '☑ Select All'}</span>
            </button>
            {selectedPhotoIds.length > 0 && (
              <button
                onClick={() => setSelectedPhotoIds([])}
                className="text-xs text-slate-500 hover:text-slate-800 underline"
              >
                Clear
              </button>
            )}
          </div>
        )}
      </div>

      {/* Batch Action Toolbar when 1 or more photos selected */}
      {selectedPhotoIds.length > 0 && (
        <div className="bg-indigo-50 border-2 border-indigo-200 rounded-xl p-3 mb-4 shadow-sm animate-fadeIn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="bg-indigo-600 text-white text-xs font-bold px-2.5 py-1 rounded-full shadow-sm">
                {selectedPhotoIds.length} Selected
              </span>
              <span className="text-xs font-medium text-indigo-900 hidden sm:inline">
                Perform bulk actions on selected photos:
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Batch Category */}
              <div className="flex items-center gap-1 bg-white border border-indigo-200 rounded-lg p-1 shadow-2xs">
                <select
                  value={batchCategory}
                  onChange={e => setBatchCategory(e.target.value)}
                  className="text-xs border-0 bg-transparent focus:ring-0 text-slate-700 font-medium py-0.5"
                  disabled={batchProcessing}
                >
                  <option value="">Set Category...</option>
                  {categories.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <button
                  onClick={handleBatchApplyCategory}
                  disabled={!batchCategory || batchProcessing}
                  className="text-xs bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-medium px-2 py-1 rounded transition"
                >
                  Apply
                </button>
              </div>

              {/* Batch Item */}
              <div className="flex items-center gap-1 bg-white border border-indigo-200 rounded-lg p-1 shadow-2xs">
                <select
                  value={batchItemId}
                  onChange={e => setBatchItemId(e.target.value)}
                  className="text-xs border-0 bg-transparent focus:ring-0 text-slate-700 font-medium py-0.5"
                  disabled={batchProcessing}
                >
                  <option value="">Assign Item...</option>
                  {inspection.items?.map((i: any) => <option key={i.id} value={i.id}>{i.tagNumber}</option>)}
                </select>
                <button
                  onClick={handleBatchApplyItem}
                  disabled={!batchItemId || batchProcessing}
                  className="text-xs bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-medium px-2 py-1 rounded transition"
                >
                  Assign
                </button>
              </div>

              {/* Batch Delete */}
              <button
                onClick={handleBatchDelete}
                disabled={batchProcessing}
                className="text-xs bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-semibold px-3 py-1.5 rounded-lg transition flex items-center gap-1 shadow-sm"
                title="Delete all selected photos"
              >
                <span>🗑️</span>
                <span>{batchProcessing ? 'Deleting...' : `Delete (${selectedPhotoIds.length})`}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Upload Box */}
      <div className="bg-slate-50 p-4 rounded-lg mb-4 space-y-3 border border-slate-200">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div><label className="block text-sm font-medium text-slate-700 mb-1">Category</label>
            <select value={category} onChange={e => setCategory(e.target.value)} className="w-full px-3 py-2 border rounded-lg text-sm bg-white">
              {categories.map(c => <option key={c}>{c}</option>)}
            </select>
          </div>
          <div><label className="block text-sm font-medium text-slate-700 mb-1">Item</label>
            <select value={itemId} onChange={e => setItemId(e.target.value)} className="w-full px-3 py-2 border rounded-lg text-sm bg-white">
              <option value="">All items</option>
              {inspection.items?.map((i: any) => <option key={i.id} value={i.id}>{i.tagNumber}</option>)}
            </select>
          </div>
          <Input label="Caption" value={caption} onChange={setCaption} placeholder="Describe the photo (optional)" />
          <div className="flex items-end gap-2 col-span-2 md:col-span-1">
            <label className={`flex-1 bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-2 rounded-lg cursor-pointer font-medium text-xs sm:text-sm transition flex items-center justify-center gap-1 shadow-sm ${uploading ? 'opacity-50 pointer-events-none' : ''}`} title="Take a photo directly with device camera">
              <span>📷</span> <span>Camera</span>
              <input type="file" accept="image/*" capture="environment" onChange={handleUpload} className="hidden" />
            </label>
            <label className={`flex-1 bg-blue-600 hover:bg-blue-700 text-white px-3 py-2 rounded-lg cursor-pointer font-medium text-xs sm:text-sm transition flex items-center justify-center gap-1 shadow-sm ${uploading ? 'opacity-50 pointer-events-none' : ''}`} title="Select multiple photos in one go from phone or PC">
              <span>🖼️</span> <span>{uploading ? (uploadProgress || 'Uploading...') : 'Gallery (Multi)'}</span>
              <input type="file" accept="image/*" multiple onChange={handleUpload} className="hidden" />
            </label>
          </div>
        </div>
        <p className="text-xs text-slate-500">
          💡 <strong>Multi-Photo Selection:</strong> Hold Shift or tap multiple images in <strong>Gallery (Multi)</strong> to upload in one go. Click checkboxes on photos to batch delete or recategorize.
        </p>
      </div>

      {/* Photos Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {photos.map((p: any) => {
          const isSelected = selectedPhotoIds.includes(p.id);
          const assignedItem = inspection.items?.find((i: any) => i.id === p.itemId);

          return (
            <div
              key={p.id}
              onClick={() => toggleSelectPhoto(p.id)}
              className={`border rounded-lg overflow-hidden relative group bg-white shadow-sm cursor-pointer transition-all duration-150 ${
                isSelected ? 'ring-3 ring-blue-500 border-blue-500 shadow-md bg-blue-50/20' : 'border-slate-200 hover:border-slate-300'
              }`}
            >
              {/* Select Checkbox Top-Left */}
              <div
                onClick={(e) => toggleSelectPhoto(p.id, e)}
                className="absolute top-2 left-2 z-10"
              >
                <div className={`w-6 h-6 rounded-md flex items-center justify-center transition border shadow-sm ${
                  isSelected ? 'bg-blue-600 border-blue-700 text-white' : 'bg-white/90 hover:bg-white border-slate-400 text-transparent'
                }`}>
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7" />
                  </svg>
                </div>
              </div>

              {/* Single Delete Button Top-Right */}
              <button
                onClick={(e) => handleDeletePhoto(p.id, e)}
                className="absolute top-2 right-2 z-10 bg-red-600/90 hover:bg-red-700 text-white rounded-full w-7 h-7 flex items-center justify-center text-xs shadow transition opacity-90 group-hover:opacity-100"
                title="Delete Photo"
              >
                🗑️
              </button>

              <div className="w-full h-40 bg-slate-100 overflow-hidden">
                <img src={`/api/photos/file/${p.id}`} alt={p.caption} className="w-full h-40 object-cover group-hover:scale-102 transition duration-200" />
              </div>

              <div className="p-2.5">
                {editingPhotoId === p.id ? (
                  <div onClick={e => e.stopPropagation()} className="flex items-center gap-1 mb-1">
                    <input
                      type="text"
                      value={editCaptionText}
                      onChange={e => setEditCaptionText(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') handleSaveCaption(p.id);
                        if (e.key === 'Escape') setEditingPhotoId(null);
                      }}
                      className="flex-1 min-w-0 px-2 py-1 text-xs border border-blue-400 rounded focus:outline-none"
                      autoFocus
                    />
                    <button
                      type="button"
                      onClick={() => handleSaveCaption(p.id)}
                      className="px-2 py-1 text-[11px] bg-blue-600 text-white rounded font-semibold"
                    >
                      Save
                    </button>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-1">
                    <p className="text-xs font-semibold text-slate-800 truncate flex-1" title={p.caption || 'No caption'}>
                      {p.caption || 'Inspection Photo'}
                    </p>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingPhotoId(p.id);
                        setEditCaptionText(p.caption || '');
                      }}
                      className="text-slate-400 hover:text-blue-600 text-xs px-1 shrink-0"
                      title="Rename photo caption"
                    >
                      ✏️
                    </button>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                  <span className="px-2 py-0.5 rounded-full text-xs bg-blue-100 text-blue-700 font-medium">
                    {p.category}
                  </span>
                  {assignedItem && (
                    <span className="px-2 py-0.5 rounded-full text-xs bg-slate-100 text-slate-700 font-medium border border-slate-200" title={`Tag: ${assignedItem.tagNumber}`}>
                      {assignedItem.tagNumber}
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {photos.length === 0 && (
        <div className="text-center py-12 border-2 border-dashed border-slate-200 rounded-xl bg-slate-50/50">
          <p className="text-sm font-medium text-slate-600">No photos uploaded for this inspection yet.</p>
          <p className="text-xs text-slate-400 mt-1">Click Camera to take a live photo or Gallery (Multi) to select multiple photos at once.</p>
        </div>
      )}
    </div>
  );
}

// Tab: Observations
function ObservationsTab({ inspection, onReload }: any) {
  const [showForm, setShowForm] = useState(() => {
    const win = getOpenWindow(`observations_${inspection.id}`);
    const d = loadDraft<any>(`obs_form_${inspection.id}`);
    return win?.windowId === 'add_obs' || !!(d?.data?.comments);
  });
  const [editingObs, setEditingObs] = useState<any>(() => {
    const win = getOpenWindow(`observations_${inspection.id}`);
    if (win?.windowId === 'edit_obs') {
      const d = loadDraft<any>(`edit_obs_${inspection.id}`);
      return d?.data || win.data || null;
    }
    return null;
  });
  const [form, setForm] = useState(() => {
    const d = loadDraft<any>(`obs_form_${inspection.id}`);
    return d?.data || { inspectionId: inspection.id, obsType: 'POSITIVE', criticality: 'NON_CRITICAL', category: 'Documentation', comments: '' };
  });

  useEffect(() => {
    if (showForm) {
      saveDraft(`obs_form_${inspection.id}`, form);
      saveOpenWindow(`observations_${inspection.id}`, 'add_obs', form);
    } else {
      if (getOpenWindow(`observations_${inspection.id}`)?.windowId === 'add_obs') {
        clearOpenWindow(`observations_${inspection.id}`);
      }
    }
  }, [form, showForm, inspection.id]);

  useEffect(() => {
    if (editingObs) {
      saveDraft(`edit_obs_${inspection.id}`, editingObs);
      saveOpenWindow(`observations_${inspection.id}`, 'edit_obs', editingObs);
    }
  }, [editingObs, inspection.id]);

  const handleCloseEditObs = () => {
    clearDraft(`edit_obs_${inspection.id}`);
    clearOpenWindow(`observations_${inspection.id}`);
    setEditingObs(null);
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    await API.addObservation(form);
    clearDraft(`obs_form_${inspection.id}`);
    clearOpenWindow(`observations_${inspection.id}`);
    setShowForm(false);
    onReload();
  };

  const handleDeleteObservation = async (obsId: string) => {
    if (!confirm('Are you sure you want to delete this observation?')) return;
    try {
      await API.deleteObservation(obsId);
      onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete observation');
    }
  };

  return (
    <div>
      <div className="flex justify-between items-center mb-4">
        <h3 className="font-semibold text-slate-800">Quality Observations</h3>
        <button onClick={() => setShowForm(!showForm)} className="bg-blue-600 text-white px-3 py-1.5 rounded-lg text-sm">+ Add Observation</button>
      </div>
      {showForm && (
        <form onSubmit={handleAdd} className="bg-slate-50 p-4 rounded-lg mb-4 space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <div><label className="block text-sm font-medium text-slate-700 mb-1">Type</label>
              <select value={form.obsType} onChange={e => setForm({ ...form, obsType: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                <option value="POSITIVE">Positive</option><option value="NEGATIVE">Negative</option>
              </select>
            </div>
            <div><label className="block text-sm font-medium text-slate-700 mb-1">Criticality</label>
              <select value={form.criticality} onChange={e => setForm({ ...form, criticality: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                <option value="NON_CRITICAL">Non-Critical</option><option value="CRITICAL">Critical</option>
              </select>
            </div>
            <div><label className="block text-sm font-medium text-slate-700 mb-1">Category</label>
              <select value={form.category} onChange={e => setForm({ ...form, category: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                <option>Documentation</option><option>Testing</option><option>Visual</option><option>Dimensional</option><option>Material</option><option>Painting</option>
              </select>
            </div>
          </div>
          <div><label className="block text-sm font-medium text-slate-700 mb-1">Comments</label>
            <textarea value={form.comments} onChange={e => setForm({ ...form, comments: e.target.value })} className="w-full px-3 py-2 border rounded-lg" rows={3} required /></div>
          <div className="flex gap-2">
            <button type="submit" className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm">Add</button>
            <button
              type="button"
              onClick={() => {
                clearDraft(`obs_form_${inspection.id}`);
                clearOpenWindow(`observations_${inspection.id}`);
                setShowForm(false);
              }}
              className="text-sm text-slate-500 hover:text-slate-700"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {inspection.observations?.map((o: any) => (
        <div key={o.id} className="p-4 border border-slate-200 rounded-lg mb-2 relative group flex justify-between items-start bg-white shadow-sm">
          <div className="flex-1">
            <div className="flex gap-2 mb-1">
              <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${o.obsType === 'POSITIVE' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>{o.obsType}</span>
              <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${o.criticality === 'CRITICAL' ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-700'}`}>{o.criticality}</span>
              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-700">{o.category}</span>
            </div>
            <p className="text-sm text-slate-700">{o.comments}</p>
          </div>
          <div className="flex items-center gap-1 ml-3">
            <button
              onClick={() => setEditingObs({ ...o })}
              className="p-1.5 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded transition text-sm"
              title="Edit Observation"
            >
              ✏️
            </button>
            <button
              onClick={() => handleDeleteObservation(o.id)}
              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition text-sm"
              title="Delete Observation"
            >
              🗑️
            </button>
          </div>
        </div>
      ))}

      {/* Edit Observation Modal */}
      {editingObs && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-3 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>✏️</span> Edit Quality Observation
              </h3>
              <button onClick={handleCloseEditObs} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await API.updateObservation(editingObs.id, {
                    obsType: editingObs.obsType,
                    criticality: editingObs.criticality,
                    category: editingObs.category,
                    comments: editingObs.comments,
                  });
                  handleCloseEditObs();
                  onReload();
                } catch (err: any) {
                  alert(err.response?.data?.error || 'Failed to update observation');
                }
              }}
              className="space-y-3"
            >
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Type</label>
                  <select
                    value={editingObs.obsType}
                    onChange={e => setEditingObs({ ...editingObs, obsType: e.target.value })}
                    className="w-full px-3 py-2 border rounded-lg text-sm"
                  >
                    <option value="POSITIVE">Positive</option>
                    <option value="NEGATIVE">Negative</option>
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Criticality</label>
                  <select
                    value={editingObs.criticality}
                    onChange={e => setEditingObs({ ...editingObs, criticality: e.target.value })}
                    className="w-full px-3 py-2 border rounded-lg text-sm"
                  >
                    <option value="NON_CRITICAL">Non-Critical</option>
                    <option value="CRITICAL">Critical</option>
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Category</label>
                  <select
                    value={editingObs.category}
                    onChange={e => setEditingObs({ ...editingObs, category: e.target.value })}
                    className="w-full px-3 py-2 border rounded-lg text-sm"
                  >
                    <option>Documentation</option>
                    <option>Testing</option>
                    <option>Visual</option>
                    <option>Dimensional</option>
                    <option>Material</option>
                    <option>Painting</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Comments</label>
                <textarea
                  value={editingObs.comments || ''}
                  onChange={e => setEditingObs({ ...editingObs, comments: e.target.value })}
                  className="w-full px-3 py-2 border rounded-lg text-sm"
                  rows={3}
                  required
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handleCloseEditObs}
                  className="px-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-700 hover:bg-slate-50 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold shadow-sm"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// Tab: Report Generation & Live In-Browser Word Document Preview
function ReportTab({ inspection, onReload, onOpenTimesheet }: any) {
  const [generating, setGenerating] = useState(false);
  const [templates, setTemplates] = useState<any[]>([]);
  const [reportType, setReportType] = useState<'IR' | 'FR'>(inspection.reportFormatType === 'FR' ? 'FR' : 'IR');
  const [selectedTemplate, setSelectedTemplate] = useState(inspection.selectedTemplate || 'master-template.docx');
  const [uploadingTemplate, setUploadingTemplate] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [downloadingPackage, setDownloadingPackage] = useState(false);

  // Live in-browser document preview states
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewZoom, setPreviewZoom] = useState<number>(100);
  const [resolutionInfo, setResolutionInfo] = useState<{
    requested?: string;
    resolved?: string;
    isFallback?: boolean;
    fallbackReason?: string;
    method?: string;
  } | null>(null);
  const previewContainerRef = useRef<HTMLDivElement>(null);

  // Render docx Blob into DOM with ZIP magic-byte verification
  const renderDocxBlob = async (blob: Blob) => {
    if (!previewContainerRef.current) return;
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (!isZip) {
      const txt = new TextDecoder().decode(bytes.slice(0, 1000)).trim();
      try {
        const parsed = JSON.parse(txt);
        if (parsed?.error) throw new Error(parsed.error);
      } catch (e: any) {
        if (e?.message && !e.message.includes('JSON')) throw e;
      }
      throw new Error(txt && txt.length < 300 ? txt : 'Server did not return a valid Word (.docx) file for preview.');
    }
    previewContainerRef.current.innerHTML = '';
    await renderAsync(buf, previewContainerRef.current, undefined, {
      inWrapper: true,
      breakPages: true,
      renderHeaders: true,
      renderFooters: true,
      renderAltChunks: true,
    });
  };

  const extractApiError = async (err: any, fallback: string): Promise<string> => {
    if (err?.response?.data instanceof Blob) {
      try {
        const text = await err.response.data.text();
        try {
          const parsed = JSON.parse(text);
          if (parsed?.error) return `Server Error: ${parsed.error}`;
        } catch {
          if (err.response?.status) {
            return `Server returned HTTP ${err.response.status}${err.response.status === 503 ? ' (Service Temporarily Unavailable / Restarting — please click Retry Preview in a few seconds)' : ''}.`;
          }
        }
      } catch {}
    }
    if (err?.response?.data?.error) return `Server Error: ${err.response.data.error}`;
    if (err?.response?.status) return `Server returned HTTP ${err.response.status}.`;
    if (err?.message) return `Error: ${err.message}`;
    return fallback;
  };

  const loadPreview = useCallback(async (tmplToUse?: string) => {
    const tmpl = tmplToUse || selectedTemplate;
    if (!tmpl || !inspection.id) return;
    setPreviewLoading(true);
    setPreviewError('');
    try {
      const res = await API.generateReport(inspection.id, tmpl, 'docx', { preview: true });
      const blob = res.data;
      setPreviewBlob(blob);
      await renderDocxBlob(blob);

      const requested = res.headers?.['x-template-requested'] ? decodeURIComponent(res.headers['x-template-requested']) : tmpl;
      const resolved = res.headers?.['x-template-resolved'] ? decodeURIComponent(res.headers['x-template-resolved']) : tmpl;
      const isFallback = res.headers?.['x-template-fallback'] === 'true';
      const fallbackReason = res.headers?.['x-template-fallback-reason'] ? decodeURIComponent(res.headers['x-template-fallback-reason']) : undefined;
      const method = res.headers?.['x-template-resolution-method'] || (isFallback ? 'FALLBACK' : 'EXACT_DOCX');

      setResolutionInfo({
        requested,
        resolved,
        isFallback,
        fallbackReason,
        method,
      });
    } catch (err: any) {
      console.error('Preview generation failed:', err);
      setPreviewError(await extractApiError(err, 'Failed to generate document preview. Check that required inspection data is present.'));
    } finally {
      setPreviewLoading(false);
    }
  }, [inspection.id, selectedTemplate]);

  useEffect(() => {
    let cancelled = false;
    API.getTemplates().then(r => {
      if (cancelled) return;
      setTemplates(r.data);
      const currentType: 'IR' | 'FR' = inspection.reportFormatType === 'FR' ? 'FR' : 'IR';
      setReportType(currentType);

      const filtered = r.data.filter((t: any) => (t.type || 'IR') === currentType);
      const initialTemplate = inspection.selectedTemplate;
      const foundMatch = filtered.find((t: any) => 
        t.name === initialTemplate || 
        t.name.replace(/\.docx?$/i, '').toLowerCase() === initialTemplate?.replace(/\.docx?$/i, '').toLowerCase()
      );
      let chosen = initialTemplate || 'master-template.docx';
      if (foundMatch) {
        chosen = foundMatch.name;
        setSelectedTemplate(foundMatch.name);
      } else if (initialTemplate) {
        setSelectedTemplate(initialTemplate);
      } else if (filtered.length > 0) {
        chosen = filtered[0].name;
        setSelectedTemplate(filtered[0].name);
      }
      loadPreview(chosen);
    }).catch((err: any) => {
      if (cancelled) return;
      const fallbackChosen = inspection.selectedTemplate || 'master-template.docx';
      setSelectedTemplate(fallbackChosen);
      loadPreview(fallbackChosen).catch(() => {
        setPreviewError(err?.response?.data?.error || err?.message || 'Failed to load templates for preview.');
      });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspection.id]);

  const handleTypeChange = async (newType: 'IR' | 'FR') => {
    setReportType(newType);
    const filtered = templates.filter((t: any) => (t.type || 'IR') === newType);
    const newSelected = filtered.length > 0 ? filtered[0].name : '';
    if (newSelected) {
      setSelectedTemplate(newSelected);
      loadPreview(newSelected);
    }
    try {
      await API.updateInspection(inspection.id, {
        reportFormatType: newType,
        ...(newSelected ? { selectedTemplate: newSelected } : {})
      });
      if (onReload) onReload();
    } catch (err: any) {
      console.error('Failed to update inspection report format type:', err);
    }
  };

  const handleTemplateSelect = async (tmplName: string) => {
    setSelectedTemplate(tmplName);
    loadPreview(tmplName);
    try {
      await API.updateInspection(inspection.id, { selectedTemplate: tmplName });
      if (onReload) onReload();
    } catch (err: any) {
      console.error('Failed to save selected template:', err);
    }
  };

  const handleToggleTemplateCategory = async (tmplName: string, currentCategory: string) => {
    const targetCategory = currentCategory === 'FR' ? 'IR' : 'FR';
    try {
      await API.updateTemplateCategory(tmplName, targetCategory);
      const res = await API.getTemplates();
      setTemplates(res.data);
      if (onReload) onReload();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update template category');
    }
  };

  const handleTemplateUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.[0]) return;
    const file = e.target.files[0];
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.docx') && !lower.endsWith('.doc')) {
      alert('Please upload a valid .docx or .doc format template');
      return;
    }
    setUploadingTemplate(true);
    const fd = new FormData();
    fd.append('file', file);
    fd.append('formatType', reportType);
    try {
      const uploadRes = await API.uploadTemplate(fd);
      const chosenName = uploadRes.data?.name || file.name;
      const res = await API.getTemplates();
      setTemplates(res.data);
      setSelectedTemplate(chosenName);
      await API.updateInspection(inspection.id, { selectedTemplate: chosenName, reportFormatType: reportType });
      if (onReload) onReload();
      loadPreview(chosenName);
      alert(`Format template "${chosenName}" uploaded and activated successfully into ${reportType} category!`);
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to upload template format');
    }
    setUploadingTemplate(false);
    e.target.value = '';
  };

  const handleDownloadWord = async () => {
    if (previewBlob) {
      const url = window.URL.createObjectURL(new Blob([previewBlob], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${reportType}_Report_${inspection.reportNumber || 'draft'}.docx`;
      a.click();
      window.URL.revokeObjectURL(url);
      API.markReportExported(inspection.id).then(() => onReload?.()).catch(() => {});
    } else {
      await handleGenerate();
    }
  };

  const handleDownloadPackage = async () => {
    setDownloadingPackage(true);
    try {
      const res = await API.exportInspectionPackage(inspection.id);
      const blob = new Blob([res.data], { type: 'application/zip' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Inspection_Package_${inspection.reportNumber || inspection.id}.zip`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      alert(await extractApiError(err, 'Failed to export organized folder package (.zip).'));
    } finally {
      setDownloadingPackage(false);
    }
  };

  const handleDownloadPdf = async () => {
    setDownloadingPdf(true);
    try {
      const res = await API.generateReport(inspection.id, selectedTemplate, 'pdf');
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${reportType}_Report_${inspection.reportNumber || 'draft'}.pdf`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      console.error('PDF generation error:', err);
      alert(await extractApiError(err, 'Failed to generate PDF. Please ensure Microsoft Word or LibreOffice is available on the server.'));
    } finally {
      setDownloadingPdf(false);
    }
  };

  const handleGenerate = async () => {
    setGenerating(true);
    setPreviewError('');
    try {
      const r = await API.generateReport(inspection.id, selectedTemplate, 'docx');
      const blob = r.data;
      setPreviewBlob(blob);
      const url = window.URL.createObjectURL(new Blob([blob], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${reportType}_Report_${inspection.reportNumber || 'draft'}.docx`;
      a.click();
      window.URL.revokeObjectURL(url);
      await renderDocxBlob(blob);
    } catch (e: any) {
      console.error('Report generation error:', e);
      setPreviewError(await extractApiError(e, 'Report generation failed. Check that all required data is present.'));
    }
    setGenerating(false);
  };

  const handleDeleteTemplate = async (templateName: string) => {
    if (!confirm(`Are you sure you want to delete template format "${templateName}"?`)) return;
    try {
      await API.deleteTemplate(templateName);
      const res = await API.getTemplates();
      setTemplates(res.data);
      const remainingFiltered = res.data.filter((t: any) => (t.type || 'IR') === reportType);
      if (remainingFiltered.length > 0) {
        handleTemplateSelect(remainingFiltered[0].name);
      }
      alert('Template format deleted successfully');
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete template');
    }
  };

  const attendedActivities = (inspection.activities || []).filter((act: any) => {
    const result = inspection.results?.find((r: any) => r.activityId === act.id);
    return act.status === 'ACCEPTABLE' || act.status === 'NOT_ACCEPTABLE' || (result && result.status !== 'PENDING');
  });
  const offeredItems = (inspection.items || []).filter((i: any) => i.presentedQty > 0 || i.presentedQty === undefined);
  const photosCount = inspection.photos?.length || 0;

  const irTemplatesCount = templates.filter((t: any) => (t.type || 'IR') === 'IR').length;
  const frTemplatesCount = templates.filter((t: any) => t.type === 'FR').length;
  const filteredTemplates = templates.filter((t: any) => (t.type || 'IR') === reportType);
  const currentTmplObj = templates.find((t: any) => t.name === selectedTemplate);

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold text-slate-800 text-lg">Report Generation & Live Document Preview</h3>
          <p className="text-xs text-slate-500">
            Select format, inspect the exact populated Word layout on-page in real time, and download verified reports in modern Word (.docx) or PDF format.
          </p>
        </div>
        {onOpenTimesheet && (
          <button
            type="button"
            onClick={onOpenTimesheet}
            className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 shadow-xs transition shrink-0 ${
              /kti/i.test(inspection.inspector?.organization || '') || /kti/i.test(selectedTemplate || '')
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200'
            }`}
          >
            <span>⏱️</span>
            <span>{/kti/i.test(inspection.inspector?.organization || '') || /kti/i.test(selectedTemplate || '') ? 'KTI Inspection: Fill / Download Timesheet (TS)' : 'KTI Timesheet (TS)'}</span>
          </button>
        )}
      </div>
      
      {/* 1. Template Format Selector & Uploader */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-5 space-y-4">
        {/* IR vs FR Category Selection Bar */}
        <div>
          <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">
            1. Select Report Type (Saved with this Inspection)
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl">
            <button
              type="button"
              onClick={() => handleTypeChange('IR')}
              className={`p-3.5 rounded-xl border text-left transition flex items-center justify-between ${
                reportType === 'IR'
                  ? 'bg-blue-600 text-white border-blue-600 shadow-md ring-2 ring-blue-300'
                  : 'bg-white text-slate-700 border-slate-200 hover:border-blue-300 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center gap-3">
                <span className="text-2xl">📄</span>
                <div>
                  <div className="font-bold text-sm flex items-center gap-1.5">
                    <span>IR</span>
                    <span className={`text-[10px] px-1.5 py-0.2 rounded font-semibold uppercase tracking-wider ${
                      reportType === 'IR' ? 'bg-blue-500 text-white' : 'bg-slate-100 text-slate-600'
                    }`}>
                      Inspection Report
                    </span>
                  </div>
                  <p className={`text-xs mt-0.5 ${reportType === 'IR' ? 'text-blue-100' : 'text-slate-400'}`}>
                    Witness & hold point stages
                  </p>
                </div>
              </div>
              <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${
                reportType === 'IR' ? 'bg-white text-blue-700' : 'bg-slate-100 text-slate-600'
              }`}>
                {irTemplatesCount} formats
              </span>
            </button>

            <button
              type="button"
              onClick={() => handleTypeChange('FR')}
              className={`p-3.5 rounded-xl border text-left transition flex items-center justify-between ${
                reportType === 'FR'
                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-md ring-2 ring-indigo-300'
                  : 'bg-white text-slate-700 border-slate-200 hover:border-indigo-300 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center gap-3">
                <span className="text-2xl">📑</span>
                <div>
                  <div className="font-bold text-sm flex items-center gap-1.5">
                    <span>FR</span>
                    <span className={`text-[10px] px-1.5 py-0.2 rounded font-semibold uppercase tracking-wider ${
                      reportType === 'FR' ? 'bg-indigo-500 text-white' : 'bg-slate-100 text-slate-600'
                    }`}>
                      Flash / Final Report
                    </span>
                  </div>
                  <p className={`text-xs mt-0.5 ${reportType === 'FR' ? 'text-indigo-100' : 'text-slate-400'}`}>
                    Flash Inspection Report & Final Release
                  </p>
                </div>
              </div>
              <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${
                reportType === 'FR' ? 'bg-white text-indigo-700' : 'bg-slate-100 text-slate-600'
              }`}>
                {frTemplatesCount} formats
              </span>
            </button>
          </div>
        </div>

        <div className="border-t border-slate-200 pt-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h4 className="font-semibold text-slate-800 flex items-center gap-2">
                <span>📋</span> 2. Choose Matching {reportType} Template Format
              </h4>
              <p className="text-xs text-slate-500 mt-0.5">
                Showing formats classified for <strong>{reportType === 'IR' ? 'Inspection Report (IR)' : 'Flash / Final Report (FR)'}</strong>.
              </p>
            </div>
            
            <label className={`inline-flex items-center gap-2 bg-white border border-slate-300 text-slate-700 px-3.5 py-1.5 rounded-lg font-medium text-xs hover:bg-slate-100 cursor-pointer shadow-sm ${uploadingTemplate ? 'opacity-50' : ''}`}>
              <span>📤</span> {uploadingTemplate ? 'Uploading...' : `Upload New ${reportType} Format (.doc)`}
              <input type="file" accept=".docx,.doc" onChange={handleTemplateUpload} className="hidden" />
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3">
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500 mb-1">
                Active Template Format ({reportType})
              </label>
              {filteredTemplates.length === 0 ? (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800">
                  No {reportType} formats found. Please upload a {reportType} document format using the button above.
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <select
                    value={selectedTemplate}
                    onChange={e => handleTemplateSelect(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm font-medium focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                  >
                    {filteredTemplates.map(t => (
                      <option key={t.name} value={t.name}>
                        {t.displayName || t.name} ({(t.size ? t.size / 1024 / 1024 : 0.05).toFixed(2)} MB)
                      </option>
                    ))}
                    {selectedTemplate && !filteredTemplates.some(t => t.name === selectedTemplate) && (
                      <option key={selectedTemplate} value={selectedTemplate}>
                        {selectedTemplate} (Active Custom)
                      </option>
                    )}
                  </select>
                  {selectedTemplate !== 'master-template.docx' && (
                    <button
                      type="button"
                      onClick={() => handleDeleteTemplate(selectedTemplate)}
                      className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition shrink-0"
                      title="Delete this template format"
                    >
                      🗑️
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="bg-blue-50/50 border border-blue-100 rounded-lg p-3 text-xs text-blue-900 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="font-semibold text-slate-700">Selected Format Details:</span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                    reportType === 'IR' ? 'bg-blue-100 text-blue-700' : 'bg-indigo-100 text-indigo-700'
                  }`}>
                    {reportType}
                  </span>
                </div>
                <p className="truncate font-mono text-slate-800 font-medium">{selectedTemplate}</p>
                <p className="text-slate-500 mt-1">
                  {currentTmplObj?.description || 'Word DOCX template file with exact headers, footers and tables.'}
                </p>
              </div>

              {currentTmplObj && (
                <div className="pt-2 border-t border-blue-200/50 flex items-center justify-between mt-2">
                  <span className="text-[11px] text-slate-500">Wrong classification?</span>
                  <button
                    type="button"
                    onClick={() => handleToggleTemplateCategory(selectedTemplate, reportType)}
                    className="text-[11px] text-blue-700 hover:underline font-semibold"
                  >
                    Move to {reportType === 'IR' ? 'FR' : 'IR'}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Template Resolution Status Bar */}
      {resolutionInfo && (
        <div className={`p-4 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs ${
          resolutionInfo.isFallback
            ? 'bg-amber-50 border-amber-300 text-amber-900'
            : 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
        }`}>
          <div className="flex items-start gap-2.5 min-w-0">
            <span className="text-xl mt-0.5">{resolutionInfo.isFallback ? '⚠️' : '✅'}</span>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold">
                  {resolutionInfo.isFallback ? 'Default Template Fallback Active' : 'Format Template Verified'}
                </span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-extrabold uppercase ${
                  resolutionInfo.isFallback ? 'bg-amber-200 text-amber-900' : 'bg-emerald-200 text-emerald-900'
                }`}>
                  {resolutionInfo.isFallback ? 'Fallback' : resolutionInfo.method || 'Matched'}
                </span>
              </div>
              <p className="mt-0.5">
                Requested: <code className="font-bold bg-white/70 px-1 py-0.5 rounded border border-slate-200/60">{resolutionInfo.requested}</code> • File Picked on Disk: <code className="font-bold text-blue-800 bg-white/70 px-1 py-0.5 rounded border border-slate-200/60">{resolutionInfo.resolved}</code>
              </p>
              {resolutionInfo.isFallback && resolutionInfo.fallbackReason && (
                <p className="text-amber-800 mt-1 font-medium bg-amber-100/70 p-2 rounded border border-amber-200 leading-relaxed">
                  {resolutionInfo.fallbackReason}
                </p>
              )}
            </div>
          </div>
          <Link
            to="/logs"
            className="px-3.5 py-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-bold rounded-lg text-xs transition shadow-2xs shrink-0 self-start sm:self-center flex items-center gap-1.5"
          >
            <span>📋</span>
            <span>View Template Logs →</span>
          </Link>
        </div>
      )}

      {/* 2. Interactive Word Document Live Preview */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm space-y-0">
        {/* Header Toolbar */}
        <div className="bg-slate-800 text-white px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-600 rounded-lg text-white">
              <span className="text-lg">👁️</span>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h4 className="font-bold text-sm text-white">Interactive Word Document Preview</h4>
                <span className={`text-[10px] font-extrabold px-2 py-0.5 rounded tracking-wider uppercase ${
                  reportType === 'IR' ? 'bg-blue-500 text-white' : 'bg-indigo-500 text-white'
                }`}>
                  {reportType}
                </span>
              </div>
              <p className="text-xs text-slate-300 truncate max-w-md">
                {selectedTemplate}
              </p>
            </div>
          </div>

          {/* Action buttons & Zoom controls */}
          <div className="flex items-center gap-2">
            {/* Zoom Controls */}
            <div className="flex items-center bg-slate-700 rounded-lg p-0.5 border border-slate-600 text-xs">
              <button
                type="button"
                onClick={() => setPreviewZoom(z => Math.max(50, z - 10))}
                className="px-2 py-1 hover:bg-slate-600 rounded text-slate-200 font-bold"
                title="Zoom Out"
              >
                －
              </button>
              <span className="px-2 py-1 text-slate-200 font-mono text-[11px] min-w-[45px] text-center">
                {previewZoom}%
              </span>
              <button
                type="button"
                onClick={() => setPreviewZoom(z => Math.min(150, z + 10))}
                className="px-2 py-1 hover:bg-slate-600 rounded text-slate-200 font-bold"
                title="Zoom In"
              >
                ＋
              </button>
              <button
                type="button"
                onClick={() => setPreviewZoom(100)}
                className="px-2 py-1 hover:bg-slate-600 rounded text-slate-400 hover:text-white text-[10px]"
                title="Reset Zoom to 100%"
              >
                100%
              </button>
            </div>

            {/* Refresh Preview */}
            <button
              type="button"
              onClick={() => loadPreview(selectedTemplate)}
              disabled={previewLoading}
              className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 rounded-lg text-xs font-semibold text-slate-100 flex items-center gap-1.5 transition disabled:opacity-50"
              title="Re-populate preview with latest inspection data"
            >
              <span className={previewLoading ? 'animate-spin' : ''}>🔄</span>
              <span>{previewLoading ? 'Updating...' : 'Refresh Preview'}</span>
            </button>

            {/* Download Word (.docx) Button */}
            <button
              type="button"
              onClick={handleDownloadWord}
              disabled={previewLoading || generating || downloadingPdf}
              className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white rounded-lg text-xs font-bold shadow-md flex items-center gap-1.5 transition disabled:opacity-50"
              title="Download modern standard Word document (.docx) compatible with all devices"
            >
              <span>📥</span>
              <span>Download Word (.docx)</span>
            </button>

            {/* Download PDF (.pdf) Button */}
            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={previewLoading || generating || downloadingPdf || downloadingPackage}
              className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-500 active:bg-rose-700 text-white rounded-lg text-xs font-bold shadow-md flex items-center gap-1.5 transition disabled:opacity-50"
              title="Download official PDF report for direct distribution and printing"
            >
              <span className={downloadingPdf ? 'animate-spin' : ''}>{downloadingPdf ? '⏳' : '📕'}</span>
              <span>{downloadingPdf ? 'Exporting PDF...' : 'Download PDF'}</span>
            </button>

            {/* Download Organized Folder Package (.zip Dump) */}
            <button
              type="button"
              onClick={handleDownloadPackage}
              disabled={downloadingPackage}
              className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 active:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-md flex items-center gap-1.5 transition disabled:opacity-50"
              title="Download organized .zip folders (01_KTI_Docs, 02_ITP_and_RFI, 03_Offer_Lists, 04_Supporting_Docs, 05_Generated_Reports, 06_Photos)"
            >
              <span>{downloadingPackage ? '⏳' : '📦'}</span>
              <span>{downloadingPackage ? 'Packaging ZIP...' : 'Folder Package (.zip)'}</span>
            </button>
          </div>
        </div>

        {/* Status notice */}
        <div className="bg-slate-100 border-b border-slate-200 px-5 py-2 text-xs text-slate-600 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="inline-block w-2 h-2 rounded-full bg-emerald-500"></span>
            <span>Live page preview of your synthesized report: inspect tables, clauses, attendances, and photos directly below.</span>
          </div>
          {previewBlob && (
            <span className="text-slate-500 text-[11px] font-mono">
              Ready • {(previewBlob.size / 1024 / 1024).toFixed(2)} MB
            </span>
          )}
        </div>

        {/* Document Preview Canvas */}
        <div className="bg-slate-200/90 p-4 sm:p-8 min-h-[550px] max-h-[850px] overflow-auto flex flex-col items-center relative">
          {previewLoading && (
            <div className="absolute inset-0 bg-slate-900/30 backdrop-blur-[2px] z-20 flex flex-col items-center justify-center text-white">
              <div className="bg-slate-900/90 px-6 py-4 rounded-xl shadow-2xl flex items-center gap-3 border border-slate-700">
                <div className="w-5 h-5 border-2 border-blue-400 border-t-transparent rounded-full animate-spin"></div>
                <div>
                  <div className="font-semibold text-sm">Rendering Word Document...</div>
                  <div className="text-xs text-slate-400">Synthesizing template structure and inspection tables</div>
                </div>
              </div>
            </div>
          )}

          {previewError && (
            <div className="w-full max-w-xl p-4 bg-red-50 border border-red-300 rounded-xl text-red-800 text-sm mb-4 shadow">
              <div className="font-bold flex items-center gap-2">
                <span>⚠️</span> Document Preview Notice
              </div>
              <p className="mt-1 text-xs">{previewError}</p>
              <button
                type="button"
                onClick={() => loadPreview(selectedTemplate)}
                className="mt-3 px-3 py-1 bg-red-600 text-white rounded text-xs font-semibold hover:bg-red-700"
              >
                Retry Preview
              </button>
            </div>
          )}

          <div
            style={{
              transform: `scale(${previewZoom / 100})`,
              transformOrigin: 'top center',
              transition: 'transform 0.15s ease-out'
            }}
            className="w-full flex justify-center"
          >
            <div ref={previewContainerRef} className="w-full max-w-5xl" />
          </div>
        </div>
      </div>

      {/* 3. Clean Template Assurance */}
      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-xs text-emerald-950 space-y-1.5 shadow-sm">
        <h5 className="font-bold text-sm text-emerald-900 flex items-center gap-2">
          <span>✨</span> Smart Report Sanitization Active
        </h5>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
          <div className="bg-white p-2.5 rounded-lg border border-emerald-200">
            <span className="font-bold text-slate-800 text-sm block">{attendedActivities.length} Attended Activities</span>
            <span className="text-slate-500">Only these are included in the results table. Unattended clauses are omitted.</span>
          </div>
          <div className="bg-white p-2.5 rounded-lg border border-emerald-200">
            <span className="font-bold text-slate-800 text-sm block">{offeredItems.length} Offered Valves</span>
            <span className="text-slate-500">Materials selected as offered for this visit will be in the materials table.</span>
          </div>
          <div className="bg-white p-2.5 rounded-lg border border-emerald-200">
            <span className="font-bold text-slate-800 text-sm block">{photosCount} Uploaded Photos</span>
            <span className="text-slate-500">{photosCount === 0 ? 'Empty photo notice (old sample photos wiped).' : 'Only your uploaded photos will appear.'}</span>
          </div>
        </div>
      </div>

      {/* 4. Review Checklist */}
      <div>
        <h4 className="font-semibold text-slate-800 mb-3">Pre-Generation Quality Checklist</h4>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <CheckItem label="Items / Equipment Added" ok={(inspection.items?.length || 0) > 0} />
          <CheckItem label="Activities Defined" ok={(inspection.activities?.length || 0) > 0} />
          <CheckItem label="Results Recorded" ok={(inspection.results?.length || 0) > 0} />
          <CheckItem label="Attendees Listed" ok={(inspection.attendees?.length || 0) > 0} />
          <CheckItem label="Photos Uploaded" ok={(inspection.photos?.length || 0) > 0} />
        </div>
      </div>
    </div>
  );
}


function CheckItem({ label, ok }: { label: string; ok: boolean }) {
  return <div className={`p-3 rounded-lg border text-sm ${ok ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-700'}`}>{ok ? '✅' : '❌'} {label}</div>;
}

// ============================================================
// Tab: KTI Timesheet (TS) Auto-Fill & Export
// ============================================================
function TimesheetTab({ inspection }: { inspection: any; onReload?: () => void }) {
  const draftKey = `kti_timesheet_${inspection.id}`;
  const [ts, setTs] = useState<any>(() => {
    const savedDraft = loadDraft<any>(draftKey);
    return savedDraft?.data || null;
  });
  const [loading, setLoading] = useState(!ts);
  const [autofilling, setAutofilling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generatingWord, setGeneratingWord] = useState(false);
  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [tsTemplates, setTsTemplates] = useState<any[]>([]);
  const [selectedTsTemplate, setSelectedTsTemplate] = useState('KTI-TS-01REV05-Timesheet.docx');
  const [uploadingTsTemplate, setUploadingTsTemplate] = useState(false);
  const [saveBanner, setSaveBanner] = useState('');
  const tsPreviewRef = useRef<HTMLDivElement>(null);
  const hasModifiedRef = useRef(false);

  useEffect(() => {
    API.getTemplates('TS').then(r => {
      const list = r.data || [];
      setTsTemplates(list);
      if (list.length > 0 && !list.some((t: any) => t.name === selectedTsTemplate)) {
        setSelectedTsTemplate(list[0].name);
      }
    }).catch(() => {});
  }, [selectedTsTemplate]);

  useEffect(() => {
    const existingDraft = loadDraft<any>(draftKey);
    if (existingDraft?.data) {
      setTs(existingDraft.data);
      setLoading(false);
      return;
    }
    setLoading(true);
    API.getTimesheet(inspection.id)
      .then(res => {
        if (res.data?.timesheet) {
          setTs(res.data.timesheet);
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [inspection.id, draftKey]);

  const updateTs = (patch: Record<string, any>) => {
    hasModifiedRef.current = true;
    setTs((prev: any) => {
      const next = { ...(prev || {}), ...patch };
      saveDraft(draftKey, next);
      return next;
    });
  };

  const handleAutofill = async (includeDefaultDayRow = false) => {
    setAutofilling(true);
    try {
      const res = await API.autofillTimesheet(inspection.id, includeDefaultDayRow);
      if (res.data?.timesheet) {
        const next = {
          ...res.data.timesheet,
          providedByKti: true,
        };
        setTs(next);
        saveDraft(draftKey, next);
        setSaveBanner('Timesheet fields auto-filled from RFI, ITP, Project & Inspection details!');
        setTimeout(() => setSaveBanner(''), 4000);
      }
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to auto-fill timesheet');
    } finally {
      setAutofilling(false);
    }
  };

  const handleSave = async () => {
    if (!ts) return;
    setSaving(true);
    try {
      await API.saveTimesheet(inspection.id, ts);
      clearDraft(draftKey);
      hasModifiedRef.current = false;
      setSaveBanner('KTI Timesheet saved successfully!');
      setTimeout(() => setSaveBanner(''), 3500);
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to save timesheet');
    } finally {
      setSaving(false);
    }
  };

  const addDayRow = () => {
    const activeDate = new Date(inspection.startDate || Date.now());
    const dateDot = `${String(activeDate.getDate()).padStart(2, '0')}.${String(activeDate.getMonth() + 1).padStart(2, '0')}.${activeDate.getFullYear()}`;
    const existingRows = ts?.detailsRows || [];
    const nextRow = {
      srNo: String(existingRows.length + 1),
      inspectionDate: dateDot,
      travelFrom: '',
      travelTo: [ts?.vendorName, ts?.inspectionLocation].filter(Boolean).join(', '),
      inspectionHrs: inspection.workingHours ? String(inspection.workingHours).padStart(2, '0') : '08',
      reportingHrs: '02',
      travelHrs: inspection.travelHours ? String(inspection.travelHours).padStart(2, '0') : '02',
      extraHrs: '00',
      kmRoundTrip: inspection.travelDistanceKm ? `${inspection.travelDistanceKm} KM` : '',
      remarks: 'NIL',
    };
    updateTs({
      leaveDetailsBlank: false,
      detailsRows: [...existingRows, nextRow],
    });
  };

  const updateDayRow = (idx: number, field: string, value: string) => {
    const updated = [...(ts?.detailsRows || [])];
    updated[idx] = { ...updated[idx], [field]: value };
    updateTs({ leaveDetailsBlank: false, detailsRows: updated });
  };

  const removeDayRow = (idx: number) => {
    const updated = (ts?.detailsRows || []).filter((_: any, i: number) => i !== idx).map((r: any, i: number) => ({
      ...r,
      srNo: String(i + 1),
    }));
    updateTs({ detailsRows: updated });
  };

  const parseNum = (v: any) => {
    const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
    return isNaN(n) ? 0 : n;
  };
  const activeRows = (!ts?.leaveDetailsBlank && Array.isArray(ts?.detailsRows)) ? ts.detailsRows : [];
  const autoManDays = activeRows.length > 0 ? String(activeRows.length).padStart(2, '0') : '—';
  const autoNormalHrs = activeRows.length > 0
    ? String(activeRows.reduce((s: number, r: any) => s + parseNum(r.inspectionHrs) + parseNum(r.reportingHrs) + parseNum(r.travelHrs), 0)).padStart(2, '0')
    : '—';
  const autoExtraHrs = activeRows.length > 0
    ? String(activeRows.reduce((s: number, r: any) => s + parseNum(r.extraHrs), 0)).padStart(2, '0')
    : (ts?.totalExtraHrs || '00');

  const handlePreviewTs = async () => {
    if (!ts) return;
    setPreviewLoading(true);
    setPreviewError('');
    try {
      const res = await API.generateTimesheet(inspection.id, ts, selectedTsTemplate, 'docx');
      const blob = res.data;
      setPreviewBlob(blob);
      if (tsPreviewRef.current) {
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
          throw new Error('Server did not return a valid Word (.docx) file for Timesheet preview.');
        }
        tsPreviewRef.current.innerHTML = '';
        await renderAsync(buf, tsPreviewRef.current, undefined, {
          inWrapper: true,
          breakPages: true,
          renderHeaders: true,
          renderFooters: true,
          renderAltChunks: true,
        });
      }
    } catch (err: any) {
      if (err?.response?.data instanceof Blob) {
        try {
          const parsed = JSON.parse(await err.response.data.text());
          setPreviewError(parsed?.error || 'Failed to preview KTI Timesheet');
          return;
        } catch { /* fall through */ }
      }
      setPreviewError(err?.response?.data?.error || err?.message || 'Failed to preview KTI Timesheet');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleDownloadTsWord = async () => {
    if (!ts) return;
    setGeneratingWord(true);
    try {
      const res = await API.generateTimesheet(inspection.id, ts, selectedTsTemplate, 'docx');
      const blob = res.data;
      setPreviewBlob(blob);
      const url = window.URL.createObjectURL(new Blob([blob], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(ts.tsNumber || inspection.reportNumber || 'KTI-TS').replace(/[^A-Za-z0-9._-]/g, '_')}.docx`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to generate Word timesheet');
    } finally {
      setGeneratingWord(false);
    }
  };

  const handleDownloadTsPdf = async () => {
    if (!ts) return;
    setGeneratingPdf(true);
    try {
      const res = await API.generateTimesheet(inspection.id, ts, selectedTsTemplate, 'pdf');
      const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(ts.tsNumber || inspection.reportNumber || 'KTI-TS').replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      let msg = 'Failed to generate PDF. Ensure Microsoft Word or LibreOffice is available on the server.';
      if (err.response?.data instanceof Blob) {
        try {
          const parsed = JSON.parse(await err.response.data.text());
          if (parsed.error) msg = parsed.error;
        } catch {}
      }
      alert(msg);
    } finally {
      setGeneratingPdf(false);
    }
  };

  const handleUploadTsTemplate = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.[0]) return;
    const file = e.target.files[0];
    setUploadingTsTemplate(true);
    const fd = new FormData();
    fd.append('file', file);
    fd.append('formatType', 'TS');
    try {
      const up = await API.uploadTemplate(fd);
      const listRes = await API.getTemplates('TS');
      setTsTemplates(listRes.data || []);
      if (up.data?.name) setSelectedTsTemplate(up.data.name);
      alert(`Timesheet template "${up.data?.name || file.name}" uploaded!`);
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to upload timesheet template');
    } finally {
      setUploadingTsTemplate(false);
      e.target.value = '';
    }
  };

  if (loading || !ts) {
    return <div className="py-10 text-center text-slate-500 text-sm">Loading KTI Timesheet...</div>;
  }

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h3 className="font-bold text-emerald-950 text-lg flex items-center gap-2">
              <span>⏱️</span> KTI Timesheet &amp; Expenses (TS) — Form KTI-TS-01REV05
            </h3>
            <p className="text-xs text-emerald-800 mt-0.5">
              For inspections provided by KTI. Auto-fill metadata from RFI/ITP/Inspection, and either leave <strong>DETAILS OF INSPECTION TS</strong> blank or enter inspection dates, travel route, and hours.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleAutofill(false)}
              disabled={autofilling}
              className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold shadow-xs flex items-center gap-1.5 transition disabled:opacity-50"
            >
              <span>⚡</span> {autofilling ? 'Auto-Filling...' : 'Auto-Fill from Inspection & RFI'}
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold shadow-xs flex items-center gap-1.5 transition disabled:opacity-50"
            >
              <span>💾</span> {saving ? 'Saving...' : 'Save Timesheet'}
            </button>
            <button
              type="button"
              onClick={handlePreviewTs}
              disabled={previewLoading}
              className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded-lg text-xs font-bold shadow-xs flex items-center gap-1.5 transition disabled:opacity-50"
            >
              <span>👁️</span> {previewLoading ? 'Rendering...' : 'Preview TS'}
            </button>
            <button
              type="button"
              onClick={handleDownloadTsWord}
              disabled={generatingWord}
              className="px-3.5 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded-lg text-xs font-bold shadow-xs flex items-center gap-1.5 transition disabled:opacity-50"
            >
              <span>📥</span> {generatingWord ? 'Generating...' : 'Download Word (.docx)'}
            </button>
            <button
              type="button"
              onClick={handleDownloadTsPdf}
              disabled={generatingPdf}
              className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold shadow-xs flex items-center gap-1.5 transition disabled:opacity-50"
            >
              <span>📕</span> {generatingPdf ? 'Exporting...' : 'Download PDF'}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-emerald-200">
          <label className="inline-flex items-center gap-2 text-sm font-semibold text-emerald-950 cursor-pointer">
            <input
              type="checkbox"
              checked={!!ts.providedByKti}
              onChange={e => updateTs({ providedByKti: e.target.checked })}
              className="w-4 h-4 rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500"
            />
            <span>Inspection Provided by KTI (Middle East Co. LLC)</span>
          </label>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedTsTemplate}
              onChange={e => setSelectedTsTemplate(e.target.value)}
              className="px-2.5 py-1.5 bg-white border border-emerald-300 rounded-lg text-xs font-medium text-slate-700"
            >
              {tsTemplates.map(t => (
                <option key={t.name} value={t.name}>{t.displayName || t.name}</option>
              ))}
              {tsTemplates.length === 0 && (
                <option value="KTI-TS-01REV05-Timesheet.docx">KTI Timesheet &amp; Expenses (KTI-TS-01REV05)</option>
              )}
            </select>
            <label className="px-2.5 py-1.5 bg-white border border-emerald-300 hover:bg-emerald-100 rounded-lg text-xs font-semibold text-emerald-800 cursor-pointer">
              {uploadingTsTemplate ? 'Uploading...' : '📤 Upload Custom TS Format'}
              <input type="file" accept=".docx,.doc" onChange={handleUploadTsTemplate} className="hidden" />
            </label>
          </div>
        </div>

        {saveBanner && (
          <div className="bg-white border border-emerald-300 text-emerald-800 text-xs font-semibold px-3 py-2 rounded-lg">
            ✅ {saveBanner}
          </div>
        )}
      </div>

      {/* Section 1: Timesheet Header & Project/Client/Vendor Info (Auto-filled) */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <h4 className="font-bold text-slate-800 text-sm border-b border-slate-100 pb-2">
          1. Timesheet Header, Client &amp; Vendor Information
        </h4>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Input label="TS №" value={ts.tsNumber || ''} onChange={v => updateTs({ tsNumber: v })} placeholder="KTI-TS-..." />
          <Input label="TS Issue Date" value={ts.tsIssueDate || ''} onChange={v => updateTs({ tsIssueDate: v })} placeholder="DD/MM/YYYY" />
          <div className="flex items-end gap-4 pb-2">
            <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 cursor-pointer">
              <input type="checkbox" checked={!!ts.dayShift} onChange={e => updateTs({ dayShift: e.target.checked })} className="rounded text-blue-600" />
              Day Shift
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 cursor-pointer">
              <input type="checkbox" checked={!!ts.nightShift} onChange={e => updateTs({ nightShift: e.target.checked })} className="rounded text-blue-600" />
              Night Shift
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 cursor-pointer">
              <input type="checkbox" checked={!!ts.repeatVisitRequired} onChange={e => updateTs({ repeatVisitRequired: e.target.checked })} className="rounded text-amber-600" />
              Repeat Visit?
            </label>
          </div>

          <Input label="Client Name" value={ts.clientName || ''} onChange={v => updateTs({ clientName: v })} />
          <Input label="Client RFI(s) №" value={ts.clientRfiNo || ''} onChange={v => updateTs({ clientRfiNo: v })} />
          <Input label="Project №" value={ts.projectNumber || ''} onChange={v => updateTs({ projectNumber: v })} />
          <Input label="Project Name" value={ts.projectName || ''} onChange={v => updateTs({ projectName: v })} />
          <Input label="Vendor Name" value={ts.vendorName || ''} onChange={v => updateTs({ vendorName: v })} />
          <Input label="Vendor Contact Person" value={ts.vendorContactPerson || ''} onChange={v => updateTs({ vendorContactPerson: v })} />
          <Input label="Sub Vendor Name (if any)" value={ts.subVendorName || ''} onChange={v => updateTs({ subVendorName: v })} />
          <Input label="Item(s) Inspected" value={ts.itemsInspected || ''} onChange={v => updateTs({ itemsInspected: v })} />
          <Input label="Country" value={ts.country || ''} onChange={v => updateTs({ country: v })} />
          <div className="md:col-span-3">
            <Input label="Inspection Location / Address" value={ts.inspectionLocation || ''} onChange={v => updateTs({ inspectionLocation: v })} />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
          <Input label="KTI Inspector Name" value={ts.inspectorName || ''} onChange={v => updateTs({ inspectorName: v })} />
          <Input label="IR Reference №" value={ts.irReferenceNo || ''} onChange={v => updateTs({ irReferenceNo: v })} />
          <Input label="KTI Job №" value={ts.ktiJobNo || ''} onChange={v => updateTs({ ktiJobNo: v })} placeholder="NA" />
          <Input label="Client to KTI PO/WO №" value={ts.clientToKtiPoNo || ''} onChange={v => updateTs({ clientToKtiPoNo: v })} />
          <Input label="PO/WO № Date (TO KTI)" value={ts.poDateToKti || ''} onChange={v => updateTs({ poDateToKti: v })} />
          <Input label="KTI Invoice №" value={ts.ktiInvoiceNo || ''} onChange={v => updateTs({ ktiInvoiceNo: v })} />
        </div>
      </div>

      {/* Section 2: DETAILS OF INSPECTION TS (Leave Blank OR Fill User Inputs) */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h4 className="font-bold text-slate-800 text-sm">2. DETAILS OF INSPECTION TS (Date, Travel Route &amp; Time Details)</h4>
            <p className="text-xs text-slate-500">
              Leave blank to generate clean empty rows for manual completion, or add day rows below.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-2 text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={!!ts.leaveDetailsBlank}
                onChange={e => updateTs({ leaveDetailsBlank: e.target.checked })}
                className="rounded text-slate-700"
              />
              <span>Leave Table Blank</span>
            </label>
            <button
              type="button"
              onClick={addDayRow}
              className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold transition"
            >
              + Add Inspection Day
            </button>
          </div>
        </div>

        {ts.leaveDetailsBlank ? (
          <div className="p-4 bg-slate-50 border border-dashed border-slate-300 rounded-lg text-center text-xs text-slate-500">
            <strong>DETAILS OF INSPECTION TS</strong> will be left blank in the generated Timesheet. Uncheck <em>Leave Table Blank</em> or click <strong>+ Add Inspection Day</strong> to enter date, travel route, and time details.
          </div>
        ) : activeRows.length === 0 ? (
          <div className="p-4 bg-slate-50 border border-dashed border-slate-300 rounded-lg text-center text-xs text-slate-500">
            No day rows added yet. Click <strong>+ Add Inspection Day</strong> to enter date, travel route, and hours (or check <em>Leave Table Blank</em>).
          </div>
        ) : (
          <div className="space-y-3">
            {activeRows.map((row: any, idx: number) => (
              <div key={idx} className="border border-slate-200 rounded-lg p-3 bg-slate-50/60 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-blue-800">Day #{idx + 1}</span>
                  <button
                    type="button"
                    onClick={() => removeDayRow(idx)}
                    className="text-xs text-red-600 hover:text-red-800 font-semibold"
                  >
                    🗑️ Remove
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
                  <Input label="Inspection Date" value={row.inspectionDate || ''} onChange={v => updateDayRow(idx, 'inspectionDate', v)} placeholder="DD.MM.YYYY" />
                  <Input label="Travel From" value={row.travelFrom || ''} onChange={v => updateDayRow(idx, 'travelFrom', v)} placeholder="e.g. Home / Base" />
                  <Input label="Travel To" value={row.travelTo || ''} onChange={v => updateDayRow(idx, 'travelTo', v)} placeholder="Vendor / Site" />
                  <Input label="KM Round Trip" value={row.kmRoundTrip || ''} onChange={v => updateDayRow(idx, 'kmRoundTrip', v)} placeholder="e.g. 80 KM" />
                  <Input label="Inspection Hrs (1)" value={row.inspectionHrs || ''} onChange={v => updateDayRow(idx, 'inspectionHrs', v)} placeholder="08" />
                  <Input label="Reporting Hrs (2)" value={row.reportingHrs || ''} onChange={v => updateDayRow(idx, 'reportingHrs', v)} placeholder="02" />
                  <Input label="Travel Hrs (3)" value={row.travelHrs || ''} onChange={v => updateDayRow(idx, 'travelHrs', v)} placeholder="02" />
                  <Input label="Extra Hrs (4)" value={row.extraHrs || ''} onChange={v => updateDayRow(idx, 'extraHrs', v)} placeholder="00" />
                  <div className="md:col-span-4">
                    <Input label="Remarks" value={row.remarks || ''} onChange={v => updateDayRow(idx, 'remarks', v)} placeholder="NIL" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Totals Summary */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 pt-3 border-t border-slate-100 text-xs">
          <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-200">
            <span className="text-slate-500 block">Normal Man-Days</span>
            <span className="font-bold text-slate-900 text-base">{ts.totalNormalManDays || autoManDays}</span>
          </div>
          <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-200">
            <span className="text-slate-500 block">Normal W. Hrs</span>
            <span className="font-bold text-slate-900 text-base">{ts.totalNormalHrs || autoNormalHrs}</span>
          </div>
          <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-200">
            <span className="text-slate-500 block">Extra Hrs</span>
            <span className="font-bold text-slate-900 text-base">{autoExtraHrs}</span>
          </div>
          <Input label="Off Days Worked" value={ts.totalOffDaysWorked ?? '00'} onChange={v => updateTs({ totalOffDaysWorked: v })} />
          <Input label="Off Days W. Hrs" value={ts.totalOffDaysHrs ?? '00'} onChange={v => updateTs({ totalOffDaysHrs: v })} />
        </div>
      </div>

      {/* Section 3: Sign-off & Page 2 Attachments */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <h4 className="font-bold text-slate-800 text-sm border-b border-slate-100 pb-2">
          3. Sign-Off &amp; Page 2 Attachments
        </h4>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Input label="KTI Division Manager Name" value={ts.divisionManagerName || ''} onChange={v => updateTs({ divisionManagerName: v })} />
          <Input label="Client Approver Name" value={ts.clientApproverName || ''} onChange={v => updateTs({ clientApproverName: v })} />
          <div className="flex items-end pb-2">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={!!ts.includePhotos}
                onChange={e => updateTs({ includePhotos: e.target.checked })}
                className="rounded text-blue-600"
              />
              <span>Include Inspection Photos on Page 2 ({inspection.photos?.length || 0} available)</span>
            </label>
          </div>
          <div className="md:col-span-3">
            <Input
              label="Supported Attachments to this TS"
              value={ts.supportedAttachments || ''}
              onChange={v => updateTs({ supportedAttachments: v })}
              placeholder="Client RFI signed off copy by all inspection event attendees."
            />
          </div>
        </div>
      </div>

      {/* Live Preview Canvas */}
      {(previewBlob || previewError || previewLoading) && (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
          <div className="bg-slate-800 text-white px-5 py-3 flex items-center justify-between text-xs">
            <span className="font-bold">👁️ KTI Timesheet (TS) Document Preview</span>
            {previewBlob && <span className="font-mono text-slate-300">{(previewBlob.size / 1024).toFixed(0)} KB</span>}
          </div>
          <div className="bg-slate-200/90 p-4 sm:p-6 min-h-[400px] max-h-[800px] overflow-auto flex flex-col items-center">
            {previewError && (
              <div className="w-full max-w-xl p-4 bg-red-50 border border-red-300 rounded-xl text-red-800 text-xs mb-4">
                ⚠️ {previewError}
              </div>
            )}
            <div ref={tsPreviewRef} className="w-full max-w-5xl" />
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Documents & Photos List Pages
// ============================================================
function DocumentsPage() {
  const [projects, setProjects] = useState<any[]>([]);
  useEffect(() => { API.getProjects().then(r => setProjects(r.data)); }, []);
  return (
    <div>
      <h1 className="text-2xl font-bold text-slate-800 mb-6">Documents</h1>
      <p className="text-slate-500 mb-4">Select a project to view and upload documents.</p>
      <div className="grid gap-4">
        {projects.map((p: any) => (
          <Link key={p.id} to={`/projects/${p.id}`} className="bg-white rounded-xl border border-slate-200 p-6 hover:border-blue-300 block">
            <h3 className="font-semibold">{p.projectNumber}</h3><p className="text-sm text-slate-500">{p.projectName}</p>
          </Link>
        ))}
      </div>
    </div>
  );
}

function PhotosPage() {
  return (
    <div>
      <h1 className="text-2xl font-bold text-slate-800 mb-6">Photos</h1>
      <p className="text-slate-500">Photos are managed within each inspection workspace. Navigate to an inspection to upload and manage photos.</p>
    </div>
  );
}

function InspectionsPage({ currentUser }: { currentUser?: any }) {
  const [inspections, setInspections] = useState<any[]>([]);
  const [teamMembers, setTeamMembers] = useState<any[]>([]);
  const [selectedInspectorId, setSelectedInspectorId] = useState<string>('');
  const canFilter = currentUser?.role === 'ADMIN' || currentUser?.role === 'MANAGER';

  const [loadError, setLoadError] = useState('');
  const load = () => {
    setLoadError('');
    API.getInspections(undefined, selectedInspectorId || undefined)
      .then(r => setInspections(r.data))
      .catch((err: any) => setLoadError(err?.response?.data?.error || err?.message || 'Failed to load inspections'));
  };

  useEffect(() => {
    if (canFilter) {
      API.getUsers().then(r => setTeamMembers(r.data)).catch(() => {});
    }
  }, [canFilter]);

  useEffect(() => {
    load();
  }, [selectedInspectorId]);

  const handleDeleteInspection = async (e: React.MouseEvent, inspId: string, reportNo: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (!confirm(`Are you sure you want to delete inspection ${reportNo}? All items, results, photos, and report data will be deleted.`)) return;
    try {
      await API.deleteInspection(inspId);
      load();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete inspection');
    }
  };

  return (
    <div>
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-800">Inspections</h1>
          <p className="text-sm text-slate-500 mt-1">
            {currentUser?.role === 'ADMIN' && 'Showing company-wide inspections across all teams.'}
            {currentUser?.role === 'MANAGER' && 'Showing inspections for your team and subordinates.'}
            {currentUser?.role === 'REPORT_ONLY' && 'Showing your quick report inspections (5-day post-export retention active).'}
            {currentUser?.role === 'INSPECTOR' && 'Showing inspections assigned to you.'}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {canFilter && teamMembers.length > 0 && (
            <select
              value={selectedInspectorId}
              onChange={e => setSelectedInspectorId(e.target.value)}
              className="px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white font-medium text-slate-700"
            >
              <option value="">All Team Members ({teamMembers.length})</option>
              {teamMembers.map((m: any) => (
                <option key={m.id} value={m.id}>
                  {m.fullName} ({m.role === 'INSPECTOR' ? 'Field Staff' : m.role})
                </option>
              ))}
            </select>
          )}
          <Link to="/inspections/new" className="bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 font-medium whitespace-nowrap">+ New Inspection</Link>
        </div>
      </div>
      {loadError && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 flex items-center justify-between gap-2">
          <span>Server error loading inspections: {loadError}</span>
          <button onClick={load} className="px-3 py-1 bg-red-600 text-white rounded text-xs font-medium">Retry</button>
        </div>
      )}
      <div className="space-y-3">
        {inspections.map((insp: any) => (
          <div key={insp.id} className="flex items-center justify-between bg-white p-5 rounded-xl border border-slate-200 hover:border-blue-300 transition">
            <Link to={`/inspections/${insp.id}`} className="flex-1 block">
              <div className="flex justify-between items-start">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-slate-800 hover:text-blue-600">{insp.reportNumber}</span>
                    <span className="text-sm text-slate-500">{insp.project?.projectNumber}</span>
                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                      insp.reportFormatType === 'FR' ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-blue-100 text-blue-800 border border-blue-200'
                    }`}>
                      {insp.reportFormatType === 'FR' ? '⚡ FR' : '📄 IR'}
                    </span>
                    {insp.isPurged && (
                      <span className="text-[10px] font-bold text-red-700 bg-red-100 border border-red-200 px-1.5 py-0.5 rounded">
                        ⚠️ Data Purged
                      </span>
                    )}
                    {insp.retentionExpiryDate && !insp.isPurged && (
                      <span className="text-[10px] font-bold text-amber-800 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded" title={`Retention expires on ${new Date(insp.retentionExpiryDate).toLocaleString()}`}>
                        ⏳ Purge on {new Date(insp.retentionExpiryDate).toLocaleDateString()}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 mt-1 flex-wrap">
                    <p className="text-sm text-slate-500">{insp.inspectionType} — {insp.location} — {new Date(insp.startDate).toLocaleDateString()}</p>
                    {insp.inspector && (
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                        👤 {insp.inspector.fullName}
                      </span>
                    )}
                    {insp.documents?.length > 0 && (
                      <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-slate-50 text-slate-600 border border-slate-200">
                        📁 {insp.documents.length} doc{insp.documents.length > 1 ? 's' : ''}
                      </span>
                    )}
                  </div>
                </div>
                <StatusBadge status={insp.status} />
              </div>
            </Link>
            <button
              onClick={(e) => handleDeleteInspection(e, insp.id, insp.reportNumber)}
              className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition ml-3"
              title="Delete Inspection"
            >
              🗑️
            </button>
          </div>
        ))}
        {inspections.length === 0 && <p className="text-slate-500 text-center py-12">No inspections yet.</p>}
      </div>
    </div>
  );
}

// ============================================================
// Shared Input Component
// ============================================================
function Input({ label, value, onChange, placeholder, type, required }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; type?: string; required?: boolean }) {
  return (
    <div>
      <label className="block text-sm font-medium text-slate-700 mb-1">{label}</label>
      <input type={type || 'text'} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder}
        required={required} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500" />
    </div>
  );
}

// ============================================================
// Template Resolution & Generation Logs Page
// ============================================================
function TemplateLogsPage() {
  const [logs, setLogs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'EXACT' | 'FALLBACK' | 'DOCS'>('ALL');
  const [selectedLog, setSelectedLog] = useState<any | null>(null);

  const fetchLogs = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await API.getReportLogs();
      setLogs(res.data || []);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to fetch template logs');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchLogs();
  }, []);

  const filteredLogs = logs.filter(l => {
    if (statusFilter === 'FALLBACK' && !l.fallbackUsed) return false;
    if (statusFilter === 'EXACT' && (l.fallbackUsed || (l.resolutionMethod !== 'EXACT_DOCX' && l.resolutionMethod !== 'DOC_TO_DOCX_COUNTERPART'))) return false;
    if (statusFilter === 'DOCS' && l.resolutionMethod !== 'INSPECTION_DOCUMENT') return false;

    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      (l.reportNumber && l.reportNumber.toLowerCase().includes(q)) ||
      (l.requestedTemplate && l.requestedTemplate.toLowerCase().includes(q)) ||
      (l.resolvedTemplate && l.resolvedTemplate.toLowerCase().includes(q)) ||
      (l.projectName && l.projectName.toLowerCase().includes(q)) ||
      (l.customerName && l.customerName.toLowerCase().includes(q))
    );
  });

  const exactCount = logs.filter(l => !l.fallbackUsed && (l.resolutionMethod === 'EXACT_DOCX' || l.resolutionMethod === 'DOC_TO_DOCX_COUNTERPART')).length;
  const fallbackCount = logs.filter(l => l.fallbackUsed).length;
  const docsCount = logs.filter(l => l.resolutionMethod === 'INSPECTION_DOCUMENT').length;

  const getMethodBadge = (log: any) => {
    if (log.fallbackUsed) {
      return (
        <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-300 flex items-center gap-1">
          <span>⚠️</span> Fallback to Default
        </span>
      );
    }
    switch (log.resolutionMethod) {
      case 'EXACT_DOCX':
        return (
          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 flex items-center gap-1">
            <span>✅</span> Exact Match (.docx)
          </span>
        );
      case 'DOC_TO_DOCX_COUNTERPART':
        return (
          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-blue-100 text-blue-800 border border-blue-300 flex items-center gap-1">
            <span>🔄</span> Matched .docx Counterpart
          </span>
        );
      case 'INSPECTION_DOCUMENT':
        return (
          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-indigo-100 text-indigo-800 border border-indigo-300 flex items-center gap-1">
            <span>📎</span> From Inspection Docs
          </span>
        );
      case 'NORMALIZED_MATCH':
        return (
          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-sky-100 text-sky-800 border border-sky-300 flex items-center gap-1">
            <span>🔍</span> Normalized Match
          </span>
        );
      default:
        return (
          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-700 border border-slate-300">
            {log.resolutionMethod || 'Verified'}
          </span>
        );
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black text-slate-800 tracking-tight flex items-center gap-2">
            <span>📋</span> Template Resolution &amp; Generation Logs
          </h1>
          <p className="text-slate-500 text-sm mt-1">
            Live audit trail showing every report preview and download, the requested format, the exact file picked on disk, and fallback diagnostics.
          </p>
        </div>
        <button
          onClick={fetchLogs}
          disabled={loading}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-sm font-bold shadow-xs transition flex items-center gap-2 self-start sm:self-auto disabled:opacity-50"
        >
          <span>{loading ? '⏳' : '🔄'}</span>
          <span>Refresh Logs</span>
        </button>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs">
          <p className="text-xs font-semibold text-slate-500 uppercase">Total Reports Logged</p>
          <p className="text-2xl font-black text-slate-800 mt-1">{logs.length}</p>
        </div>
        <div className="bg-emerald-50/60 rounded-xl border border-emerald-200 p-4 shadow-2xs">
          <p className="text-xs font-semibold text-emerald-800 uppercase">Exact Format Matches</p>
          <p className="text-2xl font-black text-emerald-700 mt-1">{exactCount}</p>
        </div>
        <div className="bg-indigo-50/60 rounded-xl border border-indigo-200 p-4 shadow-2xs">
          <p className="text-xs font-semibold text-indigo-800 uppercase">From Inspection Docs</p>
          <p className="text-2xl font-black text-indigo-700 mt-1">{docsCount}</p>
        </div>
        <div className={`rounded-xl border p-4 shadow-2xs ${fallbackCount > 0 ? 'bg-amber-50 border-amber-300' : 'bg-slate-50 border-slate-200'}`}>
          <p className={`text-xs font-semibold uppercase ${fallbackCount > 0 ? 'text-amber-800' : 'text-slate-500'}`}>
            Fallback Defaults Used
          </p>
          <p className={`text-2xl font-black mt-1 ${fallbackCount > 0 ? 'text-amber-700' : 'text-slate-800'}`}>
            {fallbackCount}
          </p>
        </div>
      </div>

      {/* Filters & Search */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs flex flex-col md:flex-row gap-3 md:items-center justify-between">
        <div className="flex-1 max-w-md">
          <input
            type="text"
            placeholder="Search by report #, template name, or project..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white transition"
          />
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            onClick={() => setStatusFilter('ALL')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${statusFilter === 'ALL' ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
          >
            All ({logs.length})
          </button>
          <button
            onClick={() => setStatusFilter('EXACT')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${statusFilter === 'EXACT' ? 'bg-emerald-600 text-white' : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'}`}
          >
            Exact Matches ({exactCount})
          </button>
          <button
            onClick={() => setStatusFilter('DOCS')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${statusFilter === 'DOCS' ? 'bg-indigo-600 text-white' : 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200'}`}
          >
            From Docs ({docsCount})
          </button>
          <button
            onClick={() => setStatusFilter('FALLBACK')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${statusFilter === 'FALLBACK' ? 'bg-amber-600 text-white' : 'bg-amber-50 text-amber-800 hover:bg-amber-100 border border-amber-200'}`}
          >
            Fallbacks ({fallbackCount})
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 text-red-700 rounded-xl text-sm font-medium">
          {error}
        </div>
      )}

      {/* Logs Table / List */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
        {loading && logs.length === 0 ? (
          <div className="py-16 text-center text-slate-400">Loading generation logs...</div>
        ) : filteredLogs.length === 0 ? (
          <div className="py-16 text-center text-slate-400">
            No report generation logs match your search or filter.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {filteredLogs.map(log => (
              <div key={log.id} className="p-4 sm:p-5 hover:bg-slate-50/70 transition space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <Link
                      to={`/inspections/${log.inspectionId}`}
                      className="font-black text-blue-600 hover:text-blue-800 hover:underline text-base"
                    >
                      Report #{log.reportNumber}
                    </Link>
                    {getMethodBadge(log)}
                    <span className="text-xs px-2 py-0.5 rounded bg-slate-100 text-slate-600 font-semibold uppercase">
                      {log.outputFormat || 'docx'}
                    </span>
                  </div>
                  <div className="text-xs text-slate-400 font-medium">
                    {new Date(log.timestamp).toLocaleString()}
                  </div>
                </div>

                {/* Template comparison grid */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 bg-slate-50/90 rounded-xl p-3 border border-slate-200/80">
                  <div className="min-w-0">
                    <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                      1. Requested Template
                    </p>
                    <p className="font-mono text-xs font-bold text-slate-800 truncate mt-0.5" title={log.requestedTemplate}>
                      {log.requestedTemplate}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
                      <span>2. File Picked On Disk</span>
                      {log.fallbackUsed && <span className="text-amber-600 font-extrabold">(Default Fallback)</span>}
                    </p>
                    <p className={`font-mono text-xs font-bold truncate mt-0.5 ${log.fallbackUsed ? 'text-amber-800' : 'text-emerald-800'}`} title={log.resolvedTemplate}>
                      {log.resolvedTemplate}
                    </p>
                    {log.resolvedPath && (
                      <p className="text-[10px] text-slate-400 truncate font-mono mt-0.5" title={log.resolvedPath}>
                        Path: {log.resolvedPath}
                      </p>
                    )}
                  </div>
                </div>

                {/* If fallback was used: explain WHY */}
                {log.fallbackUsed && (
                  <div className="p-3 bg-amber-50/90 border border-amber-200 rounded-lg text-xs text-amber-900 space-y-1">
                    <div className="flex items-center gap-1.5 font-bold text-amber-800">
                      <span>⚠️ Why was the fallback template picked instead?</span>
                    </div>
                    <p className="text-amber-800/90 leading-relaxed">
                      {log.fallbackReason || `The requested template "${log.requestedTemplate}" was not found on the server or could not be parsed as an OpenXML Word document.`}
                    </p>
                    <p className="text-amber-700 text-[11px] font-medium pt-1 border-t border-amber-200/60">
                      💡 Tip: Upload the modern <code>.docx</code> format directly in the Documents tab or Report tab for this inspection.
                    </p>
                  </div>
                )}

                {/* Bottom metadata */}
                <div className="flex items-center justify-between text-xs text-slate-500 pt-1 flex-wrap gap-2">
                  <div className="flex items-center gap-3 flex-wrap">
                    {log.projectName && <span>Project: <strong className="text-slate-700">{log.projectName}</strong></span>}
                    {log.durationMs > 0 && <span>Duration: <strong className="text-slate-700">{log.durationMs}ms</strong></span>}
                    {log.outputSizeBytes > 0 && <span>Size: <strong className="text-slate-700">{(log.outputSizeBytes / 1024).toFixed(0)} KB</strong></span>}
                    <span>Items: <strong className="text-slate-700">{log.itemsCount || 0}</strong></span>
                    <span>Activities: <strong className="text-slate-700">{log.activitiesCount || 0}</strong></span>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setSelectedLog(log)}
                      className="px-2.5 py-1 text-slate-600 hover:text-blue-600 hover:bg-blue-50 rounded text-xs font-semibold transition"
                    >
                      Diagnostics
                    </button>
                    <Link
                      to={`/inspections/${log.inspectionId}`}
                      className="px-3 py-1 bg-blue-50 text-blue-700 hover:bg-blue-100 rounded-lg font-bold text-xs transition"
                    >
                      Open Workspace →
                    </Link>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Diagnostics Modal */}
      {selectedLog && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-xl w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <h3 className="font-bold text-lg text-slate-800 flex items-center gap-2">
                <span>🔍</span> Report Resolution Diagnostics
              </h3>
              <button onClick={() => setSelectedLog(null)} className="text-slate-400 hover:text-slate-600 font-bold">✕</button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2 p-3 bg-slate-50 rounded-xl border border-slate-200">
                <div>
                  <span className="text-slate-400 uppercase font-bold text-[10px]">Report No</span>
                  <p className="font-bold text-slate-800 text-sm mt-0.5">{selectedLog.reportNumber}</p>
                </div>
                <div>
                  <span className="text-slate-400 uppercase font-bold text-[10px]">Timestamp</span>
                  <p className="font-bold text-slate-800 text-sm mt-0.5">{new Date(selectedLog.timestamp).toLocaleString()}</p>
                </div>
                <div>
                  <span className="text-slate-400 uppercase font-bold text-[10px]">Requested</span>
                  <p className="font-mono font-bold text-slate-800 mt-0.5">{selectedLog.requestedTemplate}</p>
                </div>
                <div>
                  <span className="text-slate-400 uppercase font-bold text-[10px]">Picked File</span>
                  <p className="font-mono font-bold text-blue-700 mt-0.5">{selectedLog.resolvedTemplate}</p>
                </div>
              </div>

              <div>
                <span className="text-slate-500 font-bold uppercase text-[10px]">Resolved Disk Path:</span>
                <p className="font-mono text-[11px] p-2 bg-slate-100 rounded border border-slate-200 break-all select-all mt-1">
                  {selectedLog.resolvedPath || 'N/A'}
                </p>
              </div>

              {selectedLog.fallbackReason && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900">
                  <span className="font-bold block mb-1">Fallback Reason:</span>
                  <p className="text-amber-800">{selectedLog.fallbackReason}</p>
                </div>
              )}

              <div>
                <span className="text-slate-500 font-bold uppercase text-[10px]">Raw Telemetry Object:</span>
                <pre className="p-3 bg-slate-900 text-emerald-400 rounded-lg font-mono text-[11px] overflow-x-auto max-h-48 mt-1">
                  {JSON.stringify(selectedLog, null, 2)}
                </pre>
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100 flex justify-end">
              <button
                onClick={() => setSelectedLog(null)}
                className="px-4 py-2 bg-slate-800 text-white rounded-lg text-xs font-bold hover:bg-slate-900 transition"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Main App
// ============================================================
export default function App() {
  const { user, loading, login, logout } = useAuth();

  if (loading) return <div className="min-h-screen bg-slate-50 flex items-center justify-center"><p className="text-slate-500">Loading...</p></div>;
  if (!user) return <LoginPage onLogin={login} />;

  return (
    <BrowserRouter>
      <Layout user={user} onLogout={logout}>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/projects" element={<ProjectsPage currentUser={user} />} />
          <Route path="/projects/:id" element={<ProjectDetailPage currentUser={user} />} />
          <Route path="/inspections" element={<InspectionsPage currentUser={user} />} />
          <Route path="/inspections/new" element={<NewInspectionPage currentUser={user} />} />
          <Route path="/inspections/:id" element={<InspectionWorkspacePage />} />
          <Route path="/documents" element={<DocumentsPage />} />
          <Route path="/photos" element={<PhotosPage />} />
          <Route path="/logs" element={<TemplateLogsPage />} />
          <Route path="/admin" element={<AdminPage currentUser={user} />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </Layout>
    </BrowserRouter>
  );
}
